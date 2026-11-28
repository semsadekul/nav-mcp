// A Claude session's connection to the shared Chromancer service. Starts the service if it isn't
// running, reconnects (and restarts it) if it goes away, and replaces it when this build is newer.
// Offers the same calls the MCP tools used on the in-process Bridge.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import type { CommandName } from "../../shared/protocol.js";
import { configDir, loadConfig, readConfigFresh } from "./config.js";
import { BUILD_ID, type ClientToService, type ServiceInfo, type ServiceToClient } from "./serviceProtocol.js";

const log = (...a: unknown[]) => console.error("[chromancer]", ...a); // stdout is reserved for MCP
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class BridgeClient {
  startError: string | null = null;
  service: { pid: number; build: string } | null = null;
  private ws: WebSocket | null = null;
  private profiles = new Set<string>(); // lower-case
  private profileNames = new Map<string, string>(); // lower-case -> as reported
  private pending = new Map<number, Pending>();
  private waiters: Array<() => void> = [];
  private nextId = 1;
  private stopping = false;
  private connecting: Promise<void> | null = null;

  constructor(public port: number) {}

  async start(): Promise<void> {
    await this.ensure();
  }

  stop() {
    this.stopping = true;
    this.ws?.close();
  }

  // ---- connection ---------------------------------------------------------------------

  /** Make sure we're connected to a service, starting one if needed. Never throws; sets startError. */
  private ensure(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (!this.connecting) {
      this.connecting = this.connectLoop().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async connectLoop() {
    let spawned = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !this.stopping) {
      const r = await this.tryConnect();
      if (r === "ok") {
        this.startError = null;
        return;
      }
      if (r === "forbidden") {
        this.startError =
          `Port ${this.port} is held by an older Chromancer (a Claude session started before the shared service existed) ` +
          `or another program. Restart old Claude sessions, or set CHROMANCER_PORT.`;
        return;
      }
      if (r === "badtoken") {
        this.startError = "The Chromancer service rejected this session's key. Restart Claude to reload the config.";
        return;
      }
      if (r === "replacing") {
        spawned = false; // the old service is stopping; start ours once the port frees up
        await sleep(600);
        continue;
      }
      if (r === "refused" && !spawned) {
        this.spawnService();
        spawned = true;
      }
      await sleep(250);
    }
    if (!this.stopping) {
      this.startError = `Could not reach the Chromancer service on port ${this.port}. See ${path.join(configDir(), "service.log")}.`;
    }
  }

  private tryConnect(): Promise<"ok" | "refused" | "replacing" | "forbidden" | "badtoken" | "other"> {
    return new Promise((resolve) => {
      const token = readConfigFresh().clientToken ?? loadConfig().clientToken ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/client`, { headers: { "x-chromancer-token": token } });
      let settled = false;
      const done = (r: "ok" | "refused" | "replacing" | "forbidden" | "badtoken" | "other") => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      ws.on("unexpected-response", (_req, res) => {
        done(res.statusCode === 403 ? "forbidden" : "other");
        ws.terminate();
      });
      ws.on("error", (e: NodeJS.ErrnoException) => done(e.code === "ECONNREFUSED" ? "refused" : "other"));
      ws.on("close", (code) => {
        if (code === 4003) done("badtoken");
        else done("other");
        if (this.ws === ws) this.onLost();
      });
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", build: BUILD_ID, pid: process.pid } satisfies ClientToService)));
      ws.on("message", (data) => {
        let msg: ServiceToClient;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg.type === "welcome") {
          if (this.isNewer(BUILD_ID, msg.build)) {
            // We were built after the running service: replace it so everyone gets the new code.
            log(`service build ${msg.build} is older than ${BUILD_ID}; restarting it`);
            ws.send(JSON.stringify({ type: "shutdown", reason: `newer build ${BUILD_ID}` } satisfies ClientToService));
            done("replacing");
            return;
          }
          this.ws = ws;
          this.service = { pid: msg.pid, build: msg.build };
          this.setProfiles(msg.profiles);
          log(`connected to Chromancer service (pid ${msg.pid})`);
          done("ok");
          return;
        }
        this.onMessage(msg);
      });
    });
  }

  private isNewer(a: string, b: string) {
    const na = parseInt(a, 36);
    const nb = parseInt(b, 36);
    return Number.isFinite(na) && Number.isFinite(nb) && na > nb;
  }

  private spawnService() {
    const daemon = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.js");
    const logFile = path.join(configDir(), "service.log");
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, logFile + ".old");
    } catch {
      /* best effort */
    }
    const out = fs.openSync(logFile, "a");
    const child = spawn(process.execPath, [daemon], { detached: true, stdio: ["ignore", out, out], windowsHide: true, env: process.env });
    child.unref();
    fs.closeSync(out);
    log(`started Chromancer service (pid ${child.pid})`);
  }

  private onLost() {
    this.ws = null;
    this.service = null;
    this.setProfiles([]);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Lost the connection to the Chromancer service. Try again."));
      this.pending.delete(id);
    }
    if (this.stopping) return;
    log("lost the Chromancer service; reconnecting");
    setTimeout(() => void this.ensure(), 300);
  }

  private onMessage(msg: ServiceToClient) {
    if (msg.type === "profiles") return this.setProfiles(msg.profiles);
    if (msg.type === "result") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error ?? "Unknown error"));
    }
  }

  private setProfiles(list: string[]) {
    this.profiles = new Set(list.map((p) => p.toLowerCase()));
    this.profileNames = new Map(list.map((p) => [p.toLowerCase(), p]));
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private async request<T>(msg: WithoutId<Extract<ClientToService, { id: number }>>, timeoutMs: number): Promise<T> {
    await this.ensure();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error(this.startError ?? "Chromancer service unavailable.");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chromancer service did not answer within ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws!.send(JSON.stringify({ ...msg, id }));
    });
  }

  // ---- API used by the MCP tools (same shape as Bridge) -------------------------------------

  connectedProfiles(): string[] {
    return [...this.profileNames.values()];
  }

  isConnected(dir: string): boolean {
    return this.profiles.has(dir.toLowerCase());
  }

  async waitForProfile(dir: string, timeoutMs: number): Promise<boolean> {
    await this.ensure();
    const deadline = Date.now() + timeoutMs;
    while (!this.isConnected(dir)) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return true;
  }

  pairUrl(profileDir: string): Promise<string> {
    return this.request<string>({ type: "pair", profile: profileDir }, 10_000);
  }

  info(): Promise<ServiceInfo> {
    return this.request<ServiceInfo>({ type: "info" }, 5_000);
  }

  call<T = unknown>(profileDir: string, name: CommandName, args: Record<string, unknown> = {}, timeoutMs = 45_000): Promise<T> {
    // the service enforces timeoutMs; allow a little extra for the round trip
    return this.request<T>({ type: "call", profile: profileDir, name, args, timeoutMs }, timeoutMs + 5_000);
  }
}
