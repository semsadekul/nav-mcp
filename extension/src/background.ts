// Nav extension service worker.
// Connects ONLY to ws://127.0.0.1:<port>/ws and runs commands from the paired Nav server.

import {
  DEFAULT_PORT,
  type CommandMsg,
  type ExtToServer,
  type ServerToExt,
  type TabInfo,
} from "../../shared/protocol";
import { pageAgent, type Target } from "./pageAgent";
import { pageSettle } from "./settle";
import { cdp, detachAll, dialogs, insertText, mouseClick, mouseMove, pressKey, typeSlowly, wheel, type DialogInfo } from "./input";
import {
  consoleEntries, cdpMetrics, emulate, evaluate, handleDialog, isWatching, networkEntries, responseBody,
  setUploadFiles, startWatch, stopWatch,
} from "./devtools";

const VERSION = chrome.runtime.getManifest().version;
const RECONNECT_ALARM = "nav-reconnect";

interface Stored {
  token?: string;
  profileDir?: string;
  port?: number;
  paused?: boolean;
}

type ConnState = "unpaired" | "offline" | "connecting" | "connected";

let ws: WebSocket | null = null;
let connState: ConnState = "offline";
let lastError = "";
let pingTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 2000;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let probing = false;

const getStored = () => chrome.storage.local.get(["token", "profileDir", "port", "paused"]) as Promise<Stored>;

// ---- badge ------------------------------------------------------------------

async function setState(s: ConnState, err = "") {
  connState = s;
  if (err) lastError = err;
  const { paused } = await getStored();
  const [text, color] = takeover
    ? ["YOU", "#f59e0b"]
    : paused
    ? ["II", "#f59e0b"]
    : s === "connected"
      ? ["ON", "#14b8a6"]
      : s === "connecting"
        ? ["…", "#8b5cf6"]
        : ["", "#000000"];
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({
    title: `Nav: ${paused ? "paused" : s}${lastError && s !== "connected" ? ` (${lastError})` : ""}`,
  });
}

// ---- connection ---------------------------------------------------------------

function send(msg: ExtToServer) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void connect(), retryDelay);
  retryDelay = Math.min(retryDelay * 2, 5_000); // localhost refusals are cheap; reconnect fast when Claude starts
}

async function connect(pair?: { nonce: string; profileDir: string; port: number }) {
  const s = await getStored();
  if (!pair) {
    if (!s.token || !s.profileDir) return setState("unpaired", "Not paired yet");
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  } else if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }

  const port = pair?.port ?? s.port ?? DEFAULT_PORT;
  if (!pair) {
    // A refused WebSocket logs an uncatchable error on chrome://extensions, so probe with fetch first.
    if (probing) return;
    probing = true;
    const up = await fetch(`http://127.0.0.1:${port}/health`, { cache: "no-store" }).then((r) => r.ok, () => false);
    probing = false;
    if (!up) {
      void setState("offline", "Nav server is not running");
      return scheduleRetry();
    }
    if (ws) return; // a pairing connect started meanwhile
  }
  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws = sock;
  void setState("connecting");

  sock.onopen = () => {
    send(
      pair
        ? { type: "pair", nonce: pair.nonce, profileDir: pair.profileDir, version: VERSION }
        : { type: "hello", token: s.token!, profileDir: s.profileDir!, version: VERSION },
    );
  };

  sock.onmessage = (ev) => {
    let msg: ServerToExt;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    void onServerMessage(msg, port);
  };

  sock.onclose = () => {
    // the AI session went away: release tabs (hides Chrome's debugging bar) unless it's back within a minute
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      if (connState !== "connected") void detachAll();
    }, 60_000);
    if (ws !== sock) return;
    ws = null;
    clearInterval(pingTimer);
    void setState("offline", lastError || "Nav server is not running");
    void getStored().then((st) => st.token && scheduleRetry());
  };
  sock.onerror = () => {};
}

async function onServerMessage(msg: ServerToExt, port: number) {
  switch (msg.type) {
    case "welcome":
      if (msg.token) await chrome.storage.local.set({ token: msg.token, profileDir: msg.profileDir, port });
      lastError = "";
      retryDelay = 2000;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ type: "ping" }), 20_000); // also keeps the service worker alive
      await setState("connected");
      return;
    case "reject":
      lastError = msg.reason;
      if (/token/i.test(msg.reason)) await chrome.storage.local.remove(["token"]);
      return;
    case "pong":
      return;
    case "cmd":
      return runCommand(msg);
  }
}

// ---- pairing: watch for the server's /pair page in this profile ------------------

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  const url = change.url ?? (change.status === "loading" ? tab.url : undefined);
  if (!url) return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.pathname !== "/pair") return;
  const port = Number(u.port);
  const nonce = u.searchParams.get("nonce");
  const profileDir = u.searchParams.get("profile");
  if (!nonce || !profileDir || !(port >= 1024 && port <= 65535)) return;
  void connect({ nonce, profileDir, port });
});

// ---- keep trying while Chrome runs --------------------------------------------------

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => a.name === RECONNECT_ALARM && void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();

// ---- popup messages ------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg?.type === "takeOver" && sender.tab?.id !== undefined) {
    void startTakeover(sender.tab.id, "user").then(() => reply({ ok: true }));
    return true;
  }
  if (msg?.type === "giveBack") {
    void giveBack().then((ok) => reply({ ok }));
    return true;
  }
  if (msg?.type === "stopFromPage") {
    // the Stop pill Nav draws on pages it controls
    void (async () => {
      await chrome.storage.local.set({ paused: true });
      await detachAll();
      await setState(connState);
      reply({ paused: true });
    })();
    return true;
  }
  (async () => {
    if (msg?.type === "setPaused") {
      await chrome.storage.local.set({ paused: !!msg.paused });
      if (msg.paused) await detachAll();
      await setState(connState);
    } else if (msg?.type === "forget") {
      await chrome.storage.local.remove(["token", "profileDir", "port"]);
      if (ws) {
        ws.onclose = null;
        ws.close();
        ws = null;
      }
      await setState("unpaired", "Pairing removed");
    } else if (msg?.type === "reconnect") {
      retryDelay = 2000;
      await connect();
    }
    const s = await getStored();
    reply({
      state: connState,
      profileDir: s.profileDir ?? null,
      paused: !!s.paused,
      lastError,
      version: VERSION,
      takeover: takeover ? { by: takeover.by, reason: takeover.reason, client: ui.client } : null,
    });
  })();
  return true; // async reply
});

// ---- commands ----------------------------------------------------------------------

function info(t: chrome.tabs.Tab): TabInfo {
  return { tabId: t.id!, windowId: t.windowId, active: t.active, title: t.title ?? "", url: t.url ?? t.pendingUrl ?? "" };
}

// The "working tab": the tab Nav last opened, selected or acted on. Calls without a tabId go
// there, NOT to whatever window the user happened to click last, so the user can keep using other
// windows while Claude works. Kept in session storage so it survives service-worker restarts.
async function getWorkTab(): Promise<number | undefined> {
  return ((await chrome.storage.session.get("workTab")) as { workTab?: number }).workTab;
}
async function setWorkTab(tabId: number | undefined) {
  if (tabId === undefined) await chrome.storage.session.remove("workTab");
  else await chrome.storage.session.set({ workTab: tabId });
}
chrome.tabs.onRemoved.addListener((id) => {
  void getWorkTab().then((w) => {
    if (w === id) void setWorkTab(undefined);
  });
});

// ---- who is driving: tab group + on-page pointer ------------------------------------------
// The server sends the AI app's name with every command. Tabs Nav works in go into a tab
// group called "🔮 <app>", so you can always see which tab is being controlled and by whom.

const ui = { client: "Claude", cursor: true, frame: true };

async function ensureGroup(tab: chrome.tabs.Tab) {
  if (tab.id === undefined || tab.windowId === undefined) return;
  const title = `🔮 ${ui.client}`;
  try {
    if (tab.groupId !== undefined && tab.groupId !== -1) {
      const g = await chrome.tabGroups.get(tab.groupId);
      if (g.title === title || g.title?.startsWith("🔮")) return; // already ours (or another Nav app's)
      return; // the user's own group: leave it alone
    }
    const [existing] = await chrome.tabGroups.query({ windowId: tab.windowId, title });
    if (existing) {
      await chrome.tabs.group({ tabIds: [tab.id], groupId: existing.id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(groupId, { title, color: "purple", collapsed: false });
    }
  } catch {
    /* windows that don't allow groups (popups, apps): skip */
  }
}

async function resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
  const t = await resolveTabInner(tabId);
  await ensureGroup(t);
  return t;
}

async function resolveTabInner(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === "number") {
    const t = await chrome.tabs.get(tabId);
    await setWorkTab(tabId);
    return t;
  }
  const w = await getWorkTab();
  if (w !== undefined) {
    try {
      return await chrome.tabs.get(w);
    } catch {
      await setWorkTab(undefined);
    }
  }
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
  const pick = t ?? (await chrome.tabs.query({ active: true, windowType: "normal" }))[0];
  if (!pick) throw new Error("No open tab in this profile. Use tab_new.");
  await setWorkTab(pick.id);
  return pick;
}

/** Run `start`, then wait until the tab finishes loading (or the timeout passes). */
function navigateAndWait(tabId: number, start: () => Promise<unknown>, timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    const done = (ok: boolean) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve(ok);
    };
    const onUpd = (id: number, change: { status?: string; url?: string }) => {
      if (id !== tabId) return;
      if (change.status === "loading" || change.url) sawLoading = true;
      if (change.status === "complete" && sawLoading) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    start().catch((e) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      reject(e);
    });
  });
}

async function withLoad(tabId: number, start: () => Promise<unknown>) {
  const loaded = await navigateAndWait(tabId, start);
  const t = await chrome.tabs.get(tabId);
  return { ...info(t), loaded };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run the in-page agent in one frame (0 = top). Fails fast if a JavaScript dialog is freezing the page. */
async function agent<T = any>(tabId: number, op: string, arg: unknown = {}, frameId = 0): Promise<T> {
  const d = dialogs.get(tabId);
  if (d) throw new Error(dialogMsg(d));
  let res;
  try {
    const run = chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: pageAgent, args: [op, arg] });
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("__timeout")), 12_000));
    [res] = await Promise.race([run, timeout]);
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "__timeout") {
      const dd = dialogs.get(tabId);
      throw new Error(dd ? dialogMsg(dd) : "The page did not respond in 12s. A JavaScript dialog may be open; try handle_dialog, or reload.");
    }
    throw new Error(`Cannot access this page: ${msg}`);
  }
  const v = res?.result as any;
  if (!v) throw new Error("The page did not answer (it may still be loading, or it is a browser page like chrome://).");
  if (v.error) throw new Error(v.error);
  if (frameId !== 0) {
    // show refs the way snapshot does for this frame ("f2:e5"), so they can be reused as-is
    const idx = indexOf(remember(tabId, [frameId]), frameId);
    for (const k of ["desc", "covered"]) {
      if (typeof v[k] === "string") v[k] = v[k].replace(/\[ref=(e\d+)\]/g, `[ref=f${idx}:$1]`);
    }
  }
  return v as T;
}

function dialogMsg(d: DialogInfo) {
  return `A JavaScript ${d.type} dialog is open: ${JSON.stringify(d.message)}. Use handle_dialog to accept or dismiss it.`;
}

// ---- frames -----------------------------------------------------------------------------
// Refs from the top frame look like "e5"; refs inside iframes look like "f2:e5" where 2 is the
// frame's index in the last snapshot/find of that tab.

const frameIndex = new Map<number, Map<number, number>>(); // tabId -> (index -> frameId)

function remember(tabId: number, frameIds: number[]) {
  const m = frameIndex.get(tabId) ?? new Map<number, number>([[0, 0]]);
  for (const id of frameIds) if (![...m.values()].includes(id)) m.set(m.size, id);
  frameIndex.set(tabId, m);
  return m;
}
const indexOf = (m: Map<number, number>, frameId: number) => [...m.entries()].find(([, id]) => id === frameId)?.[0] ?? -1;

interface Located {
  frameId: number;
  target: Target;
}

/** Work out which frame a target lives in. Text/selector targets search the top frame first, then iframes. */
async function locate(tabId: number, target: Target): Promise<Located> {
  if (!target) throw new Error("Give a ref (from snapshot), a CSS selector, or element text.");
  if (target.ref) {
    const m = /^f(\d+):(e\d+)$/.exec(target.ref);
    if (!m) return { frameId: 0, target: { ref: target.ref } };
    const frameId = frameIndex.get(tabId)?.get(Number(m[1]));
    if (frameId === undefined) throw new Error(`Frame for ${target.ref} is unknown. Take a new snapshot.`);
    return { frameId, target: { ref: m[2] } };
  }
  let firstErr: Error | null = null;
  try {
    await agent(tabId, "describe", { target }, 0);
    return { frameId: 0, target };
  } catch (e) {
    firstErr = e as Error;
    if (dialogs.get(tabId)) throw e;
  }
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  for (const f of frames) {
    if (f.frameId === 0) continue;
    try {
      await agent(tabId, "describe", { target }, f.frameId);
      remember(tabId, [f.frameId]);
      return { frameId: f.frameId, target };
    } catch {
      /* not in this frame */
    }
  }
  throw firstErr;
}

/** Offset of a frame's viewport inside the top-level viewport, or null if it can't be worked out. */
async function frameOffset(tabId: number, frameId: number): Promise<{ x: number; y: number } | null> {
  if (frameId === 0) return { x: 0, y: 0 };
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const byId = new Map(frames.map((f) => [f.frameId, f]));
  let x = 0;
  let y = 0;
  let cur = frameId;
  for (let hops = 0; cur !== 0 && hops < 10; hops++) {
    const f = byId.get(cur);
    if (!f) return null;
    const siblings = frames.filter((s) => s.parentFrameId === f.parentFrameId);
    const r = await agent<{ found: boolean; x: number; y: number }>(
      tabId, "iframeOffset", { url: f.url, index: siblings.indexOf(f), siblings: siblings.length }, f.parentFrameId,
    ).catch(() => ({ found: false, x: 0, y: 0 }));
    if (!r.found) return null;
    x += r.x;
    y += r.y;
    cur = f.parentFrameId;
  }
  return cur === 0 ? { x, y } : null;
}

/** Scroll a target into view and return its centre in top-level viewport coordinates. */
async function pointOf(tabId: number, loc: Located) {
  const p = await agent<{ x: number; y: number; left: number; top: number; w: number; h: number; desc: string; covered: string | null }>(
    tabId, "point", { target: loc.target }, loc.frameId,
  );
  const off = await frameOffset(tabId, loc.frameId);
  if (!off) return { ...p, coords: false as const };
  return {
    ...p,
    x: Math.round(p.x + off.x),
    y: Math.round(p.y + off.y),
    left: p.left + off.x,
    top: p.top + off.y,
    coords: true as const,
  };
}

/** Glide the visible pointer to a spot (top-frame coordinates) and outline the element. */
async function showPointer(
  tabId: number,
  p: { x: number; y: number; left?: number; top?: number; w?: number; h?: number; coords?: boolean },
  kind: "click" | "hover" | "type" | "scroll" | "select",
) {
  if (!ui.cursor || p.coords === false) return;
  const box = p.w ? { left: p.left, top: p.top, w: p.w, h: p.h } : undefined;
  try {
    const r = await agent<{ ms: number }>(tabId, "cursor", { x: p.x, y: p.y, box, kind, label: ui.client, frame: ui.frame }, 0);
    // act as the pointer lands (short hops barely wait; long trips up to ~0.4 s)
    if (r.ms) await sleep(Math.round(r.ms * 0.9));
  } catch {
    /* never let the pointer break an action */
  }
}

/** Snapshot/find across every frame; iframe refs get an "fN:" prefix. */
async function acrossFrames(tabId: number, op: "snapshot" | "find", arg: Record<string, unknown>) {
  if (dialogs.get(tabId)) throw new Error(dialogMsg(dialogs.get(tabId)!));
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageAgent, args: [op, arg] });
  const top = results.find((r) => r.frameId === 0)?.result as any;
  if (!top) throw new Error("The page did not answer (it may still be loading, or it is a browser page like chrome://).");
  if (top.error) throw new Error(top.error);
  if (op === "snapshot") frameIndex.set(tabId, new Map([[0, 0]]));
  const m = remember(tabId, results.filter((r) => r.frameId !== 0 && (r.result as any)?.count > 0).map((r) => r.frameId));
  const lines: string[] = [...top.lines];
  let count = top.count;
  let total = top.total;
  for (const r of results) {
    const v = r.result as any;
    if (r.frameId === 0 || !v || v.error || !v.count) continue;
    const idx = indexOf(m, r.frameId);
    let where = v.url ?? "";
    try {
      const u = new URL(where);
      where = u.host + u.pathname;
    } catch {
      /* keep raw */
    }
    lines.push(`## frame f${idx}: ${where}`);
    for (const l of v.lines as string[]) lines.push(l.startsWith("##") ? `#${l}` : l.replace(/\[ref=(e\d+)\]/g, `[ref=f${idx}:$1]`));
    count += v.count;
    total += v.total;
  }
  return { ...top, lines, count, total, truncated: total > count, frames: m.size - 1 };
}

// ---- take over / give back ------------------------------------------------------------------
// You can take the wheel at any time (click or type on the page, or press "Take over"), and the AI can
// ask you to (wait_for_user: CAPTCHAs, logins, payments). While you're in control Nav refuses
// to act on or read the profile, and it stops recording console/network on that tab. "Done" hands back.

interface Takeover {
  tabId: number;
  by: "user" | "agent";
  reason?: string;
  since: number;
}
let takeover: Takeover | null = null;
let giveBackWaiters: Array<(handedBack: boolean) => void> = [];
void chrome.storage.session.get("takeover").then((v) => (takeover = (v as { takeover?: Takeover }).takeover ?? takeover));

/** Commands still allowed while the user is in control (they don't touch or read the page). */
const TAKEOVER_OK = new Set<string>(["tabs_list", "current_url", "focus", "wait_for_user", "reload_extension"]);

async function showTakeoverUi(tabId: number, mode: "you" | "working", reason?: string) {
  await chrome.scripting
    .executeScript({ target: { tabId, frameIds: [0] }, func: pageAgent, args: ["takeover", { mode, reason, label: ui.client }] })
    .catch(() => {});
}

async function startTakeover(tabId: number, by: Takeover["by"], reason?: string) {
  const changed = !takeover || takeover.tabId !== tabId || (reason && takeover.reason !== reason);
  takeover = { tabId, by, reason: reason ?? takeover?.reason, since: takeover?.since ?? Date.now() };
  await chrome.storage.session.set({ takeover });
  await stopWatch(tabId).catch(() => {}); // don't record what the user does while they're in control
  if (changed) await showTakeoverUi(tabId, "you", takeover.reason);
  await setState(connState);
}

async function giveBack() {
  if (!takeover) return false;
  const tabId = takeover.tabId;
  takeover = null;
  await chrome.storage.session.remove("takeover");
  const waiters = giveBackWaiters;
  giveBackWaiters = [];
  for (const w of waiters) w(true);
  await showTakeoverUi(tabId, "working");
  await setState(connState);
  return true;
}

function waitForGiveBack(ms: number): Promise<boolean> {
  if (!takeover) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      giveBackWaiters = giveBackWaiters.filter((w) => w !== done);
      resolve(false);
    }, ms);
    const done = (v: boolean) => {
      clearTimeout(timer);
      resolve(v);
    };
    giveBackWaiters.push(done);
  });
}

// the page reloads or navigates while you're in control: bring the amber banner back
chrome.tabs.onUpdated.addListener((id, change) => {
  if (takeover && id === takeover.tabId && change.status === "complete") void showTakeoverUi(id, "you", takeover.reason);
});
// closing that tab ends the takeover
chrome.tabs.onRemoved.addListener((id) => {
  if (takeover && id === takeover.tabId) void giveBack();
});

/** Tell the page "this input is Nav's", so it isn't mistaken for the user taking over. */
async function expectInput(tabId: number | undefined, ms: number) {
  // An open alert/confirm freezes page scripts, so injecting would block until someone closes it
  // (the action then hangs and handle_dialog arrives too late). Skip it, and never wait long.
  if (tabId === undefined || dialogs.has(tabId)) return;
  const inject = chrome.scripting
    .executeScript({ target: { tabId, frameIds: [0] }, func: pageAgent, args: ["expect", { ms }] })
    .catch(() => {});
  await Promise.race([inject, sleep(1000)]);
}

let lastCommandAt = 0;
const SESSION_IDLE_MS = 5 * 60_000;

// The AI's tab reloads or navigates mid-session: put the frame (and take-over detection) back right away.
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status !== "complete" || takeover || Date.now() - lastCommandAt > SESSION_IDLE_MS) return;
  void getWorkTab().then((w) => {
    if (w === id) void pingIndicator();
  });
});

/** Keep the "working" frame and Stop pill up on the working tab while the AI session is active. */
async function pingIndicator() {
  if (!ui.frame || takeover) return;
  const w = await getWorkTab();
  if (w === undefined || dialogs.has(w)) return;
  await chrome.scripting
    .executeScript({ target: { tabId: w, frameIds: [0] }, func: pageAgent, args: ["indicator", { label: ui.client }] })
    .catch(() => {}); // browser pages (chrome://) can't show it: fine
}

/** Actions need the tab and its window in front so the page isn't hidden, throttled, or stale in screenshots. */
async function activeTab(tabId?: number) {
  const t = await resolveTab(tabId);
  const w = await chrome.windows.get(t.windowId).catch(() => undefined);
  if (w && (!w.focused || w.state === "minimized")) {
    await chrome.windows.update(t.windowId, {
      focused: true,
      state: w.state === "minimized" ? "normal" : undefined,
    }).catch(() => {});
  }
  if (!t.active) {
    await chrome.tabs.update(t.id!, { active: true });
    await sleep(150);
  }
  return t;
}

/**
 * After an action, wait only as long as the page needs: until it stops changing (min ~120 ms), or, if
 * the action started a page load, until that load finishes. Returns early if a dialog opens.
 */
async function afterAction(tabId: number, extra: Record<string, unknown>) {
  let navigating = false;
  const onUpd = (id: number, change: { status?: string; url?: string }) => {
    if (id === tabId && (change.status === "loading" || change.url)) navigating = true;
  };
  chrome.tabs.onUpdated.addListener(onUpd);
  try {
    const quiet = chrome.scripting
      .executeScript({ target: { tabId, frameIds: [0] }, func: pageSettle, args: [120, 1500] })
      .catch(() => null); // page navigating away: the script is cut off, which is fine
    const dialogOpen = new Promise<void>((resolve) => {
      const tick = () => (dialogs.has(tabId) ? resolve() : setTimeout(tick, 40));
      tick();
    });
    await Promise.race([quiet, dialogOpen, sleep(1800)]);
    const t0 = await chrome.tabs.get(tabId);
    if ((navigating || t0.status === "loading") && !dialogs.has(tabId)) {
      // the click/key started a page load: wait for it, then let the new page settle briefly
      await new Promise<void>((resolve) => {
        const done = () => {
          chrome.tabs.onUpdated.removeListener(onLoad);
          clearTimeout(timer);
          resolve();
        };
        const onLoad = (id: number, change: { status?: string }) => id === tabId && change.status === "complete" && done();
        const timer = setTimeout(done, 15_000);
        chrome.tabs.onUpdated.addListener(onLoad);
        void chrome.tabs.get(tabId).then((t) => t.status === "complete" && done(), done);
      });
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: pageSettle, args: [120, 1000] }).catch(() => {});
    }
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpd);
  }
  const t = await chrome.tabs.get(tabId);
  const d = dialogs.get(tabId);
  return { ...extra, url: t.url ?? "", title: t.title ?? "", loading: t.status === "loading", dialog: d ? dialogMsg(d) : undefined };
}

function modBits(modifiers?: string[]) {
  let mods = 0;
  for (const m of modifiers ?? []) mods |= ({ alt: 1, control: 2, ctrl: 2, meta: 4, shift: 8 } as Record<string, number>)[m.toLowerCase()] ?? 0;
  return mods;
}

const handlers: Record<CommandMsg["name"], (a: Record<string, any>) => Promise<unknown>> = {
  async tabs_list() {
    const w = await getWorkTab();
    const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title ?? ""]));
    return (await chrome.tabs.query({})).map((t) => ({
      ...info(t),
      working: t.id === w,
      group: t.groupId !== undefined && t.groupId !== -1 ? groups.get(t.groupId) : undefined,
    }));
  },
  async tab_new({ url, reuseBlank }) {
    // open next to the working tab (same window) when there is one
    const w = await getWorkTab();
    let windowId = w !== undefined ? await chrome.tabs.get(w).then((t) => t.windowId, () => undefined) : undefined;
    if (windowId === undefined) {
      windowId = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((x) => x.id, () => undefined);
    }
    if (windowId !== undefined) {
      const win = await chrome.windows.get(windowId).catch(() => undefined);
      if (win && (!win.focused || win.state === "minimized")) {
        await chrome.windows.update(windowId, {
          focused: true,
          state: win.state === "minimized" ? "normal" : undefined,
        }).catch(() => {});
      }
    }
    // Reuse an empty "New Tab" in that window instead of piling up tabs.
    if (url && reuseBlank !== false && windowId !== undefined) {
      const [blank] = await chrome.tabs.query({ windowId, active: true });
      const u = blank?.url ?? blank?.pendingUrl ?? "";
      if (blank && /^(chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?|about:blank)$/.test(u)) {
        await setWorkTab(blank.id);
        await ensureGroup(blank);
        return withLoad(blank.id!, () => chrome.tabs.update(blank.id!, { url }));
      }
    }
    const t = await chrome.tabs.create({ active: true, windowId });
    await setWorkTab(t.id);
    await ensureGroup(t);
    if (!url) return info(t);
    return withLoad(t.id!, () => chrome.tabs.update(t.id!, { url }));
  },
  async tab_select({ tabId }) {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t!.windowId, { focused: true });
    await setWorkTab(tabId);
    return info(t!);
  },
  async tab_close({ tabId }) {
    await chrome.tabs.remove(tabId);
    return true;
  },
  async navigate({ url, tabId }) {
    const t = await activeTab(tabId);
    return withLoad(t.id!, () => chrome.tabs.update(t.id!, { url }));
  },
  async go_back({ tabId }) {
    const t = await activeTab(tabId);
    return withLoad(t.id!, () => chrome.tabs.goBack(t.id!));
  },
  async go_forward({ tabId }) {
    const t = await resolveTab(tabId);
    return withLoad(t.id!, () => chrome.tabs.goForward(t.id!));
  },
  async reload({ tabId }) {
    const t = await resolveTab(tabId);
    return withLoad(t.id!, () => chrome.tabs.reload(t.id!));
  },
  async current_url({ tabId }) {
    return info(await resolveTab(tabId));
  },
  async get_text({ tabId, maxChars }) {
    const t = await resolveTab(tabId);
    if (dialogs.get(t.id!)) throw new Error(dialogMsg(dialogs.get(t.id!)!));
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: t.id! },
      args: [Number(maxChars) || 20_000],
      func: (max: number) => {
        const raw = (document.body?.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        return {
          url: location.href,
          title: document.title,
          text: raw.length > max ? raw.slice(0, max) : raw,
          truncated: raw.length > max,
        };
      },
    });
    if (!res?.result) throw new Error("Could not read this page (browser pages like chrome:// cannot be read).");
    return res.result;
  },
  async screenshot({ tabId, format, showOverlay }) {
    const t = await resolveTab(tabId);
    const fmt = format === "jpeg" ? "jpeg" : "png";
    const layer = (op: "uiHide" | "uiShow") =>
      chrome.scripting.executeScript({ target: { tabId: t.id!, frameIds: [0] }, func: pageAgent, args: [op, {}] }).catch(() => {});
    if (!showOverlay) await layer("uiHide"); // the AI should see the page, not Nav's pointer and frame
    try {
      // Background tab: capture it through DevTools so the user's view doesn't switch.
      // (For the tab on screen, captureVisibleTab below is several times faster.)
      if (!t.active) {
        const shot = await Promise.race([
          cdp<{ data: string }>(t.id!, "Page.captureScreenshot", { format: fmt, quality: fmt === "jpeg" ? 80 : undefined }),
          sleep(4000).then(() => null),
        ]);
        if (shot?.data) return { url: t.url ?? "", dataUrl: `data:image/${fmt};base64,${shot.data}` };
      }
      // fallback: show the tab and grab what's visible
      if (!t.active) {
        await chrome.tabs.update(t.id!, { active: true });
        await sleep(250);
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(t.windowId, { format: fmt, quality: 80 });
      return { url: t.url ?? "", dataUrl };
    } finally {
      await layer("uiShow");
    }
  },

  // ---- Phase 3: interaction (frame-aware) ----
  async snapshot({ tabId, interactiveOnly, max }) {
    const t = await resolveTab(tabId);
    return acrossFrames(t.id!, "snapshot", { interactiveOnly, max });
  },
  async find({ tabId, query, max }) {
    const t = await resolveTab(tabId);
    return acrossFrames(t.id!, "find", { query, max });
  },
  async click({ tabId, target, button, double, modifiers }) {
    const t = await activeTab(tabId);
    const loc = await locate(t.id!, target);
    const p = await pointOf(t.id!, loc);
    if (!p.coords) {
      const r = await agent<{ desc: string }>(t.id!, "synthClick", { target: loc.target }, loc.frameId);
      return afterAction(t.id!, { clicked: r.desc, note: "Used a scripted click (frame position unknown)." });
    }
    await showPointer(t.id!, p, "click");
    await mouseClick(t.id!, p.x, p.y, { button: button ?? "left", clickCount: double ? 2 : 1, modifiers: modBits(modifiers) });
    return afterAction(t.id!, { clicked: p.desc, coveredBy: p.covered });
  },
  async hover({ tabId, target }) {
    const t = await activeTab(tabId);
    const loc = await locate(t.id!, target);
    const p = await pointOf(t.id!, loc);
    if (!p.coords) throw new Error("Can't hover: the element's frame position is unknown.");
    await showPointer(t.id!, p, "hover");
    await mouseMove(t.id!, p.x, p.y);
    return afterAction(t.id!, { hovered: p.desc });
  },
  async type({ tabId, target, text, clear, submit, slowly }) {
    const t = await activeTab(tabId);
    let desc = "focused element";
    if (target) {
      const loc = await locate(t.id!, target);
      const p = await pointOf(t.id!, loc);
      await showPointer(t.id!, p, "type");
      if (p.coords) await mouseClick(t.id!, p.x, p.y);
      const f = await agent<{ desc: string }>(t.id!, "focus", { target: loc.target, clear }, loc.frameId);
      desc = f.desc;
      if (clear) await pressKey(t.id!, "Delete");
    } else if (clear) {
      await pressKey(t.id!, "Control+A");
    }
    const rawText = String(text);
    const useSlowly = slowly ?? rawText.length <= 200;
    if (useSlowly) await typeSlowly(t.id!, rawText);
    else await insertText(t.id!, rawText);
    if (submit) await pressKey(t.id!, "Enter");
    return afterAction(t.id!, { typedInto: desc, chars: String(text).length, submitted: !!submit });
  },
  async press_key({ tabId, keys }) {
    const t = await activeTab(tabId);
    for (const k of String(keys).split(/\s+/).filter(Boolean)) await pressKey(t.id!, k);
    return afterAction(t.id!, { pressed: keys });
  },
  async select_option({ tabId, target, values }) {
    const t = await activeTab(tabId);
    const loc = await locate(t.id!, target);
    if (ui.cursor) await showPointer(t.id!, await pointOf(t.id!, loc), "select");
    const r = await agent<{ desc: string }>(t.id!, "select", { target: loc.target, values }, loc.frameId);
    return afterAction(t.id!, { selected: r.desc });
  },
  async check({ tabId, target, checked }) {
    const t = await activeTab(tabId);
    const loc = await locate(t.id!, target);
    const s = await agent<{ checked: boolean; desc: string }>(t.id!, "state", { target: loc.target }, loc.frameId);
    if (s.checked === !!checked) return { unchanged: s.desc };
    const p = await pointOf(t.id!, loc);
    await showPointer(t.id!, p, "click");
    if (p.coords) await mouseClick(t.id!, p.x, p.y);
    else await agent(t.id!, "synthClick", { target: loc.target }, loc.frameId);
    const after = await agent<{ checked: boolean; desc: string }>(t.id!, "state", { target: loc.target }, loc.frameId);
    if (after.checked !== !!checked) throw new Error(`Clicked, but ${after.desc} did not change. It may need a click on its label instead.`);
    return afterAction(t.id!, { now: after.desc });
  },
  async scroll({ tabId, target, direction, amount }) {
    const t = await activeTab(tabId);
    if (target) {
      const loc = await locate(t.id!, target);
      const p = await agent<{ desc: string }>(t.id!, "point", { target: loc.target }, loc.frameId);
      return { scrolledTo: p.desc };
    }
    const v = await agent<{ w: number; h: number }>(t.id!, "viewport");
    const px = (Number(amount) || 5) * 100;
    const dir = String(direction ?? "down");
    await showPointer(t.id!, { x: Math.round(v.w / 2), y: Math.round(v.h / 2) }, "scroll");
    await wheel(t.id!, Math.round(v.w / 2), Math.round(v.h / 2), dir === "left" ? -px : dir === "right" ? px : 0, dir === "up" ? -px : dir === "down" ? px : 0);
    await sleep(300);
    const after = await agent<{ h: number; scrollY: number; pageHeight: number }>(t.id!, "viewport"); // does not reset refs
    return { scrolled: `${dir} ${px}px`, scrollY: after.scrollY, pageHeight: after.pageHeight, viewportHeight: after.h };
  },
  async wait_for({ tabId, text, textGone, selector, ms, timeoutMs }) {
    const t = await resolveTab(tabId);
    if (ms && !text && !textGone && !selector) {
      await sleep(Math.min(Number(ms), 30_000));
      return { waited: ms };
    }
    const deadline = Date.now() + Math.min(Number(timeoutMs) || 10_000, 40_000);
    while (Date.now() < deadline) {
      const d = dialogs.get(t.id!);
      if (d) throw new Error(dialogMsg(d));
      try {
        const r = await agent<{ met: boolean }>(t.id!, "wait", { text, textGone, selector });
        if (r.met) return { met: true };
      } catch {
        /* page navigating: keep polling */
      }
      await sleep(250);
    }
    throw new Error(`Timed out waiting for ${JSON.stringify({ text, textGone, selector })}`);
  },

  // ---- Phase 4: DevTools ----
  async devtools_watch({ tabId, on }) {
    const t = await resolveTab(tabId);
    if (on === false) return { watching: false, stopped: await stopWatch(t.id!) };
    const started = await startWatch(t.id!);
    return { watching: true, started, url: t.url };
  },
  async console_logs({ tabId, level, limit, clear }) {
    const t = await resolveTab(tabId);
    let started = false;
    if (!isWatching(t.id!)) {
      started = await startWatch(t.id!);
      await sleep(400); // Log.enable replays earlier browser-level entries
    }
    return { started, url: t.url, ...consoleEntries(t.id!, { level, limit, clear }) };
  },
  async network_requests({ tabId, filter, failedOnly, limit, clear }) {
    const t = await resolveTab(tabId);
    let started = false;
    if (!isWatching(t.id!)) started = await startWatch(t.id!);
    return { started, url: t.url, ...networkEntries(t.id!, { filter, failedOnly, limit, clear }) };
  },
  async network_response({ tabId, requestId, maxChars }) {
    const t = await resolveTab(tabId);
    return responseBody(t.id!, String(requestId), Number(maxChars) || 20_000);
  },
  async cookies_get({ tabId, url, includeValues }) {
    const t = await resolveTab(tabId);
    const target = url || t.url;
    if (!target) throw new Error("No URL to read cookies for.");
    const list = await chrome.cookies.getAll({ url: target });
    return {
      url: target,
      cookies: list.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        expires: c.session ? "session" : c.expirationDate ? new Date(c.expirationDate * 1000).toISOString() : undefined,
        valueLength: c.value.length,
        value: includeValues ? c.value : undefined,
      })),
    };
  },
  async storage_get({ tabId, kind, key, reveal }) {
    const t = await resolveTab(tabId);
    return agent(t.id!, "storage", { kind, key, reveal });
  },
  async emulate({ tabId, ...o }) {
    const t = await resolveTab(tabId);
    return emulate(t.id!, o);
  },
  async performance_metrics({ tabId }) {
    const t = await resolveTab(tabId);
    const timing = await agent(t.id!, "timing");
    const runtime = await cdpMetrics(t.id!);
    return { timing, runtime };
  },
  async eval_js({ tabId, code }) {
    const t = await resolveTab(tabId);
    return { url: t.url, ...(await evaluate(t.id!, String(code))) };
  },
  async handle_dialog({ tabId, accept, promptText }) {
    const t = await resolveTab(tabId);
    const r = await handleDialog(t.id!, accept !== false, promptText);
    return afterAction(t.id!, r);
  },
  async upload_file({ tabId, target, paths }) {
    const t = await activeTab(tabId);
    const loc = await locate(t.id!, target ?? { selector: 'input[type="file"]' });
    const nonce = Math.random().toString(36).slice(2);
    const m = await agent<{ desc: string; multiple: boolean }>(t.id!, "markUpload", { target: loc.target, nonce }, loc.frameId);
    if ((paths as string[]).length > 1 && !m.multiple) throw new Error(`${m.desc} accepts only one file.`);
    try {
      await setUploadFiles(t.id!, nonce, paths);
    } finally {
      await agent(t.id!, "unmark", {}, loc.frameId).catch(() => {});
    }
    const after = await agent<{ files: string[] }>(t.id!, "unmark", {}, loc.frameId).catch(() => ({ files: [] as string[] }));
    return afterAction(t.id!, { uploadedTo: m.desc, files: after.files });
  },

  async wait_for_user({ tabId, reason, timeoutMs }) {
    const limit = Math.min(Number(timeoutMs) || 50_000, 900_000);
    if (!takeover) {
      const t = await activeTab(tabId);
      await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
      await startTakeover(t.id!, "agent", reason ? String(reason) : undefined);
    } else if (reason && reason !== takeover.reason) {
      await startTakeover(takeover.tabId, takeover.by, String(reason));
    }
    const started = Date.now();
    const tab = takeover!.tabId;
    const handedBack = await waitForGiveBack(limit);
    const t = await chrome.tabs.get(tab).catch(() => null);
    return {
      handedBack,
      stillWaiting: !handedBack,
      waitedMs: Date.now() - started,
      url: t?.url ?? "",
      title: t?.title ?? "",
    };
  },
  async reload_extension() {
    setTimeout(() => chrome.runtime.reload(), 200);
    return true;
  },
  async focus() {
    const w = await chrome.windows.getLastFocused();
    if (w.id !== undefined) await chrome.windows.update(w.id, { focused: true, state: w.state === "minimized" ? "normal" : undefined });
    return true;
  },
};

const ACTIONS = new Set<string>([
  "click", "hover", "type", "press_key", "select_option", "check", "scroll", "upload_file", "handle_dialog",
  "navigate", "go_back", "go_forward", "reload", "tab_new", "tab_select", "tab_close",
]);
/** Commands that shouldn't light up the "working" frame (bookkeeping, or nothing on a page). */
const QUIET = new Set<string>(["tabs_list", "current_url", "focus", "reload_extension", "tab_close", "devtools_watch"]);
let actionChain: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = actionChain.then(fn, fn);
  actionChain = run.catch(() => {});
  return run;
}

async function runCommand(msg: CommandMsg) {
  const reply = (ok: boolean, result?: unknown, error?: string) => send({ type: "result", id: msg.id, ok, result, error });
  const { paused } = await getStored();
  if (paused) return reply(false, undefined, "Nav is paused in this profile (click the extension icon to resume).");
  const h = handlers[msg.name];
  if (!h) return reply(false, undefined, `Unknown command: ${msg.name}`);
  const { __client, __cursor, __frame, ...args } = (msg.args ?? {}) as Record<string, unknown>;
  if (typeof __client === "string" && __client) ui.client = __client.slice(0, 24);
  ui.cursor = __cursor !== false;
  ui.frame = __frame !== false;
  if (takeover && !TAKEOVER_OK.has(msg.name)) {
    return reply(
      false,
      undefined,
      `The user has taken control of this profile's tab${takeover.reason ? ` (you asked: ${takeover.reason})` : ""}. ` +
        `Don't act until they hand back: call wait_for_user to wait for them to click Done.`,
    );
  }
  try {
    // Actions run one at a time per profile, so two AI apps or sessions never interleave clicks and keys.
    const target = typeof args.tabId === "number" ? (args.tabId as number) : await getWorkTab();
    const run = async () => {
      await expectInput(target, 30_000);
      try {
        return await h(args);
      } finally {
        await expectInput(target, 600); // brief grace for the last events to arrive
      }
    };
    const result = ACTIONS.has(msg.name) ? await queued(run) : await h(args);
    if (!QUIET.has(msg.name)) {
      lastCommandAt = Date.now();
      void pingIndicator();
    }
    reply(true, result);
  } catch (e) {
    reply(false, undefined, (e as Error)?.message ?? String(e));
  }
}
