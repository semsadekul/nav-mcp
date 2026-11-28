import fs from "node:fs";
import path from "node:path";
import { configDir } from "./config.js";

const SECRET_KEYS = new Set(["text", "value", "password", "token"]);

function mask(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = SECRET_KEYS.has(k) && typeof v === "string" ? `<${v.length} chars>` : v;
  }
  return out;
}

/** Append one JSON line per action to %APPDATA%\chromancer\logs\YYYY-MM-DD.jsonl. */
export function audit(entry: {
  tool: string;
  profile?: string | null;
  args?: Record<string, unknown>;
  ok: boolean;
  url?: string;
  error?: string;
}): void {
  try {
    const dir = path.join(configDir(), "logs");
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const file = path.join(dir, `${now.toISOString().slice(0, 10)}.jsonl`);
    const line = { t: now.toISOString(), ...entry, args: entry.args ? mask(entry.args) : undefined };
    fs.appendFileSync(file, JSON.stringify(line) + "\n");
  } catch {
    // Logging must never break a tool call.
  }
}
