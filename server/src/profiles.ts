import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChromancerConfig } from "./config.js";

export interface ChromeProfile {
  dir: string; // folder name: "Default", "Profile 3"
  name: string; // display name shown in Chrome
  aliases: string[];
}

export function userDataDir(cfg: ChromancerConfig): string {
  if (cfg.userDataDir) return cfg.userDataDir;
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Google", "Chrome", "User Data");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
  }
  return path.join(os.homedir(), ".config", "google-chrome");
}

export function listProfiles(cfg: ChromancerConfig): ChromeProfile[] {
  const file = path.join(userDataDir(cfg), "Local State");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  const cache: Record<string, { name?: string }> = state?.profile?.info_cache ?? {};
  return Object.entries(cache)
    .map(([dir, info]) => ({
      dir,
      name: info.name ?? dir,
      aliases: Object.entries(cfg.aliases)
        .filter(([, d]) => d.toLowerCase() === dir.toLowerCase())
        .map(([a]) => a),
    }))
    .sort((a, b) => a.dir.localeCompare(b.dir, undefined, { numeric: true }));
}

/** Resolve a folder name, nickname or (unique) display name to a profile folder. */
export function resolveProfile(cfg: ChromancerConfig, input: string): string {
  const q = input.trim().toLowerCase();
  const profiles = listProfiles(cfg);

  const byDir = profiles.find((p) => p.dir.toLowerCase() === q);
  if (byDir) return byDir.dir;

  const aliasDir = Object.entries(cfg.aliases).find(([a]) => a.toLowerCase() === q)?.[1];
  if (aliasDir) return aliasDir;

  const byName = profiles.filter((p) => p.name.toLowerCase() === q);
  if (byName.length === 1) return byName[0].dir;
  if (byName.length > 1) {
    throw new Error(
      `More than one profile is called "${input}": ${byName.map((p) => p.dir).join(", ")}. ` +
        `Use the folder name, or give one a nickname with profile_alias.`,
    );
  }
  throw new Error(
    `No Chrome profile matches "${input}". Known: ${profiles.map((p) => `${p.dir} (${p.name})`).join(", ")}`,
  );
}

export function chromeExe(cfg: ChromancerConfig): string {
  if (cfg.chromePath) return cfg.chromePath;
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found) throw new Error("chrome.exe not found. Set chromePath in the Chromancer config.");
  return found;
}

/** Open a window in the given profile (works whether or not Chrome is already running). */
export function launchProfile(cfg: ChromancerConfig, dir: string, url?: string): void {
  const args = [`--profile-directory=${dir}`];
  if (url) args.push(url);
  const child = spawn(chromeExe(cfg), args, { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
}
