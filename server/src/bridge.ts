import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  EXTENSION_ORIGIN,
  PROTOCOL_VERSION,
  type CommandName,
  type ExtToServer,
  type ServerToExt,
} from "../../shared/protocol.js";
import { loadConfig, newSecret, safeEqual, updateConfig } from "./config.js";
import { pairPage } from "./pairPage.js";

interface Connection {
  ws: WebSocket;
  profileDir: string;
  version: string;
  connectedAt: Date;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface PairNonce {
  profileDir: string;
  expires: number;
  done: boolean;
}

const log = (...a: unknown[]) => console.error("[chromancer]", ...a); // stdout is reserved for MCP

export class Bridge {
  private http?: http.Server;
  private wss?: WebSocketServer;
  private conns = new Map<string, Connection>(); // key: profileDir (lower-case)
  private pending = new Map<number, Pending>();
  private nonces = new Map<string, PairNonce>();
  private nextId = 1;
  private waiters: Array<{ dir: string; resolve: () => void }> = [];
  startError: string | null = null;
  /** Called whenever the set of connected profiles changes. */
  onProfiles?: (profiles: string[]) => void;
  /** Handles non-browser WebSocket clients on /client (Claude sessions talking to the shared service). */
  onClient?: (ws: WebSocket, req: http.IncomingMessage) => void;

  constructor(public port: number) {}

  /** Resolves once listening; startError is set (not thrown) if the port can't be used. */
  start(): Promise<void> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => this.onHttp(req, res));
      const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

      server.on("upgrade", (req, socket, head) => {
        const origin = req.headers.origin ?? "";
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        // Browsers always send Origin, so web pages can never reach /client; the token check is in onClient.
        if (url.pathname === "/client" && !req.headers.origin && this.onClient) {
          wss.handleUpgrade(req, socket, head, (ws) => this.onClient!(ws, req));
          return;
        }
        if (url.pathname !== "/ws" || origin !== EXTENSION_ORIGIN) {
          log(`refused WebSocket from origin "${origin}"`);
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws));
      });

      server.on("error", (err: NodeJS.ErrnoException) => {
        this.startError =
          err.code === "EADDRINUSE"
            ? `Port ${this.port} is already in use, probably by Chromancer running in another Claude session. ` +
              `Close that session, or set CHROMANCER_PORT to a different port.`
            : `Bridge failed to start: ${err.message}`;
        log(this.startError);
        resolve(); // keep the MCP server alive so tools can report the problem
      });

      server.listen(this.port, "127.0.0.1", () => {
        log(`bridge listening on 127.0.0.1:${this.port}`);
        resolve();
      });
      this.http = server;
      this.wss = wss;
    });
  }

  stop(): void {
    for (const c of this.conns.values()) c.ws.close();
    this.wss?.close();
    this.http?.close();
  }

  // ---- HTTP: pairing page + health -----------------------------------------

  private onHttp(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    res.setHeader("Cache-Control", "no-store");
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, app: "chromancer", profiles: this.connectedProfiles() }));
      return;
    }
    if (url.pathname === "/pair") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(pairPage(url.searchParams.get("profile") ?? "", url.searchParams.get("nonce") ?? ""));
      return;
    }
    if (url.pathname === "/pair/status") {
      const n = this.nonces.get(url.searchParams.get("nonce") ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ done: !!n?.done, expired: !n || n.expires < Date.now() }));
      return;
    }
    res.writeHead(404).end("Not found");
  }

  /** One-time code embedded in the pairing URL. Valid for 10 minutes. */
  createPairNonce(profileDir: string): string {
    const nonce = newSecret(18);
    this.nonces.set(nonce, { profileDir, expires: Date.now() + 10 * 60_000, done: false });
    return nonce;
  }

  pairUrl(profileDir: string): string {
    const nonce = this.createPairNonce(profileDir);
    return `http://127.0.0.1:${this.port}/pair?profile=${encodeURIComponent(profileDir)}&nonce=${nonce}`;
  }

  // ---- WebSocket -----------------------------------------------------------

  private send(ws: WebSocket, msg: ServerToExt) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private onSocket(ws: WebSocket) {
    let conn: Connection | null = null;
    const helloTimer = setTimeout(() => !conn && ws.close(4000, "no hello"), 10_000);

    ws.on("message", (data) => {
      let msg: ExtToServer;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }

      if (!conn) {
        conn = this.authenticate(ws, msg);
        if (conn) clearTimeout(helloTimer);
        return;
      }

      if (msg.type === "ping") return this.send(ws, { type: "pong" });
      if (msg.type === "result") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error ?? "Unknown extension error"));
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (conn && this.conns.get(conn.profileDir.toLowerCase())?.ws === ws) {
        this.conns.delete(conn.profileDir.toLowerCase());
        log(`profile disconnected: ${conn.profileDir}`);
        this.onProfiles?.(this.connectedProfiles());
      }
    });
    ws.on("error", () => {});
  }

  private authenticate(ws: WebSocket, msg: ExtToServer): Connection | null {
    const cfg = loadConfig();
    const reject = (reason: string) => {
      this.send(ws, { type: "reject", reason });
      ws.close(4001, reason);
      log(`rejected: ${reason}`);
      return null;
    };

    let token: string | undefined;
    if (msg.type === "pair") {
      const n = this.nonces.get(msg.nonce);
      if (!n || n.expires < Date.now()) return reject("Pairing code expired. Ask Claude to open the profile again.");
      if (n.profileDir.toLowerCase() !== msg.profileDir.toLowerCase()) return reject("Pairing code is for another profile.");
      n.done = true;
      token = newSecret();
      const profileDir = n.profileDir;
      const newToken = token;
      updateConfig((c) => {
        c.tokens = { ...c.tokens, [profileDir]: newToken };
      });
      msg = { ...msg, profileDir: n.profileDir };
    } else if (msg.type === "hello") {
      const hello = msg;
      const expected = Object.entries(cfg.tokens).find(([d]) => d.toLowerCase() === hello.profileDir.toLowerCase());
      if (!expected || !safeEqual(expected[1], hello.token)) return reject("Unknown token. Pair this profile again.");
      msg = { ...msg, profileDir: expected[0] };
    } else {
      return reject("Expected hello or pair.");
    }

    const conn: Connection = { ws, profileDir: msg.profileDir, version: msg.version, connectedAt: new Date() };
    const key = conn.profileDir.toLowerCase();
    const old = this.conns.get(key);
    if (old && old.ws !== ws) old.ws.close(4002, "replaced");
    this.conns.set(key, conn);
    this.send(ws, { type: "welcome", token, profileDir: conn.profileDir, protocol: PROTOCOL_VERSION });
    log(`profile connected: ${conn.profileDir} (extension ${conn.version})`);
    this.onProfiles?.(this.connectedProfiles());

    this.waiters = this.waiters.filter((w) => {
      if (w.dir.toLowerCase() === key) {
        w.resolve();
        return false;
      }
      return true;
    });
    return conn;
  }

  // ---- API used by tools ---------------------------------------------------

  connectedProfiles(): string[] {
    return [...this.conns.values()].map((c) => c.profileDir);
  }

  isConnected(dir: string): boolean {
    return this.conns.has(dir.toLowerCase());
  }

  waitForProfile(dir: string, timeoutMs: number): Promise<boolean> {
    if (this.isConnected(dir)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const w = { dir, resolve: () => resolve(true) };
      this.waiters.push(w);
      setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        resolve(this.isConnected(dir));
      }, timeoutMs);
    });
  }

  call<T = unknown>(profileDir: string, name: CommandName, args: Record<string, unknown> = {}, timeoutMs = 45_000): Promise<T> {
    if (this.startError) return Promise.reject(new Error(this.startError));
    const conn = this.conns.get(profileDir.toLowerCase());
    if (!conn) {
      return Promise.reject(
        new Error(`Profile "${profileDir}" is not connected. Use profile_open to launch it (and pair it the first time).`),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`"${name}" timed out after ${timeoutMs / 1000}s in ${profileDir}.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send(conn.ws, { type: "cmd", id, name, args });
    });
  }
}
