import type { ChromancerConfig } from "./config.js";

function matches(host: string, pathname: string, entry: string): boolean {
  const e = entry.trim().toLowerCase().replace(/^https?:\/\//, "");
  if (!e) return false;
  const slash = e.indexOf("/");
  const eHost = slash === -1 ? e : e.slice(0, slash);
  const ePath = slash === -1 ? "" : e.slice(slash);
  const hostOk = host === eHost || host.endsWith("." + eHost);
  return hostOk && (!ePath || pathname.toLowerCase().startsWith(ePath));
}

/**
 * Returns null when the URL may be used, otherwise a human-readable reason.
 * `allowBlank` lets about:blank / new-tab pages through (for opening empty tabs).
 */
export function checkUrl(cfg: ChromancerConfig, raw: string, allowBlank = false): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `Not a valid URL: ${raw}`;
  }
  if (allowBlank && (raw === "about:blank" || raw.startsWith("chrome://newtab"))) return null;
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return `Only http(s) pages are allowed (got ${u.protocol}).`;
  }
  const host = u.hostname.toLowerCase();
  for (const entry of cfg.blockedSites) {
    if (matches(host, u.pathname, entry)) {
      return `${host} is on Chromancer's blocked list ("${entry}"). Edit blockedSites in the config to change this.`;
    }
  }
  if (cfg.allowedSites.length && !cfg.allowedSites.some((e) => matches(host, u.pathname, e))) {
    return `${host} is not on Chromancer's allowed list.`;
  }
  return null;
}
