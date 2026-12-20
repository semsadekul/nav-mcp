// Real (trusted) mouse and keyboard input through the Chrome DevTools Protocol (chrome.debugger).
// Chrome shows a "Nav started debugging this browser" bar while attached, and showing or hiding
// it shifts the whole page. So we stay attached while the AI is working and only let go after a few
// quiet minutes, when the user pauses, or shortly after the AI session disconnects. Tabs that are being watched
// (console/network capture) or emulated stay attached ("pinned") until that is turned off.

const IDLE_DETACH_MS = 5 * 60_000;
const attached = new Set<number>();
const pinned = new Set<number>();
const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
let userCanceled = false;

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
}
/** JavaScript dialogs (alert/confirm/prompt/beforeunload) currently open, per tab. */
export const dialogs = new Map<number, DialogInfo>();

type EventHandler = (tabId: number, method: string, params: any) => void;
const eventHandlers: EventHandler[] = [];
const detachHandlers: Array<(tabId: number) => void> = [];
export const onCdpEvent = (h: EventHandler) => eventHandlers.push(h);
export const onCdpDetach = (h: (tabId: number) => void) => detachHandlers.push(h);

chrome.debugger.onEvent.addListener((src, method, params: any) => {
  if (src.tabId === undefined) return;
  if (method === "Page.javascriptDialogOpening") {
    dialogs.set(src.tabId, { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url });
  } else if (method === "Page.javascriptDialogClosed") {
    dialogs.delete(src.tabId);
  lastPos.delete(src.tabId);
  }
  for (const h of eventHandlers) h(src.tabId, method, params);
});

chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId === undefined) return;
  attached.delete(src.tabId);
  pinned.delete(src.tabId);
  dialogs.delete(src.tabId);
  lastPos.delete(src.tabId);
  clearTimeout(idleTimers.get(src.tabId));
  idleTimers.delete(src.tabId);
  if (reason === "canceled_by_user") userCanceled = true;
  for (const h of detachHandlers) h(src.tabId);
});

/** Let go of every tab now (pause, or the AI session went away). Clears emulation too. */
export async function detachAll() {
  for (const tabId of [...attached]) {
    pinned.delete(tabId);
    clearTimeout(idleTimers.get(tabId));
    idleTimers.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    attached.delete(tabId);
  }
}

export function isAttached(tabId: number) {
  return attached.has(tabId);
}

export async function ensureAttached(tabId: number) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (!/already attached/i.test(msg)) {
      throw new Error(
        userCanceled
          ? `Input control was cancelled from Chrome's debugging bar. Run the action again to re-attach. (${msg})`
          : `Could not attach input control to this tab: ${msg}`,
      );
    }
  }
  userCanceled = false;
  attached.add(tabId);
  // Page events tell us when a JavaScript dialog opens (it would otherwise freeze the page silently).
  await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
}

function bumpIdle(tabId: number) {
  clearTimeout(idleTimers.get(tabId));
  if (pinned.has(tabId)) return;
  idleTimers.set(
    tabId,
    setTimeout(() => {
      idleTimers.delete(tabId);
      if (pinned.has(tabId)) return;
      if (attached.has(tabId)) chrome.debugger.detach({ tabId }).catch(() => {});
      attached.delete(tabId);
    }, IDLE_DETACH_MS),
  );
}

/** Keep the debugger attached to this tab (watching / emulating). */
export async function pin(tabId: number) {
  await ensureAttached(tabId);
  pinned.add(tabId);
  clearTimeout(idleTimers.get(tabId));
}

/** Allow idle detach again. `now` detaches immediately (clears all emulation overrides). */
export async function unpin(tabId: number, now = false) {
  pinned.delete(tabId);
  if (now && attached.has(tabId)) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    attached.delete(tabId);
  } else bumpIdle(tabId);
}

export async function cdp<T = any>(tabId: number, method: string, params: Record<string, unknown> = {}): Promise<T> {
  await ensureAttached(tabId);
  bumpIdle(tabId);
  const cmd = chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;
  if (!method.startsWith("Input.")) return cmd;
  // A click/keypress that opens alert()/confirm() doesn't "finish" until the dialog closes.
  // Return as soon as a dialog shows up so the caller can report it (handle_dialog closes it).
  let done = false;
  const dialogShown = new Promise<T>((resolve) => {
    const tick = () => {
      if (done) return;
      if (dialogs.has(tabId)) return resolve(undefined as T);
      setTimeout(tick, 50);
    };
    tick();
  });
  try {
    return await Promise.race([cmd, dialogShown]);
  } finally {
    done = true;
    cmd.catch(() => {}); // the pending command settles once the dialog is handled
  }
}

// ---- mouse ---------------------------------------------------------------------------

const BUTTON_MASK: Record<string, number> = { left: 1, right: 2, middle: 4 };
const lastPos = new Map<number, { x: number; y: number }>();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min: number, max: number) => Math.floor(min + Math.random() * (max - min + 1));

export async function mouseMove(tabId: number, x: number, y: number, modifiers = 0) {
  const prev = lastPos.get(tabId);
  if (prev) {
    const dx = x - prev.x;
    const dy = y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 4) {
      const steps = Math.min(16, Math.max(6, Math.round(dist / 35)));
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        const ix = Math.round(prev.x + dx * ease);
        const iy = Math.round(prev.y + dy * ease);
        await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: ix, y: iy, modifiers });
        await pause(randBetween(10, 16));
      }
    }
  }
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
  lastPos.set(tabId, { x, y });
}

export async function mouseClick(
  tabId: number,
  x: number,
  y: number,
  opts: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: number } = {},
) {
  const button = opts.button ?? "left";
  const modifiers = opts.modifiers ?? 0;
  await mouseMove(tabId, x, y, modifiers);
  await pause(randBetween(40, 75));
  for (let i = 1; i <= (opts.clickCount ?? 1); i++) {
    const base = { x, y, button, clickCount: i, modifiers };
    await cdp(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", buttons: BUTTON_MASK[button] });
    await pause(randBetween(55, 85));
    await cdp(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", buttons: 0 });
    if (i < (opts.clickCount ?? 1)) await pause(randBetween(50, 80));
  }
}

export async function wheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
}

// ---- keyboard ------------------------------------------------------------------------

const MOD_BITS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };

const SPECIAL: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, { key: `F${i + 1}`, code: `F${i + 1}`, vk: 112 + i }])),
};

/** Editing shortcuts need an explicit editor command; plain key events don't trigger them. */
const COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };

function keyDef(k: string) {
  const s = SPECIAL[k.toLowerCase()];
  if (s) return s;
  if (k.length === 1) {
    const upper = k.toUpperCase();
    const isLetter = /[a-z]/i.test(k);
    const isDigit = /[0-9]/.test(k);
    return {
      key: k,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${k}` : "",
      vk: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      text: k,
    };
  }
  throw new Error(`Unknown key "${k}". Use names like Enter, Tab, Escape, ArrowDown, or single characters.`);
}

/** Press a key combo like "Enter", "Control+A", "Shift+Tab". */
export async function pressKey(tabId: number, combo: string) {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const keyName = parts.pop();
  if (!keyName) throw new Error(`Empty key combo "${combo}"`);
  let modifiers = 0;
  for (const m of parts) {
    const bit = MOD_BITS[m.toLowerCase()];
    if (!bit) throw new Error(`Unknown modifier "${m}" in "${combo}"`);
    modifiers |= bit;
  }
  const d = keyDef(keyName);
  const withCtrl = (modifiers & 2) !== 0 || (modifiers & 4) !== 0;
  const text = withCtrl ? undefined : modifiers & 8 && d.text ? d.text.toUpperCase() : d.text;
  const command = withCtrl ? COMMANDS[keyName.toLowerCase()] : undefined;
  const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers };
  await cdp(tabId, "Input.dispatchKeyEvent", {
    ...base,
    type: text ? "keyDown" : "rawKeyDown",
    text,
    unmodifiedText: text,
    commands: command ? [command] : undefined,
  });
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

/** Insert text at the focused element as real input (fires beforeinput/input like typing or IME). */
export async function insertText(tabId: number, text: string) {
  await cdp(tabId, "Input.insertText", { text });
}

/** Type character by character with key events (for fields that react to each keystroke). */
export async function typeSlowly(tabId: number, text: string, delayMs = 30) {
  for (const ch of text) {
    if (ch === "\n") await pressKey(tabId, "Enter");
    else {
      const d = keyDef(ch);
      const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.vk };
      await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyDown", text: ch, unmodifiedText: ch });
      await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    }
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
}
