// DevTools features over CDP: console/network capture, emulation, performance, eval, dialogs, uploads.

import { cdp, dialogs, isAttached, onCdpDetach, onCdpEvent, pin, unpin } from "./input";

const MAX_CONSOLE = 500;
const MAX_NETWORK = 400;

interface ConsoleEntry {
  t: number;
  level: string;
  text: string;
  source: string;
  where?: string;
}

interface NetEntry {
  id: string;
  t: number;
  method: string;
  url: string;
  type?: string;
  status?: number;
  mime?: string;
  bytes?: number;
  ms?: number;
  failed?: string;
  fromCache?: boolean;
}

interface Watch {
  since: number;
  console: ConsoleEntry[];
  net: Map<string, NetEntry>;
}

const watches = new Map<number, Watch>();
const emulating = new Set<number>();

function argText(a: any): string {
  if (a === undefined) return "";
  if (a.value !== undefined) return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
  if (a.unserializableValue) return a.unserializableValue;
  if (a.preview?.properties) {
    const props = a.preview.properties.map((p: any) => `${p.name}: ${p.value}`).join(", ");
    return a.subtype === "array" ? `[${props}]` : `{${props}}`;
  }
  return a.description ?? a.type ?? "";
}

function pushConsole(w: Watch, e: ConsoleEntry) {
  if (e.text.length > 2000) e.text = e.text.slice(0, 2000) + "…";
  w.console.push(e);
  if (w.console.length > MAX_CONSOLE) w.console.splice(0, w.console.length - MAX_CONSOLE);
}

onCdpEvent((tabId, method, p) => {
  const w = watches.get(tabId);
  if (!w) return;
  switch (method) {
    case "Runtime.consoleAPICalled": {
      const f = p.stackTrace?.callFrames?.[0];
      pushConsole(w, {
        t: Date.now(),
        level: p.type === "warning" ? "warn" : p.type,
        text: (p.args ?? []).map(argText).join(" "),
        source: "console",
        where: f ? `${f.url}:${f.lineNumber + 1}` : undefined,
      });
      return;
    }
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails ?? {};
      pushConsole(w, {
        t: Date.now(),
        level: "error",
        text: d.exception?.description ?? d.text ?? "Uncaught exception",
        source: "exception",
        where: d.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : undefined,
      });
      return;
    }
    case "Log.entryAdded": {
      const e = p.entry;
      pushConsole(w, { t: Date.now(), level: e.level, text: e.text, source: e.source, where: e.url });
      return;
    }
    case "Network.requestWillBeSent": {
      w.net.set(p.requestId, {
        id: p.requestId,
        t: Date.now(),
        method: p.request.method,
        url: p.request.url,
        type: p.type,
      });
      if (w.net.size > MAX_NETWORK) w.net.delete(w.net.keys().next().value!);
      return;
    }
    case "Network.responseReceived": {
      const e = w.net.get(p.requestId);
      if (e) {
        e.status = p.response.status;
        e.mime = p.response.mimeType;
        e.fromCache = p.response.fromDiskCache || p.response.fromServiceWorker || undefined;
        e.type = p.type ?? e.type;
      }
      return;
    }
    case "Network.loadingFinished": {
      const e = w.net.get(p.requestId);
      if (e) {
        e.bytes = p.encodedDataLength;
        e.ms = Date.now() - e.t;
      }
      return;
    }
    case "Network.loadingFailed": {
      const e = w.net.get(p.requestId);
      if (e) {
        e.failed = p.blockedReason ? `blocked: ${p.blockedReason}` : p.errorText;
        e.ms = Date.now() - e.t;
      }
      return;
    }
  }
});

onCdpDetach((tabId) => {
  watches.delete(tabId);
  emulating.delete(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  watches.delete(tabId);
  emulating.delete(tabId);
});

export function isWatching(tabId: number) {
  return watches.has(tabId);
}

/** Start capturing console + network for a tab. Returns false if it was already on. */
export async function startWatch(tabId: number): Promise<boolean> {
  if (watches.has(tabId)) return false;
  watches.set(tabId, { since: Date.now(), console: [], net: new Map() });
  await pin(tabId);
  await cdp(tabId, "Runtime.enable");
  await cdp(tabId, "Log.enable"); // replays browser log entries collected so far (network errors, CSP, etc.)
  await cdp(tabId, "Network.enable", { maxResourceBufferSize: 5_000_000, maxTotalBufferSize: 50_000_000 });
  return true;
}

export async function stopWatch(tabId: number) {
  if (!watches.delete(tabId)) return false;
  if (isAttached(tabId)) {
    await cdp(tabId, "Runtime.disable").catch(() => {});
    await cdp(tabId, "Log.disable").catch(() => {});
    await cdp(tabId, "Network.disable").catch(() => {});
  }
  if (!emulating.has(tabId)) await unpin(tabId);
  return true;
}

export function consoleEntries(tabId: number, opts: { level?: string; limit?: number; clear?: boolean }) {
  const w = watches.get(tabId);
  if (!w) return null;
  const order = ["debug", "verbose", "log", "info", "warn", "error"];
  const min = opts.level ? order.indexOf(opts.level === "warning" ? "warn" : opts.level) : -1;
  let list = w.console.filter((e) => min < 0 || order.indexOf(e.level) >= min || (e.level === "error" && min >= 0));
  list = list.slice(-(opts.limit ?? 100));
  if (opts.clear) w.console = [];
  return { since: new Date(w.since).toISOString(), total: w.console.length, entries: list };
}

export function networkEntries(tabId: number, opts: { filter?: string; failedOnly?: boolean; limit?: number; clear?: boolean }) {
  const w = watches.get(tabId);
  if (!w) return null;
  const f = opts.filter?.toLowerCase();
  let list = [...w.net.values()].filter(
    (e) =>
      (!f || e.url.toLowerCase().includes(f) || (e.type ?? "").toLowerCase() === f) &&
      (!opts.failedOnly || e.failed || (e.status ?? 0) >= 400),
  );
  list = list.slice(-(opts.limit ?? 60));
  if (opts.clear) w.net.clear();
  return { since: new Date(w.since).toISOString(), entries: list };
}

export async function responseBody(tabId: number, requestId: string, maxChars = 20_000) {
  if (!watches.has(tabId)) throw new Error("Network capture is off for this tab. Call network_requests first.");
  let r: { body: string; base64Encoded: boolean };
  try {
    r = await cdp(tabId, "Network.getResponseBody", { requestId });
  } catch (e) {
    throw new Error(`No body available for ${requestId} (it may be a redirect, still loading, or evicted): ${(e as Error).message}`);
  }
  if (r.base64Encoded) return { binary: true, bytes: Math.round((r.body.length * 3) / 4) };
  return { body: r.body.length > maxChars ? r.body.slice(0, maxChars) : r.body, truncated: r.body.length > maxChars, length: r.body.length };
}

// ---- emulation ----------------------------------------------------------------------

const DEVICES: Record<string, { width: number; height: number; dpr: number; mobile: boolean; ua?: string }> = {
  "iphone-15": {
    width: 393, height: 852, dpr: 3, mobile: true,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  },
  "pixel-8": {
    width: 412, height: 915, dpr: 2.625, mobile: true,
    ua: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  },
  ipad: {
    width: 820, height: 1180, dpr: 2, mobile: true,
    ua: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  },
  laptop: { width: 1366, height: 768, dpr: 1, mobile: false },
  desktop: { width: 1920, height: 1080, dpr: 1, mobile: false },
};
export const DEVICE_NAMES = Object.keys(DEVICES);

export async function emulate(
  tabId: number,
  o: {
    device?: string; width?: number; height?: number; deviceScaleFactor?: number; mobile?: boolean;
    userAgent?: string; colorScheme?: "light" | "dark" | "no-preference"; offline?: boolean; reset?: boolean;
  },
) {
  if (o.reset) {
    emulating.delete(tabId);
    if (watches.has(tabId)) {
      await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
      await cdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
      await cdp(tabId, "Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
      await cdp(tabId, "Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
    } else {
      await unpin(tabId, true); // detaching clears every override
    }
    return { reset: true, note: "A user-agent override is fully cleared on the next page load." };
  }
  const d = o.device ? DEVICES[o.device.toLowerCase()] : undefined;
  if (o.device && !d) throw new Error(`Unknown device "${o.device}". Known: ${DEVICE_NAMES.join(", ")}`);
  await pin(tabId);
  emulating.add(tabId);
  const applied: Record<string, unknown> = {};
  const width = o.width ?? d?.width;
  const height = o.height ?? d?.height;
  if (width && height) {
    const mobile = o.mobile ?? d?.mobile ?? false;
    const dpr = o.deviceScaleFactor ?? d?.dpr ?? 1;
    await cdp(tabId, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile });
    await cdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 0 });
    Object.assign(applied, { width, height, deviceScaleFactor: dpr, mobile });
  }
  const ua = o.userAgent ?? d?.ua;
  if (ua) {
    await cdp(tabId, "Emulation.setUserAgentOverride", { userAgent: ua });
    applied.userAgent = ua;
  }
  if (o.colorScheme) {
    await cdp(tabId, "Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: o.colorScheme }] });
    applied.colorScheme = o.colorScheme;
  }
  if (o.offline !== undefined) {
    await cdp(tabId, "Network.enable");
    await cdp(tabId, "Network.emulateNetworkConditions", { offline: o.offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    applied.offline = o.offline;
  }
  return { applied, note: "Reload the page if layout or user agent doesn't update. Use emulate {reset:true} to undo." };
}

// ---- performance, eval, dialogs, uploads -------------------------------------------------

export async function cdpMetrics(tabId: number) {
  await cdp(tabId, "Performance.enable");
  const { metrics } = await cdp<{ metrics: Array<{ name: string; value: number }> }>(tabId, "Performance.getMetrics");
  const want = ["Documents", "Frames", "Nodes", "JSEventListeners", "LayoutCount", "RecalcStyleCount", "ScriptDuration", "TaskDuration", "JSHeapUsedSize", "JSHeapTotalSize"];
  const out: Record<string, number> = {};
  for (const m of metrics) {
    if (!want.includes(m.name)) continue;
    out[m.name] = /Duration/.test(m.name) ? Math.round(m.value * 1000) : /Heap/.test(m.name) ? Math.round(m.value / 1024) : m.value;
  }
  await cdp(tabId, "Performance.disable").catch(() => {});
  return {
    ...out,
    units: "ScriptDuration/TaskDuration in ms since page load; JSHeap in KB",
  };
}

export async function evaluate(tabId: number, code: string) {
  const r = await cdp<any>(tabId, "Runtime.evaluate", {
    expression: code,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    replMode: true,
    timeout: 15_000,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Script threw an error");
  }
  const v = r.result?.value;
  const text = v === undefined ? (r.result?.description ?? String(r.result?.type)) : typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return { result: text.length > 20_000 ? text.slice(0, 20_000) + "…" : text, type: r.result?.type };
}

export async function handleDialog(tabId: number, accept: boolean, promptText?: string) {
  const d = dialogs.get(tabId);
  try {
    await cdp(tabId, "Page.handleJavaScriptDialog", { accept, promptText });
  } catch (e) {
    throw new Error(`No JavaScript dialog is open in this tab (${(e as Error).message}).`);
  }
  dialogs.delete(tabId);
  return { handled: d ?? { type: "dialog" }, accepted: accept };
}

/** Find a DOM node (across frames and shadow roots) carrying data-chromancer-upload=<nonce>. */
export async function setUploadFiles(tabId: number, nonce: string, files: string[]) {
  const { root } = await cdp<{ root: any }>(tabId, "DOM.getDocument", { depth: -1, pierce: true });
  let found: number | null = null;
  const stack = [root];
  while (stack.length && found === null) {
    const n = stack.pop();
    const attrs: string[] = n.attributes ?? [];
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i] === "data-chromancer-upload" && attrs[i + 1] === nonce) found = n.nodeId;
    }
    for (const k of ["children", "shadowRoots", "contentDocument"]) {
      const c = n[k];
      if (Array.isArray(c)) stack.push(...c);
      else if (c) stack.push(c);
    }
  }
  if (found === null) throw new Error("Could not locate the file input through DevTools.");
  await cdp(tabId, "DOM.setFileInputFiles", { nodeId: found, files });
  await cdp(tabId, "DOM.disable").catch(() => {});
}
