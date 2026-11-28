#!/usr/bin/env node
// The shared Chromancer service. One per PC: owns 127.0.0.1:<port>, the Chrome extensions' connections
// and pairing. Every Claude session's MCP server connects here on /client, so any number of sessions
// can use Chromancer at once. Started on demand by the first session; exits when no session has been
// connected for a while.

import { WebSocket } from "ws";
import { Bridge } from "./bridge.js";
import { loadConfig, readConfigFresh, safeEqual } from "./config.js";
import { BUILD_ID, type ClientToService, type ServiceInfo, type ServiceToClient } from "./serviceProtocol.js";

const log = (...a: unknown[]) => console.error(new Date().toISOString(), "[chromancer-service]", ...a);
const IDLE_MS = Number(process.env.CHROMANCER_DAEMON_IDLE_MS) || 10 * 60_000;

const cfg = loadConfig();
const bridge = new Bridge(cfg.port);
const clients = new Set<WebSocket>();
const startedAt = new Date();
let idleTimer: NodeJS.Timeout | undefined;

function send(ws: WebSocket, msg: ServiceToClient) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function armIdle() {
  clearTimeout(idleTimer);
  if (clients.size) return;
  idleTimer = setTimeout(() => {
    log(`no Claude session for ${Math.round(IDLE_MS / 1000)}s, exiting`);
    shutdown();
  }, IDLE_MS);
}

function shutdown() {
  for (const c of clients) c.close(1001, "service stopping");
  bridge.stop();
  setTimeout(() => process.exit(0), 200);
}

function info(): ServiceInfo {
  return {
    pid: process.pid,
    build: BUILD_ID,
    startedAt: startedAt.toISOString(),
    sessions: clients.size,
    profiles: bridge.connectedProfiles(),
    port: cfg.port,
  };
}

bridge.onProfiles = (profiles) => {
  for (const c of clients) send(c, { type: "profiles", profiles });
};

bridge.onClient = (ws, req) => {
  const token = String(req.headers["x-chromancer-token"] ?? "");
  const expected = readConfigFresh().clientToken ?? cfg.clientToken ?? "";
  if (!expected || !safeEqual(token, expected)) {
    log("refused a session with a wrong token");
    ws.close(4003, "bad token");
    return;
  }
  let greeted = false;

  ws.on("message", async (data) => {
    let msg: ClientToService;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    switch (msg.type) {
      case "hello":
        if (!greeted) {
          greeted = true;
          clients.add(ws);
          clearTimeout(idleTimer);
          log(`session connected (pid ${msg.pid}, build ${msg.build}); ${clients.size} session(s)`);
        }
        send(ws, { type: "welcome", build: BUILD_ID, pid: process.pid, profiles: bridge.connectedProfiles() });
        return;
      case "info":
        return send(ws, { type: "result", id: msg.id, ok: true, result: info() });
      case "pair":
        return send(ws, { type: "result", id: msg.id, ok: true, result: bridge.pairUrl(msg.profile) });
      case "call":
        try {
          const result = await bridge.call(msg.profile, msg.name, msg.args ?? {}, msg.timeoutMs);
          send(ws, { type: "result", id: msg.id, ok: true, result });
        } catch (e) {
          send(ws, { type: "result", id: msg.id, ok: false, error: (e as Error).message });
        }
        return;
      case "shutdown":
        log(`shutdown requested: ${msg.reason}`);
        shutdown();
        return;
    }
  });

  ws.on("close", () => {
    if (clients.delete(ws)) log(`session disconnected; ${clients.size} session(s)`);
    armIdle();
  });
  ws.on("error", () => {});
};

await bridge.start();
if (bridge.startError) {
  // Usually harmless: two sessions started a service at the same moment and the other one won.
  log(/already in use/.test(bridge.startError) ? `port ${cfg.port} is taken (another Chromancer service won the race); exiting` : bridge.startError);
  process.exit(1);
}
log(`service ${BUILD_ID} running (pid ${process.pid}) on 127.0.0.1:${cfg.port}`);
armIdle();
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
