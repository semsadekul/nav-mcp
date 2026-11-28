// Messages between Claude sessions (MCP servers) and the shared Chromancer service on /client.

import type { CommandName } from "../../shared/protocol.js";

/** Build stamp baked in by esbuild; the newest build wins when sessions and service differ. */
declare const __BUILD_ID__: string;
export const BUILD_ID: string = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

export type ClientToService =
  | { type: "hello"; build: string; pid: number }
  | { type: "call"; id: number; profile: string; name: CommandName; args: Record<string, unknown>; timeoutMs?: number }
  | { type: "pair"; id: number; profile: string }
  | { type: "info"; id: number }
  | { type: "shutdown"; reason: string };

export type ServiceToClient =
  | { type: "welcome"; build: string; pid: number; profiles: string[] }
  | { type: "profiles"; profiles: string[] }
  | { type: "result"; id: number; ok: boolean; result?: unknown; error?: string };

export interface ServiceInfo {
  pid: number;
  build: string;
  startedAt: string;
  sessions: number;
  profiles: string[];
  port: number;
}
