import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT } from "../../shared/protocol.js";

/** The unpacked extension folder in this checkout (server/dist/*.js -> ../../extension). */
export function extensionDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension");
}

export interface NavConfig {
  port: number;
  /** Profile used when a tool call names none. Folder name, e.g. "Profile 10". */
  defaultProfile: string | null;
  /** Nicknames -> profile folder, e.g. { "test": "Profile 10" }. */
  aliases: Record<string, string>;
  /** Hostnames (optionally with a path prefix) Nav refuses to touch. */
  blockedSites: string[];
  /** If non-empty, ONLY these hosts are allowed. */
  allowedSites: string[];
  /** Allow the eval_js tool (runs arbitrary JavaScript in pages). Off by default. */
  allowEval: boolean;
  /** Let cookies_get return cookie VALUES (session secrets). Off by default: names/flags only. */
  allowCookieValues: boolean;
  /** Let storage_get return values of secret-looking keys (token, auth, session…). Off by default. */
  allowSecretValues: boolean;
  /** Show Nav's pointer, element outline and click ripple on pages it controls (default true). */
  showCursor?: boolean;
  /** Show the glowing "working" frame and the Stop button on pages it controls (default true). */
  showWorkingFrame?: boolean;
  /** upload_file may only send files from inside these folders. */
  uploadFolders: string[];
  /** Override for chrome.exe location. */
  chromePath: string | null;
  /** Override for Chrome's "User Data" folder. */
  userDataDir: string | null;
  /** Per-profile secrets handed to the extension at pairing. */
  tokens: Record<string, string>;
  /** Secret that Claude sessions use to talk to the shared Nav service. */
  clientToken?: string;
}

export const DEFAULT_BLOCKED_SITES = [
  // Never let an agent near extension stores or password managers.
  "chromewebstore.google.com",
  "chrome.google.com/webstore",
  "1password.com",
  "bitwarden.com",
  "lastpass.com",
  "dashlane.com",
  "keepersecurity.com",
  // Money movers. Add your own bank here.
  "paypal.com",
  "wise.com",
  "payoneer.com",
];

export function configDir(): string {
  const base =
    process.env.NAV_HOME ??
    (process.platform === "win32"
      ? path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "nav")
      : path.join(os.homedir(), ".nav"));
  // Renamed from Chromancer: bring the old folder (pairings, keys, logs) over once.
  if (!process.env.NAV_HOME && !fs.existsSync(base)) {
    const old = path.join(path.dirname(base), process.platform === "win32" ? "chromancer" : ".chromancer");
    try {
      if (fs.existsSync(old)) fs.renameSync(old, base);
    } catch {
      try {
        fs.cpSync(old, base, { recursive: true }); // folder in use (a log open): copy instead
      } catch {}
    }
  }
  fs.mkdirSync(base, { recursive: true });
  return base;
}

const configPath = () => path.join(configDir(), "config.json");

function defaults(): NavConfig {
  return {
    port: DEFAULT_PORT,
    defaultProfile: null,
    aliases: {},
    blockedSites: [...DEFAULT_BLOCKED_SITES],
    allowedSites: [],
    allowEval: false,
    allowCookieValues: false,
    allowSecretValues: false,
    uploadFolders: ["Downloads", "Desktop", "Documents", "Pictures"].map((d) => path.join(os.homedir(), d)),
    chromePath: null,
    userDataDir: null,
    tokens: {},
  };
}

let cached: NavConfig | null = null;
let cachedMtime = -1;

/**
 * Current settings. Several processes share config.json (every AI session and the shared service), so
 * this re-reads the file whenever it changed on disk. The same object is updated in place, so code
 * holding a reference always sees the latest values.
 */
export function loadConfig(): NavConfig {
  const file = configPath();
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(defaults(), null, 2));
  const mtime = fs.statSync(file).mtimeMs;
  if (cached && mtime === cachedMtime) return cached;
  let onDisk: Partial<NavConfig>;
  try {
    onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (cached) return cached; // mid-write by another process: keep the last good copy
    throw new Error(`Could not parse ${file}: ${(e as Error).message}`);
  }
  const fresh: NavConfig = { ...defaults(), ...onDisk };
  if (process.env.NAV_PORT) fresh.port = Number(process.env.NAV_PORT);
  if (cached) Object.assign(cached, fresh);
  else cached = fresh;
  cachedMtime = mtime;
  if (!cached.clientToken) {
    updateConfig((c) => {
      if (!c.clientToken) c.clientToken = newSecret();
    });
  }
  return cached;
}

/**
 * Change settings safely: re-read config.json, apply only this change, write it back, refresh the cache.
 * (Writing a whole in-memory copy would wipe changes another process made in the meantime.)
 */
export function updateConfig(change: (c: NavConfig) => void): NavConfig {
  const disk = { ...defaults(), ...readConfigFresh() } as NavConfig;
  change(disk);
  fs.writeFileSync(configPath(), JSON.stringify(disk, null, 2));
  cachedMtime = -1;
  return loadConfig();
}

/** Read config.json from disk, bypassing the cache (another process may have changed it). */
export function readConfigFresh(): Partial<NavConfig> {
  try {
    return JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch {
    return {};
  }
}

export function newSecret(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
