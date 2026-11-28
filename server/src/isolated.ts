// Isolated mode: a throwaway Chrome (your installed Chrome, fresh temporary profile) driven with
// playwright-core. No sign-ins, cookies or history from real profiles; everything is gone on stop.
// It answers the same commands as the extension, with the same result shapes, so every tool works
// with profile "isolated".

import {
  chromium,
  type Browser,
  type BrowserContext,
  type Dialog,
  type Frame,
  type Page,
  type Request,
  type Response,
  type CDPSession,
} from "playwright-core";
import { pageAgent } from "../../extension/src/pageAgent.js";
import type { CommandName, TabInfo } from "../../shared/protocol.js";

export const ISOLATED = "isolated";
const AGENT_SRC = pageAgent.toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
}

const DEVICES: Record<string, { width: number; height: number; dpr: number; mobile: boolean; ua?: string }> = {
  "iphone-15": { width: 393, height: 852, dpr: 3, mobile: true, ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" },
  "pixel-8": { width: 412, height: 915, dpr: 2.625, mobile: true, ua: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" },
  ipad: { width: 820, height: 1180, dpr: 2, mobile: true, ua: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" },
  laptop: { width: 1366, height: 768, dpr: 1, mobile: false },
  desktop: { width: 1920, height: 1080, dpr: 1, mobile: false },
};

export class IsolatedBrowser {
  private browser?: Browser;
  private ctx?: BrowserContext;
  private pages = new Map<number, Page>();
  private ids = new WeakMap<Page, number>();
  private nextTab = 1;
  private work?: number;
  private dialogs = new Map<number, Dialog>();
  private consoleLog = new Map<number, ConsoleEntry[]>();
  private net = new Map<number, Map<string, NetEntry>>();
  private reqIds = new WeakMap<Request, string>();
  private responses = new Map<string, Response>();
  /** Small text bodies saved as they arrive: Chrome drops bodies once the page navigates away. */
  private bodies = new Map<string, string>();
  private nextReq = 1;
  private frames = new Map<number, Frame[]>(); // tab -> frame index (0 = main)
  private watchSince = new Map<number, number>();
  /** One DevTools session per tab for emulation: overrides belong to the session that set them. */
  private emuSessions = new WeakMap<Page, CDPSession>();
  headless = false;
  startedAt?: Date;

  constructor(private chromePath: () => string) {}

  get running() {
    return !!this.browser?.isConnected();
  }

  async start(opts: { headless?: boolean; width?: number; height?: number } = {}) {
    if (this.running) return { alreadyRunning: true, headless: this.headless };
    this.headless = !!opts.headless;
    this.browser = await chromium.launch({
      executablePath: this.chromePath(),
      headless: this.headless,
      args: ["--no-first-run", "--no-default-browser-check", "--disable-features=Translate"],
    });
    this.browser.on("disconnected", () => this.reset());
    const viewport = opts.width && opts.height ? { width: opts.width, height: opts.height } : this.headless ? { width: 1366, height: 900 } : null;
    this.ctx = await this.browser.newContext({ viewport, acceptDownloads: false });
    this.ctx.on("page", (p) => this.track(p));
    const first = await this.ctx.newPage();
    this.work = this.ids.get(first);
    this.startedAt = new Date();
    return { started: true, headless: this.headless };
  }

  async stop() {
    const was = this.running;
    await this.browser?.close().catch(() => {});
    this.reset();
    return { stopped: was };
  }

  private reset() {
    this.browser = undefined;
    this.ctx = undefined;
    this.pages.clear();
    this.dialogs.clear();
    this.consoleLog.clear();
    this.net.clear();
    this.responses.clear();
    this.bodies.clear();
    this.frames.clear();
    this.watchSince.clear();
    this.work = undefined;
  }

  // ---- page tracking (console + network are always captured here) -------------------------

  private track(page: Page) {
    const id = this.nextTab++;
    this.pages.set(id, page);
    this.ids.set(page, id);
    this.consoleLog.set(id, []);
    this.net.set(id, new Map());
    this.watchSince.set(id, Date.now());
    const log = (e: ConsoleEntry) => {
      const l = this.consoleLog.get(id);
      if (!l) return;
      if (e.text.length > 2000) e.text = e.text.slice(0, 2000) + "…";
      l.push(e);
      if (l.length > 500) l.splice(0, l.length - 500);
    };
    page.on("dialog", (d) => this.dialogs.set(id, d));
    page.on("console", (m) => {
      const loc = m.location();
      const type = m.type();
      log({ t: Date.now(), level: type === "warning" ? "warn" : type, text: m.text(), source: "console", where: loc.url ? `${loc.url}:${loc.lineNumber + 1}` : undefined });
    });
    page.on("pageerror", (err) => log({ t: Date.now(), level: "error", text: err.stack ?? err.message, source: "exception" }));
    page.on("request", (r) => {
      const rid = `iso.${this.nextReq++}`;
      this.reqIds.set(r, rid);
      const m = this.net.get(id);
      if (!m) return;
      m.set(rid, { id: rid, t: Date.now(), method: r.method(), url: r.url(), type: r.resourceType() });
      if (m.size > 400) m.delete(m.keys().next().value!);
    });
    page.on("response", (res) => {
      const e = this.entryFor(id, res.request());
      if (!e) return;
      e.status = res.status();
      e.mime = res.headers()["content-type"];
      this.responses.set(e.id, res);
      if (this.responses.size > 400) this.responses.delete(this.responses.keys().next().value!);
      const type = res.request().resourceType();
      if ((type === "fetch" || type === "xhr" || type === "document") && /text|json|xml|javascript|html/.test(e.mime ?? "")) {
        res
          .body()
          .then((b) => {
            if (b.length > 256 * 1024) return;
            this.bodies.set(e.id, b.toString("utf8"));
            if (this.bodies.size > 200) this.bodies.delete(this.bodies.keys().next().value!);
          })
          .catch(() => {});
      }
      if (res.status() >= 400) log({ t: Date.now(), level: "error", text: `Failed to load resource: the server responded with a status of ${res.status()}`, source: "network", where: res.url() });
    });
    page.on("requestfinished", (r) => {
      const e = this.entryFor(id, r);
      if (!e) return;
      e.ms = Date.now() - e.t;
      r.sizes().then((s) => (e.bytes = s.responseBodySize + s.responseHeadersSize)).catch(() => {});
    });
    page.on("requestfailed", (r) => {
      const e = this.entryFor(id, r);
      if (!e) return;
      e.failed = r.failure()?.errorText ?? "failed";
      e.ms = Date.now() - e.t;
    });
    page.on("close", () => {
      this.pages.delete(id);
      this.dialogs.delete(id);
      this.consoleLog.delete(id);
      this.net.delete(id);
      this.frames.delete(id);
      if (this.work === id) this.work = [...this.pages.keys()].pop();
    });
  }

  private entryFor(tab: number, r: Request) {
    const rid = this.reqIds.get(r);
    return rid ? this.net.get(tab)?.get(rid) : undefined;
  }

  // ---- helpers ---------------------------------------------------------------------------

  private need() {
    if (!this.running || !this.ctx) throw new Error("The isolated browser is not running. Call isolated_start (or profile_open \"isolated\").");
    return this.ctx;
  }

  private tab(tabId?: number): { id: number; page: Page } {
    this.need();
    const id = typeof tabId === "number" ? tabId : this.work;
    const page = id !== undefined ? this.pages.get(id) : undefined;
    if (!page || id === undefined) {
      if (typeof tabId === "number") throw new Error(`No isolated tab ${tabId}. Use tabs_list.`);
      throw new Error("No open tab in the isolated browser. Use tab_new.");
    }
    this.work = id;
    return { id, page };
  }

  private async info(id: number, page: Page): Promise<TabInfo> {
    return { tabId: id, windowId: 0, active: id === this.work, title: await page.title().catch(() => ""), url: page.url() };
  }

  private dialogMsg(d: Dialog) {
    return `A JavaScript ${d.type()} dialog is open: ${JSON.stringify(d.message())}. Use handle_dialog to accept or dismiss it.`;
  }

  /** Await an action, but return early if it opens a dialog (the action can't finish until it closes). */
  private async untilDialog<T>(id: number, p: Promise<T>): Promise<T | undefined> {
    let done = false;
    const watch = new Promise<undefined>((resolve) => {
      const tick = () => {
        if (done) return;
        if (this.dialogs.has(id)) return resolve(undefined);
        setTimeout(tick, 50);
      };
      tick();
    });
    try {
      return await Promise.race([p, watch]);
    } finally {
      done = true;
      p.catch(() => {});
    }
  }

  private async agent<T = any>(id: number, frame: Frame, op: string, arg: unknown = {}): Promise<T> {
    const d = this.dialogs.get(id);
    if (d) throw new Error(this.dialogMsg(d));
    const expr = `(${AGENT_SRC})(${JSON.stringify(op)}, ${JSON.stringify(arg ?? {})})`;
    const v = (await this.untilDialog(
      id,
      Promise.race([frame.evaluate(expr), sleep(12_000).then(() => ({ error: "The page did not respond in 12s." }))]),
    )) as any;
    if (v === undefined) throw new Error(this.dialogMsg(this.dialogs.get(id)!));
    if (!v) throw new Error("The page did not answer.");
    if (v.error) throw new Error(v.error);
    const idx = this.frameIndexOf(id, frame);
    if (idx > 0) {
      for (const k of ["desc", "covered"]) if (typeof v[k] === "string") v[k] = v[k].replace(/\[ref=(e\d+)\]/g, `[ref=f${idx}:$1]`);
    }
    return v as T;
  }

  private frameIndexOf(id: number, frame: Frame) {
    const page = this.pages.get(id);
    if (!page || frame === page.mainFrame()) return 0;
    const list = this.frames.get(id) ?? [page.mainFrame()];
    let i = list.indexOf(frame);
    if (i < 0) {
      list.push(frame);
      this.frames.set(id, list);
      i = list.length - 1;
    }
    return i;
  }

  private async locate(id: number, page: Page, target: any): Promise<{ frame: Frame; target: any }> {
    if (!target) throw new Error("Give a ref (from snapshot), a CSS selector, or element text.");
    if (target.ref) {
      const m = /^f(\d+):(e\d+)$/.exec(target.ref);
      if (!m) return { frame: page.mainFrame(), target: { ref: target.ref } };
      const f = this.frames.get(id)?.[Number(m[1])];
      if (!f || f.isDetached()) throw new Error(`Frame for ${target.ref} is gone. Take a new snapshot.`);
      return { frame: f, target: { ref: m[2] } };
    }
    let firstErr: Error | null = null;
    for (const f of page.frames()) {
      try {
        await this.agent(id, f, "describe", { target });
        return { frame: f, target };
      } catch (e) {
        if (!firstErr) firstErr = e as Error;
        if (this.dialogs.has(id)) throw e;
      }
    }
    throw firstErr ?? new Error("Element not found.");
  }

  private async point(id: number, page: Page, loc: { frame: Frame; target: any }) {
    const p = await this.agent<{ x: number; y: number; left: number; top: number; w: number; h: number; desc: string; covered: string | null }>(
      id, loc.frame, "point", { target: loc.target },
    );
    let dx = 0;
    let dy = 0;
    if (loc.frame !== page.mainFrame()) {
      const box = await (await loc.frame.frameElement()).boundingBox();
      if (!box) throw new Error("The element's frame is not visible.");
      dx = box.x;
      dy = box.y;
    }
    return { ...p, x: Math.round(p.x + dx), y: Math.round(p.y + dy), left: p.left + dx, top: p.top + dy };
  }

  private ui = { client: "Claude", cursor: true };

  /** Same visible pointer as in real profiles (only useful when the window is visible). */
  private async pointer(id: number, page: Page, p: { x: number; y: number; left?: number; top?: number; w?: number; h?: number }, kind: string) {
    if (!this.ui.cursor || this.headless) return;
    const box = p.w ? { left: p.left, top: p.top, w: p.w, h: p.h } : undefined;
    await this.agent(id, page.mainFrame(), "cursor", { x: p.x, y: p.y, box, kind, label: this.ui.client }).catch(() => {});
    await sleep(kind === "click" ? 260 : 200);
  }

  private async after(id: number, page: Page, extra: Record<string, unknown>) {
    await sleep(350);
    const d = this.dialogs.get(id);
    return { ...extra, url: page.url(), title: await page.title().catch(() => ""), loading: false, dialog: d ? this.dialogMsg(d) : undefined };
  }

  private async goto(id: number, page: Page, fn: () => Promise<unknown>) {
    let loaded = true;
    try {
      await this.untilDialog(id, fn());
    } catch (e) {
      if (!/timeout/i.test((e as Error).message)) throw e;
      loaded = false;
    }
    return { ...(await this.info(id, page)), loaded };
  }

  private modifiers(mods?: string[]) {
    return (mods ?? []).map((m) => ({ alt: "Alt", control: "Control", ctrl: "Control", meta: "Meta", shift: "Shift" })[m.toLowerCase()] as "Alt" | "Control" | "Meta" | "Shift");
  }

  // ---- commands ----------------------------------------------------------------------------

  async call(name: CommandName | "isolated_status", args: Record<string, any> = {}): Promise<unknown> {
    const { __client, __cursor, ...a } = args;
    if (typeof __client === "string" && __client) this.ui.client = __client.slice(0, 24);
    this.ui.cursor = __cursor !== false;
    switch (name) {
      case "isolated_status":
        return { running: this.running, headless: this.headless, tabs: this.pages.size, startedAt: this.startedAt?.toISOString() };
      case "focus":
        return true;
      case "reload_extension":
        throw new Error("The isolated browser has no extension to reload.");
      case "tabs_list":
        this.need();
        return Promise.all([...this.pages.entries()].map(async ([id, p]) => ({ ...(await this.info(id, p)), working: id === this.work })));
      case "tab_new": {
        const ctx = this.need();
        const cur = this.work !== undefined ? this.pages.get(this.work) : undefined;
        let page: Page;
        if (a.url && a.reuseBlank !== false && cur && /^(about:blank|chrome:\/\/newtab\/?)$/.test(cur.url())) page = cur;
        else page = await ctx.newPage();
        const id = this.ids.get(page)!;
        this.work = id;
        await page.bringToFront().catch(() => {});
        if (!a.url) return this.info(id, page);
        return this.goto(id, page, () => page.goto(a.url, { waitUntil: "load", timeout: 30_000 }));
      }
      case "tab_select": {
        const { id, page } = this.tab(a.tabId);
        await page.bringToFront();
        return this.info(id, page);
      }
      case "tab_close": {
        const { page } = this.tab(a.tabId);
        await page.close();
        return true;
      }
      case "current_url": {
        const { id, page } = this.tab(a.tabId);
        return this.info(id, page);
      }
      case "navigate": {
        const { id, page } = this.tab(a.tabId);
        return this.goto(id, page, () => page.goto(a.url, { waitUntil: "load", timeout: 30_000 }));
      }
      case "go_back": {
        const { id, page } = this.tab(a.tabId);
        return this.goto(id, page, () => page.goBack({ waitUntil: "load", timeout: 30_000 }));
      }
      case "go_forward": {
        const { id, page } = this.tab(a.tabId);
        return this.goto(id, page, () => page.goForward({ waitUntil: "load", timeout: 30_000 }));
      }
      case "reload": {
        const { id, page } = this.tab(a.tabId);
        return this.goto(id, page, () => page.reload({ waitUntil: "load", timeout: 30_000 }));
      }
      case "get_text": {
        const { id, page } = this.tab(a.tabId);
        const d = this.dialogs.get(id);
        if (d) throw new Error(this.dialogMsg(d));
        const max = Number(a.maxChars) || 20_000;
        const raw = String(await page.evaluate("document.body ? document.body.innerText : ''"))
          .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        return { url: page.url(), title: await page.title(), text: raw.slice(0, max), truncated: raw.length > max };
      }
      case "screenshot": {
        const { page } = this.tab(a.tabId);
        const type = a.format === "jpeg" ? "jpeg" : "png";
        const buf = await page.screenshot({ type, quality: type === "jpeg" ? 80 : undefined });
        return { url: page.url(), dataUrl: `data:image/${type};base64,${buf.toString("base64")}` };
      }
      case "snapshot":
      case "find": {
        const { id, page } = this.tab(a.tabId);
        if (name === "snapshot") this.frames.set(id, [page.mainFrame()]);
        const op = name;
        const arg = name === "snapshot" ? { interactiveOnly: a.interactiveOnly, max: a.max } : { query: a.query, max: a.max };
        const top = await this.agent<any>(id, page.mainFrame(), op, arg);
        const lines: string[] = [...top.lines];
        let count = top.count;
        let total = top.total;
        let nFrames = 0;
        for (const f of page.frames()) {
          if (f === page.mainFrame()) continue;
          const v = await this.agent<any>(id, f, op, arg).catch(() => null);
          if (!v?.count) continue;
          const idx = this.frameIndexOf(id, f);
          nFrames++;
          let where = f.url();
          try {
            const u = new URL(where);
            where = u.host + u.pathname;
          } catch {
            /* keep raw */
          }
          lines.push(`## frame f${idx}: ${where === "about:srcdoc" ? "srcdoc" : where}`);
          for (const l of v.lines as string[]) lines.push(l.startsWith("##") ? `#${l}` : l.replace(/\[ref=(e\d+)\]/g, `[ref=f${idx}:$1]`));
          count += v.count;
          total += v.total;
        }
        return { ...top, lines, count, total, truncated: total > count, frames: nFrames };
      }
      case "click": {
        const { id, page } = this.tab(a.tabId);
        const loc = await this.locate(id, page, a.target);
        const p = await this.point(id, page, loc);
        await this.pointer(id, page, p, "click");
        const mods = this.modifiers(a.modifiers);
        for (const m of mods) await page.keyboard.down(m);
        await this.untilDialog(id, page.mouse.click(p.x, p.y, { button: a.button ?? "left", clickCount: a.double ? 2 : 1 }));
        for (const m of mods.reverse()) await page.keyboard.up(m).catch(() => {});
        return this.after(id, page, { clicked: p.desc, coveredBy: p.covered });
      }
      case "hover": {
        const { id, page } = this.tab(a.tabId);
        const loc = await this.locate(id, page, a.target);
        const p = await this.point(id, page, loc);
        await this.pointer(id, page, p, "hover");
        await page.mouse.move(p.x, p.y);
        return this.after(id, page, { hovered: p.desc });
      }
      case "type": {
        const { id, page } = this.tab(a.tabId);
        let desc = "focused element";
        if (a.target) {
          const loc = await this.locate(id, page, a.target);
          const p = await this.point(id, page, loc);
          await this.pointer(id, page, p, "type");
          await this.untilDialog(id, page.mouse.click(p.x, p.y));
          const f = await this.agent<{ desc: string }>(id, loc.frame, "focus", { target: loc.target, clear: a.clear });
          desc = f.desc;
          if (a.clear) await page.keyboard.press("Delete");
        } else if (a.clear) await page.keyboard.press("Control+A");
        const text = String(a.text);
        if (a.slowly) await this.untilDialog(id, page.keyboard.type(text, { delay: 30 }));
        else await this.untilDialog(id, page.keyboard.insertText(text));
        if (a.submit) await this.untilDialog(id, page.keyboard.press("Enter"));
        return this.after(id, page, { typedInto: desc, chars: text.length, submitted: !!a.submit });
      }
      case "press_key": {
        const { id, page } = this.tab(a.tabId);
        for (const k of String(a.keys).split(/\s+/).filter(Boolean)) {
          const key = k.replace(/\bctrl\b/i, "Control").replace(/\besc\b/i, "Escape").replace(/\bcmd\b/i, "Meta");
          await this.untilDialog(id, page.keyboard.press(key));
        }
        return this.after(id, page, { pressed: a.keys });
      }
      case "select_option": {
        const { id, page } = this.tab(a.tabId);
        const loc = await this.locate(id, page, a.target);
        const r = await this.agent<{ desc: string }>(id, loc.frame, "select", { target: loc.target, values: a.values });
        return this.after(id, page, { selected: r.desc });
      }
      case "check": {
        const { id, page } = this.tab(a.tabId);
        const loc = await this.locate(id, page, a.target);
        const s = await this.agent<{ checked: boolean; desc: string }>(id, loc.frame, "state", { target: loc.target });
        if (s.checked === !!a.checked) return { unchanged: s.desc };
        const p = await this.point(id, page, loc);
        await this.pointer(id, page, p, "click");
        await page.mouse.click(p.x, p.y);
        const after = await this.agent<{ checked: boolean; desc: string }>(id, loc.frame, "state", { target: loc.target });
        if (after.checked !== !!a.checked) throw new Error(`Clicked, but ${after.desc} did not change. It may need a click on its label instead.`);
        return this.after(id, page, { now: after.desc });
      }
      case "scroll": {
        const { id, page } = this.tab(a.tabId);
        if (a.target) {
          const loc = await this.locate(id, page, a.target);
          const p = await this.agent<{ desc: string }>(id, loc.frame, "point", { target: loc.target });
          return { scrolledTo: p.desc };
        }
        const v = await this.agent<{ w: number; h: number }>(id, page.mainFrame(), "viewport");
        const px = (Number(a.amount) || 5) * 100;
        const dir = String(a.direction ?? "down");
        await page.mouse.move(Math.round(v.w / 2), Math.round(v.h / 2));
        await page.mouse.wheel(dir === "left" ? -px : dir === "right" ? px : 0, dir === "up" ? -px : dir === "down" ? px : 0);
        await sleep(300);
        const after = await this.agent<{ h: number; scrollY: number; pageHeight: number }>(id, page.mainFrame(), "viewport");
        return { scrolled: `${dir} ${px}px`, scrollY: after.scrollY, pageHeight: after.pageHeight, viewportHeight: after.h };
      }
      case "wait_for": {
        const { id, page } = this.tab(a.tabId);
        if (a.ms && !a.text && !a.textGone && !a.selector) {
          await sleep(Math.min(Number(a.ms), 30_000));
          return { waited: a.ms };
        }
        const deadline = Date.now() + Math.min(Number(a.timeoutMs) || 10_000, 40_000);
        while (Date.now() < deadline) {
          const d = this.dialogs.get(id);
          if (d) throw new Error(this.dialogMsg(d));
          const r = await this.agent<{ met: boolean }>(id, page.mainFrame(), "wait", { text: a.text, textGone: a.textGone, selector: a.selector }).catch(() => ({ met: false }));
          if (r.met) return { met: true };
          await sleep(250);
        }
        throw new Error(`Timed out waiting for ${JSON.stringify({ text: a.text, textGone: a.textGone, selector: a.selector })}`);
      }

      // ---- DevTools (always capturing in isolated mode) ----
      case "devtools_watch": {
        const { page } = this.tab(a.tabId);
        return a.on === false ? { watching: false, stopped: false } : { watching: true, started: false, url: page.url() };
      }
      case "console_logs": {
        const { id, page } = this.tab(a.tabId);
        const order = ["debug", "verbose", "log", "info", "warn", "error"];
        const lvl = a.level === "warning" ? "warn" : a.level;
        const min = lvl ? order.indexOf(lvl) : -1;
        const all = this.consoleLog.get(id) ?? [];
        const entries = all.filter((e) => min < 0 || order.indexOf(e.level) >= min).slice(-(a.limit ?? 100));
        if (a.clear) this.consoleLog.set(id, []);
        return { started: false, url: page.url(), since: new Date(this.watchSince.get(id) ?? Date.now()).toISOString(), total: all.length, entries };
      }
      case "network_requests": {
        const { id, page } = this.tab(a.tabId);
        const f = a.filter?.toLowerCase();
        const m = this.net.get(id) ?? new Map();
        const entries = [...m.values()]
          .filter((e) => (!f || e.url.toLowerCase().includes(f) || (e.type ?? "").toLowerCase() === f) && (!a.failedOnly || e.failed || (e.status ?? 0) >= 400))
          .slice(-(a.limit ?? 60))
          .map((e) => ({ ...e, type: e.type ? e.type[0].toUpperCase() + e.type.slice(1) : e.type }));
        if (a.clear) m.clear();
        return { started: false, url: page.url(), since: new Date(this.watchSince.get(id) ?? Date.now()).toISOString(), entries };
      }
      case "network_response": {
        this.need();
        const max = Number(a.maxChars) || 20_000;
        const saved = this.bodies.get(String(a.requestId));
        if (saved !== undefined) return { body: saved.slice(0, max), truncated: saved.length > max, length: saved.length };
        const res = this.responses.get(String(a.requestId));
        if (!res) throw new Error(`No captured response ${a.requestId}.`);
        const buf = await res.body().catch((e: Error) => {
          throw new Error(`No body available for ${a.requestId} (the page has navigated since): ${e.message.split(/\r?\n/)[0]}`);
        });
        const mime = res.headers()["content-type"] ?? "";
        if (!/text|json|xml|javascript|html|css|svg/.test(mime)) return { binary: true, bytes: buf.length };
        const body = buf.toString("utf8");
        return { body: body.slice(0, max), truncated: body.length > max, length: body.length };
      }
      case "cookies_get": {
        const ctx = this.need();
        const { page } = this.tab(a.tabId);
        const url = a.url || page.url();
        const list = await ctx.cookies(url);
        return {
          url,
          cookies: list.map((c) => ({
            name: c.name, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
            expires: c.expires === -1 ? "session" : new Date(c.expires * 1000).toISOString(),
            valueLength: c.value.length, value: a.includeValues ? c.value : undefined,
          })),
        };
      }
      case "storage_get": {
        const { id, page } = this.tab(a.tabId);
        return this.agent(id, page.mainFrame(), "storage", { kind: a.kind, key: a.key, reveal: a.reveal });
      }
      case "emulate": {
        const { page } = this.tab(a.tabId);
        if (a.reset) {
          const old = this.emuSessions.get(page);
          this.emuSessions.delete(page);
          await old?.detach().catch(() => {}); // detaching drops every override it set
          await page.emulateMedia({ colorScheme: null }).catch(() => {});
          await page.context().setOffline(false);
          return { reset: true };
        }
        let cdp = this.emuSessions.get(page);
        if (!cdp) {
          cdp = await page.context().newCDPSession(page);
          this.emuSessions.set(page, cdp);
        }
        const d = a.device ? DEVICES[String(a.device).toLowerCase()] : undefined;
        if (a.device && !d) throw new Error(`Unknown device "${a.device}". Known: ${Object.keys(DEVICES).join(", ")}`);
        const applied: Record<string, unknown> = {};
        const width = a.width ?? d?.width;
        const height = a.height ?? d?.height;
        if (width && height) {
          const mobile = a.mobile ?? d?.mobile ?? false;
          const dpr = a.deviceScaleFactor ?? d?.dpr ?? 1;
          await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile });
          await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 0 });
          Object.assign(applied, { width, height, deviceScaleFactor: dpr, mobile });
          // wait (up to 2s) for the page to actually re-layout so the next read isn't stale
          for (let i = 0; i < 20; i++) {
            const w = await page.evaluate("innerWidth").catch(() => width);
            if (w === width) break;
            await sleep(100);
          }
          // let the page's own resize handlers run (they fire with the next rendering frame)
          await page.evaluate("new Promise(r => requestAnimationFrame(() => setTimeout(r, 50)))").catch(() => {});
        }
        const ua = a.userAgent ?? d?.ua;
        if (ua) {
          await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua });
          applied.userAgent = ua;
        }
        if (a.colorScheme) {
          await page.emulateMedia({ colorScheme: a.colorScheme });
          applied.colorScheme = a.colorScheme;
        }
        if (a.offline !== undefined) {
          await page.context().setOffline(!!a.offline);
          applied.offline = !!a.offline;
        }
        return { applied, note: "Reload the page if layout or user agent doesn't update. Use emulate {reset:true} to undo." };
      }
      case "performance_metrics": {
        const { id, page } = this.tab(a.tabId);
        const timing = await this.agent(id, page.mainFrame(), "timing");
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Performance.enable");
        const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: Array<{ name: string; value: number }> };
        await cdp.detach().catch(() => {});
        const want = ["Documents", "Frames", "Nodes", "JSEventListeners", "LayoutCount", "RecalcStyleCount", "ScriptDuration", "TaskDuration", "JSHeapUsedSize", "JSHeapTotalSize"];
        const runtime: Record<string, number | string> = {};
        for (const m of metrics) {
          if (!want.includes(m.name)) continue;
          runtime[m.name] = /Duration/.test(m.name) ? Math.round(m.value * 1000) : /Heap/.test(m.name) ? Math.round(m.value / 1024) : m.value;
        }
        runtime.units = "ScriptDuration/TaskDuration in ms since page load; JSHeap in KB";
        return { timing, runtime };
      }
      case "eval_js": {
        const { page } = this.tab(a.tabId);
        const v = await page.evaluate(String(a.code));
        const text = v === undefined ? "undefined" : typeof v === "string" ? v : JSON.stringify(v, null, 2);
        return { url: page.url(), result: text.length > 20_000 ? text.slice(0, 20_000) + "…" : text, type: typeof v };
      }
      case "handle_dialog": {
        const { id, page } = this.tab(a.tabId);
        const d = this.dialogs.get(id);
        if (!d) throw new Error("No JavaScript dialog is open in this tab.");
        const handled = { type: d.type(), message: d.message() };
        this.dialogs.delete(id);
        if (a.accept === false) await d.dismiss();
        else await d.accept(a.promptText);
        return this.after(id, page, { handled, accepted: a.accept !== false });
      }
      case "upload_file": {
        const { id, page } = this.tab(a.tabId);
        const loc = await this.locate(id, page, a.target ?? { selector: 'input[type="file"]' });
        const nonce = Math.random().toString(36).slice(2);
        const m = await this.agent<{ desc: string; multiple: boolean }>(id, loc.frame, "markUpload", { target: loc.target, nonce });
        if ((a.paths as string[]).length > 1 && !m.multiple) throw new Error(`${m.desc} accepts only one file.`);
        await loc.frame.setInputFiles(`[data-chromancer-upload="${nonce}"]`, a.paths);
        const after = await this.agent<{ files: string[] }>(id, loc.frame, "unmark", {});
        return this.after(id, page, { uploadedTo: m.desc, files: after.files });
      }
    }
    throw new Error(`Unknown command: ${name}`);
  }
}

