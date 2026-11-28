// Injected into pages with chrome.scripting.executeScript (extension's ISOLATED world).
// MUST be fully self-contained: Chrome serializes this one function, so no outside helpers.
// Element refs live in the isolated world (globalThis.__chromancer), so the page's own scripts
// cannot see or tamper with them, and the DOM is not modified.

export type Target = { ref?: string; selector?: string; element?: string };

export function pageAgent(op: string, arg: any): any {
  try {
    const G = globalThis as any;
    const st: { refs: Map<string, Element>; back: WeakMap<Element, string>; n: number } =
      G.__chromancer ?? (G.__chromancer = { refs: new Map(), back: new WeakMap(), n: 0 });

    const INTERACTIVE_ROLES = new Set([
      "button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
      "option", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "gridcell", "file-input",
    ]);
    const LANDMARKS: Record<string, string> = {
      NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary",
      FORM: "form", DIALOG: "dialog",
    };
    const clip = (s: string, n = 80) => {
      const t = s.replace(/\s+/g, " ").trim();
      return t.length > n ? t.slice(0, n - 1) + "…" : t;
    };

    function visible(el: Element): boolean {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.02;
    }

    function inViewport(el: Element): boolean {
      const r = el.getBoundingClientRect();
      return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    }

    function roleOf(el: Element): string {
      const explicit = el.getAttribute("role")?.split(/\s+/)[0];
      if (explicit) return explicit;
      const tag = el.tagName;
      if (tag === "A") return (el as HTMLAnchorElement).href ? "link" : "generic";
      if (tag === "BUTTON" || tag === "SUMMARY") return "button";
      if (tag === "SELECT") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
      if (tag === "TEXTAREA") return "textbox";
      if (tag === "IMG") return "img";
      if (/^H[1-6]$/.test(tag)) return "heading";
      if (tag === "INPUT") {
        const t = ((el as HTMLInputElement).type || "text").toLowerCase();
        return (
          ({
            button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox",
            radio: "radio", range: "slider", number: "spinbutton", search: "searchbox", file: "file-input",
          } as Record<string, string>)[t] ?? (t === "hidden" ? "hidden" : "textbox")
        );
      }
      if ((el as HTMLElement).isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
      return LANDMARKS[tag] ?? "generic";
    }

    function labelText(el: Element): string {
      const id = el.getAttribute("id");
      if (id) {
        const l = document.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (l) return (l as HTMLElement).innerText;
      }
      const wrap = el.closest("label");
      return wrap ? (wrap as HTMLElement).innerText : "";
    }

    function nameOf(el: Element): string {
      const aria = el.getAttribute("aria-label");
      if (aria) return clip(aria);
      const lb = el.getAttribute("aria-labelledby");
      if (lb) {
        const t = lb.split(/\s+/).map((i) => document.getElementById(i)?.innerText ?? "").join(" ");
        if (t.trim()) return clip(t);
      }
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        const inp = el as HTMLInputElement;
        if (["submit", "button", "reset"].includes(inp.type)) return clip(inp.value || inp.type);
        return clip(labelText(el) || inp.placeholder || el.getAttribute("title") || inp.name || "");
      }
      if (tag === "IMG") return clip((el as HTMLImageElement).alt || el.getAttribute("title") || "");
      const txt = (el as HTMLElement).innerText ?? el.textContent ?? "";
      if (txt.trim()) return clip(txt);
      const img = el.querySelector("img[alt],svg[aria-label],[title]");
      return clip(img?.getAttribute("alt") || img?.getAttribute("aria-label") || el.getAttribute("title") || "");
    }

    function interactive(el: Element, role: string): boolean {
      if (INTERACTIVE_ROLES.has(role)) return true;
      if (el.hasAttribute("onclick")) return true;
      const ti = el.getAttribute("tabindex");
      if (ti === null || Number(ti) < 0) return false;
      // focusable wrappers (div/span tabindex=0) only count when they have a readable name
      return (el.tagName !== "DIV" && el.tagName !== "SPAN") || !!nameOf(el);
    }

    function refFor(el: Element): string {
      let r = st.back.get(el);
      if (!r || st.refs.get(r) !== el) {
        r = `e${++st.n}`;
        st.refs.set(r, el);
        st.back.set(el, r);
      }
      return r;
    }

    function describe(el: Element): string {
      const role = roleOf(el);
      const parts: string[] = [role === "heading" ? `heading[${el.tagName[1]}]` : role];
      const name = nameOf(el);
      if (name) parts.push(JSON.stringify(name));
      parts.push(`[ref=${refFor(el)}]`);
      const h = el as HTMLInputElement;
      if (role === "checkbox" || role === "radio" || role === "switch") {
        const c = h.checked ?? el.getAttribute("aria-checked") === "true";
        parts.push(c ? "[checked]" : "[unchecked]");
      }
      if (h.disabled || el.getAttribute("aria-disabled") === "true") parts.push("[disabled]");
      const exp = el.getAttribute("aria-expanded");
      if (exp) parts.push(exp === "true" ? "[expanded]" : "[collapsed]");
      if (el.tagName === "SELECT") {
        const s = el as HTMLSelectElement;
        const opts = [...s.options].slice(0, 12).map((o) => o.text.trim());
        parts.push(`= ${JSON.stringify(s.selectedOptions[0]?.text.trim() ?? "")} options: ${JSON.stringify(opts)}${s.options.length > 12 ? "…" : ""}`);
      } else if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "slider") {
        const v = h.value ?? (el as HTMLElement).innerText ?? "";
        if (h.type === "password") parts.push(v ? `= "••••"` : `= ""`);
        else if (v) parts.push(`= ${JSON.stringify(clip(v, 60))}`);
      }
      if (role === "link") {
        const href = (el as HTMLAnchorElement).getAttribute("href") ?? "";
        if (href && !href.startsWith("javascript:")) parts.push(`-> ${clip(href, 70)}`);
      }
      if (!inViewport(el)) parts.push("(offscreen)");
      return parts.join(" ");
    }

    function* walk(root: Document | ShadowRoot | Element): Generator<Element> {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let n = tw.nextNode() as Element | null;
      while (n) {
        yield n;
        if ((n as HTMLElement).shadowRoot) yield* walk((n as HTMLElement).shadowRoot!);
        n = tw.nextNode() as Element | null;
      }
    }

    function landmarkOf(el: Element): Element | null {
      let p: Element | null = el.parentElement;
      while (p) {
        const r = p.getAttribute("role");
        if (LANDMARKS[p.tagName] || (r && ["navigation", "main", "dialog", "form", "search", "banner", "contentinfo", "alertdialog"].includes(r))) return p;
        p = p.parentElement ?? ((p.getRootNode() as ShadowRoot).host ?? null);
      }
      return null;
    }

    function collect(filter: (el: Element, role: string) => boolean, max: number) {
      const inView: Element[] = [];
      const offView: Element[] = [];
      for (const el of walk(document)) {
        const role = roleOf(el);
        // file inputs are often visually hidden behind a styled button; still list them
        const fileInput = el instanceof HTMLInputElement && el.type === "file";
        if (role === "hidden" || !filter(el, role) || (!visible(el) && !fileInput)) continue;
        (inViewport(el) ? inView : offView).push(el);
      }
      const total = inView.length + offView.length;
      const keep = new Set([...inView, ...offView].slice(0, max));
      // keep document order for output
      const ordered = [...inView, ...offView].filter((e) => keep.has(e));
      ordered.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      const lines: string[] = [];
      let lastLm: Element | null | undefined;
      for (const el of ordered) {
        const lm = landmarkOf(el);
        if (lm !== lastLm) {
          lastLm = lm;
          if (lm) {
            const n = nameOf(lm);
            lines.push(`## ${roleOf(lm)}${n && n.length < 40 ? ` "${n}"` : ""}`);
          } else lines.push("## page");
        }
        lines.push(`- ${describe(el)}`);
      }
      return { lines, count: ordered.length, total, truncated: total > ordered.length };
    }

    function resolve(t: Target): Element {
      if (t?.ref) {
        const el = st.refs.get(t.ref);
        if (!el || !el.isConnected) throw new Error(`Element ${t.ref} is gone (the page changed). Take a new snapshot.`);
        return el;
      }
      if (t?.selector) {
        const el = document.querySelector(t.selector);
        if (!el) throw new Error(`No element matches selector ${t.selector}`);
        return el;
      }
      if (t?.element) {
        const q = t.element.toLowerCase().trim();
        let best: Element | null = null;
        let bestScore = 0;
        for (const el of walk(document)) {
          const role = roleOf(el);
          if (!interactive(el, role) || !visible(el)) continue;
          const name = nameOf(el).toLowerCase();
          const score = name === q ? 3 : name.startsWith(q) ? 2 : name.includes(q) ? 1 : 0;
          if (score > bestScore) {
            best = el;
            bestScore = score;
            if (score === 3) break;
          }
        }
        if (!best) throw new Error(`No visible interactive element matches "${t.element}". Take a snapshot to see what's there.`);
        return best;
      }
      throw new Error("Give a ref (from snapshot), a CSS selector, or element text.");
    }

    switch (op) {
      case "snapshot": {
        st.refs.clear();
        st.n = 0;
        const only = !!arg?.interactiveOnly;
        const r = collect(
          (el, role) => interactive(el, role) || (!only && (role === "heading" || role === "img" && !!nameOf(el) || role === "alert" || role === "status")),
          arg?.max ?? 300,
        );
        return { url: location.href, title: document.title, ...r, scrollY: Math.round(scrollY), pageHeight: document.documentElement.scrollHeight, viewportHeight: innerHeight };
      }
      case "find": {
        const q = String(arg?.query ?? "").toLowerCase();
        const r = collect((el, role) => {
          if (!(interactive(el, role) || role === "heading")) {
            // plain text match: only the innermost element that contains the text
            const own = [...el.childNodes].some((c) => c.nodeType === 3 && (c.textContent ?? "").toLowerCase().includes(q));
            return own;
          }
          return nameOf(el).toLowerCase().includes(q);
        }, arg?.max ?? 30);
        return { url: location.href, ...r };
      }
      case "point": {
        const el = resolve(arg.target);
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const top = document.elementFromPoint(x, y);
        const covered = top && !(top === el || el.contains(top) || top.contains(el)) ? describe(top) : null;
        return { x, y, left: r.left, top: r.top, w: r.width, h: r.height, desc: describe(el), covered };
      }
      case "focus": {
        const el = resolve(arg.target) as HTMLElement;
        el.focus();
        if (arg.clear) {
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
          else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
        } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
          // put the caret at the end so new text is appended, not dropped mid-word
          // (some input types, e.g. email/number, don't allow setting the selection)
          try {
            const len = el.value.length;
            el.setSelectionRange(len, len);
          } catch {
            /* not supported for this input type */
          }
        }
        return { desc: describe(el), focused: document.activeElement === el || el.contains(document.activeElement) };
      }
      case "select": {
        const el = resolve(arg.target);
        if (!(el instanceof HTMLSelectElement)) throw new Error(`${describe(el)} is not a <select>. Click it and choose the option instead.`);
        const want: string[] = (arg.values as string[]).map((v) => v.toLowerCase().trim());
        let matched = 0;
        for (const o of el.options) {
          const hit = want.includes(o.value.toLowerCase()) || want.includes(o.text.toLowerCase().trim());
          if (el.multiple) o.selected = hit;
          else if (hit && !matched) o.selected = true;
          if (hit) matched++;
        }
        if (!matched) throw new Error(`No option matches ${JSON.stringify(arg.values)}. Options: ${JSON.stringify([...el.options].map((o) => o.text.trim()))}`);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { desc: describe(el) };
      }
      case "state": {
        const el = resolve(arg.target) as HTMLInputElement;
        const checked = el.checked ?? el.getAttribute("aria-checked") === "true";
        return { checked: !!checked, desc: describe(el) };
      }
      case "wait": {
        const body = document.body?.innerText ?? "";
        if (arg.text && !body.includes(arg.text)) return { met: false };
        if (arg.textGone && body.includes(arg.textGone)) return { met: false };
        if (arg.selector) {
          const el = document.querySelector(arg.selector);
          if (!el || !visible(el)) return { met: false };
        }
        return { met: true };
      }
      case "describe":
        return { desc: describe(resolve(arg.target)) };
      case "cursor":
      case "indicator":
      case "takeover":
      case "expect":
      case "uiHide":
      case "uiShow": {
        // Chromancer's on-page layer: pointer, element outline, click ring, the "working" frame and the
        // pill (Take over / Done / Stop). One closed shadow root that ignores the mouse except the pill's
        // buttons, so the page can't see, style or click it. Fades out on its own when activity stops.
        type Layer = {
          host: HTMLElement;
          root: ShadowRoot;
          pos?: { x: number; y: number };
          anim?: Animation;
          setMode?: (mode: "working" | "you", reason?: string) => void;
        };
        let L = G.__chromancerUi as Layer | undefined;
        if (op === "expect") {
          // Chromancer is about to send input: don't mistake it for the user taking over.
          G.__chromancerExpectUntil = performance.now() + Number(arg.ms ?? 1000);
          return { ok: true };
        }
        if (op === "uiHide" || op === "uiShow") {
          if (L?.host.isConnected) L.host.style.visibility = op === "uiHide" ? "hidden" : "visible";
          return { ok: true };
        }
        const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const CH = (globalThis as any).chrome; // extension API; absent in isolated mode
        const canTalk = !!CH?.runtime?.sendMessage;
        if (!L || !L.host.isConnected) {
          const host = document.createElement("chromancer-layer");
          host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
          const root = host.attachShadow({ mode: "closed" });
          root.innerHTML = `<style>
            :host{all:initial}
            .frame{position:fixed;inset:0;pointer-events:none;opacity:0;transition:opacity .45s ease,box-shadow .45s ease;
              box-shadow:inset 0 0 0 2px rgba(139,92,246,.55),inset 0 0 18px 2px rgba(139,92,246,.45),inset 0 0 48px 6px rgba(124,58,237,.18)}
            .frame.you{box-shadow:inset 0 0 0 3px rgba(245,158,11,.8),inset 0 0 20px 3px rgba(245,158,11,.45),inset 0 0 52px 8px rgba(217,119,6,.18)}
            .frame.on{opacity:1}
            .frame.on.pulse{animation:glow 2.6s ease-in-out infinite}
            @keyframes glow{0%,100%{opacity:.75}50%{opacity:1}}
            .pill{position:fixed;left:50%;bottom:18px;transform:translate(-50%,12px);opacity:0;transition:opacity .3s,transform .3s;
              display:flex;align-items:center;gap:10px;padding:7px 8px 7px 14px;border-radius:999px;pointer-events:none;max-width:min(640px,92vw);
              font:500 13px/1.25 system-ui,"Segoe UI",sans-serif;color:#f5f3ff;background:rgba(24,16,48,.94);
              box-shadow:0 8px 24px rgba(0,0,0,.35),0 0 0 1px rgba(167,139,250,.35);backdrop-filter:blur(6px)}
            .pill.you{background:rgba(40,26,6,.95);box-shadow:0 8px 24px rgba(0,0,0,.35),0 0 0 1px rgba(245,158,11,.55);border-radius:18px}
            .pill.on{opacity:1;transform:translate(-50%,0);pointer-events:auto}
            .txt{display:flex;flex-direction:column;gap:2px;min-width:0}
            .why{font-size:12px;color:#fde68a;display:none}
            .pill.you .why:not(:empty){display:block}
            .dot{flex:none;width:8px;height:8px;border-radius:50%;background:#a78bfa;box-shadow:0 0 0 0 rgba(167,139,250,.6);animation:beat 1.6s ease-out infinite}
            .pill.you .dot{background:#f59e0b;animation:none}
            @keyframes beat{0%{box-shadow:0 0 0 0 rgba(167,139,250,.6)}100%{box-shadow:0 0 0 9px rgba(167,139,250,0)}}
            button{all:unset;flex:none;cursor:pointer;font:600 12px/1 system-ui,"Segoe UI",sans-serif;color:#fff;padding:7px 11px;border-radius:999px}
            button:focus-visible{outline:2px solid #c4b5fd;outline-offset:2px}
            .take{background:rgba(255,255,255,.12)}
            .take:hover{background:rgba(255,255,255,.2)}
            .stop{background:#7c3aed}
            .stop:hover{background:#6d28d9}
            .done{display:none;background:#f59e0b;color:#1c1203}
            .done:hover{background:#fbbf24}
            .pill.you .done{display:inline-block}
            .pill.you .take,.pill.you .stop{display:none}
            .cur{position:fixed;left:0;top:0;opacity:0;transition:opacity .25s;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))}
            .tag{position:absolute;left:18px;top:20px;font:600 11px/1 system-ui,"Segoe UI",sans-serif;color:#fff;background:#7c3aed;padding:4px 7px;border-radius:999px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)}
            .box{position:fixed;border:2px solid #a78bfa;border-radius:6px;background:rgba(167,139,250,.10);box-shadow:0 0 0 4px rgba(124,58,237,.16);opacity:0;transition:opacity .25s}
            .ring{position:fixed;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:50%;border:2px solid #a78bfa;pointer-events:none}
            @media (prefers-reduced-motion: reduce){.frame.on.pulse,.dot{animation:none}}
          </style>
          <div class="frame"></div>
          <div class="box"></div>
          <div class="cur"><svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 1.5 L2 21 L7.2 16.4 L10.6 24.2 L14 22.7 L10.7 15 L18 15 Z" fill="#fff" stroke="#5b21b6" stroke-width="1.6" stroke-linejoin="round"/></svg><span class="tag"></span></div>
          <div class="pill" role="status" aria-live="polite"><span class="dot"></span><span class="txt"><span class="msg"></span><span class="why"></span></span><button class="take" type="button">Take over</button><button class="done" type="button"></button><button class="stop" type="button">Stop</button></div>`;
          (document.body ?? document.documentElement).appendChild(host);
          const q = (s: string) => root.querySelector(s) as HTMLElement;
          const layerObj: Layer = { host, root };
          layerObj.setMode = (mode, reason) => {
            G.__chromancerMode = mode;
            const lbl = String(G.__chromancerLabel ?? "Claude");
            q(".frame").classList.toggle("you", mode === "you");
            q(".pill").classList.toggle("you", mode === "you");
            q(".msg").textContent = mode === "you" ? "You're in control" : `🔮 ${lbl} is working`;
            q(".why").textContent = mode === "you" && reason ? `${lbl} asks: ${reason}` : "";
            q(".done").textContent = `Done – give back to ${lbl}`;
            q(".frame").classList.add("on");
            q(".pill").classList.add("on");
            if (mode === "you") {
              q(".cur").style.opacity = "0";
              q(".box").style.opacity = "0";
              clearTimeout(G.__chromancerIdleT); // stays until you click Done
            }
          };
          L = layerObj;
          G.__chromancerUi = L;
          if (!canTalk) {
            q(".take").remove();
            q(".stop").remove();
            q(".done").remove();
          } else {
            const send = (type: string) => CH.runtime.sendMessage({ type }).catch(() => (q(".msg").textContent = "Couldn't reach Chromancer. Use the 🔮 icon."));
            q(".take").addEventListener("click", () => {
              layerObj.setMode!("you");
              void send("takeOver");
            });
            q(".done").addEventListener("click", () => {
              layerObj.setMode!("working");
              q(".msg").textContent = `🔮 Back to ${String(G.__chromancerLabel ?? "Claude")}`;
              void send("giveBack");
            });
            q(".stop").addEventListener("click", () => {
              q(".msg").textContent = "Stopping…";
              CH.runtime
                .sendMessage({ type: "stopFromPage" })
                .then(() => {
                  q(".msg").textContent = "Chromancer paused here. Resume from the 🔮 icon.";
                  q(".take").style.display = "none";
                  q(".stop").style.display = "none";
                  q(".frame").classList.remove("on");
                  setTimeout(() => q(".pill").classList.remove("on"), 4000);
                })
                .catch(() => (q(".msg").textContent = "Couldn't reach Chromancer. Use the 🔮 icon to pause."));
            });
            // Clicking or typing on the page yourself while Chromancer is working = taking over.
            const onUser = (e: Event) => {
              if (!e.isTrusted || G.__chromancerMode === "you") return;
              if (!q(".frame").classList.contains("on")) return; // only while it's actively working here
              if (performance.now() < (G.__chromancerExpectUntil ?? 0)) return; // that was Chromancer's own input
              if (e.composedPath().includes(host)) return; // our own pill buttons
              if (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey || e.altKey || ["Shift", "Control", "Alt", "Meta"].includes(e.key))) return;
              layerObj.setMode!("you");
              void send("takeOver");
            };
            addEventListener("pointerdown", onUser, true);
            addEventListener("keydown", onUser, true);
          }
        }
        const layer = L;
        const $ = (s: string) => layer.root.querySelector(s) as HTMLElement;
        const label = String(arg.label ?? G.__chromancerLabel ?? "Claude");
        G.__chromancerLabel = label;
        layer.host.style.visibility = "visible";

        if (op === "takeover") {
          if (arg.mode === "you") layer.setMode!("you", arg.reason ? String(arg.reason) : undefined);
          else {
            layer.setMode!("working");
            clearTimeout(G.__chromancerIdleT);
            G.__chromancerIdleT = setTimeout(() => {
              $(".frame").classList.remove("on");
              $(".pill").classList.remove("on");
            }, Number(arg.idleMs ?? 300_000)); // stays while the AI session is active (5 min quiet)
          }
          return { mode: G.__chromancerMode };
        }
        if (G.__chromancerMode === "you") return { ms: 0, mode: "you" }; // the user has the wheel: draw nothing

        // working frame + pill, kept alive by every command; fades ~25 s after the last one
        if (arg.frame !== false) {
          layer.setMode!("working");
          $(".frame").classList.toggle("pulse", !reduce);
          clearTimeout(G.__chromancerIdleT);
          G.__chromancerIdleT = setTimeout(() => {
            $(".frame").classList.remove("on");
            $(".pill").classList.remove("on");
            $(".cur").style.opacity = "0";
          }, Number(arg.idleMs ?? 300_000)); // stays while the AI session is active (5 min quiet)
        }
        if (op === "indicator") return { shown: true };

        // ---- pointer: travel time grows with distance (Fitts), gentle curve, small settle at the end
        const cur = $(".cur");
        $(".tag").textContent = `🔮 ${label}${arg.kind === "type" ? " · typing" : arg.kind === "scroll" ? " · scrolling" : ""}`;
        const to = { x: Math.round(arg.x), y: Math.round(arg.y) };
        let from = layer.pos;
        if (layer.anim && layer.anim.playState === "running") {
          const m = new DOMMatrixReadOnly(getComputedStyle(cur).transform);
          from = { x: m.m41, y: m.m42 };
          layer.anim.cancel();
        }
        const at = (p: { x: number; y: number }, rot = 0) => `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) rotate(${rot.toFixed(2)}deg)`;
        let ms = 0;
        if (!from || reduce) {
          // first appearance: fade in right at the target instead of flying in from off-screen
          cur.style.transform = at(to);
          cur.style.opacity = "1";
          ms = from || reduce ? 0 : 160;
        } else {
          const dx = to.x - from.x;
          const dy = to.y - from.y;
          const dist = Math.hypot(dx, dy);
          ms = dist < 1 ? 0 : Math.round(Math.min(420, Math.max(110, 100 + 70 * Math.log2(1 + dist / 30))));
          if (ms) {
            const bend = Math.min(0.15 * dist, 32) * (dx >= 0 ? 1 : -1); // sideways bow of the path
            const nx = -dy / dist;
            const ny = dx / dist;
            const ctrl = { x: (from.x + to.x) / 2 + nx * bend, y: (from.y + to.y) / 2 + ny * bend };
            const over = Math.min(0.03 * dist, 4); // tiny overshoot along the direction of travel
            const lean = Math.max(-8, Math.min(8, (dx / dist) * 8));
            const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
            const frames: Keyframe[] = [];
            const N = 20;
            for (let i = 0; i <= N; i++) {
              const t = i / N;
              const e = ease(t);
              const bx = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * ctrl.x + e * e * to.x;
              const by = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * ctrl.y + e * e * to.y;
              const o = t > 0.7 ? over * Math.sin((Math.PI * (t - 0.7)) / 0.3) : 0;
              frames.push({ transform: at({ x: bx + (dx / dist) * o, y: by + (dy / dist) * o }, lean * Math.sin(Math.PI * t)) });
            }
            cur.style.opacity = "1";
            cur.style.transform = at(to);
            layer.anim = cur.animate(frames, { duration: ms, easing: "linear" });
          } else {
            cur.style.transform = at(to);
            cur.style.opacity = "1";
          }
        }
        layer.pos = to;

        // outline the target as the pointer arrives
        const box = $(".box");
        if (arg.box && arg.box.w > 0) {
          Object.assign(box.style, {
            left: `${arg.box.left - 3}px`, top: `${arg.box.top - 3}px`, width: `${arg.box.w + 2}px`, height: `${arg.box.h + 2}px`,
          });
          setTimeout(() => (box.style.opacity = "1"), Math.round(ms * 0.6));
          clearTimeout(G.__chromancerBoxT);
          G.__chromancerBoxT = setTimeout(() => (box.style.opacity = "0"), ms + 1100);
        }
        // click ring once it lands
        if (arg.kind === "click" && !reduce) {
          setTimeout(() => {
            const ring = document.createElement("div");
            ring.className = "ring";
            ring.style.left = `${to.x}px`;
            ring.style.top = `${to.y}px`;
            layer.root.appendChild(ring);
            ring
              .animate(
                [{ transform: "scale(.4)", opacity: 0.9 }, { transform: "scale(1.6)", opacity: 0 }],
                { duration: 520, easing: "cubic-bezier(.2,.7,.3,1)" },
              )
              .finished.finally(() => ring.remove());
          }, ms);
        }
        clearTimeout(G.__chromancerFadeT);
        G.__chromancerFadeT = setTimeout(() => (cur.style.opacity = "0.4"), ms + 6000);
        return { ms };
      }
      case "iframeOffset": {
        // Called in a PARENT frame: where is the child frame (by URL) on this frame's viewport?
        const frames: HTMLIFrameElement[] = [];
        for (const el of walk(document)) if (el.tagName === "IFRAME" || el.tagName === "FRAME") frames.push(el as HTMLIFrameElement);
        const norm = (u: string) => {
          try {
            const x = new URL(u, location.href);
            x.hash = "";
            return x.href;
          } catch {
            return u;
          }
        };
        const want = norm(arg.url ?? "");
        let f = frames.find((x) => x.src && norm(x.src) === want);
        if (!f) {
          const vis = frames.filter((x) => visible(x));
          if (vis.length === 1) f = vis[0];
          else if (typeof arg.index === "number" && frames.length === arg.siblings) f = frames[arg.index];
        }
        if (!f) return { found: false };
        const r = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        return {
          found: true,
          x: r.left + f.clientLeft + parseFloat(cs.paddingLeft || "0"),
          y: r.top + f.clientTop + parseFloat(cs.paddingTop || "0"),
        };
      }
      case "markUpload": {
        let el: Element | null = resolve(arg.target);
        const isFile = (e: Element | null): e is HTMLInputElement => e instanceof HTMLInputElement && e.type === "file";
        if (!isFile(el)) {
          const lbl = el.closest("label") as HTMLLabelElement | null;
          const candidates = [
            el.querySelector('input[type="file"]'),
            lbl?.control ?? null,
            el.closest("form")?.querySelector('input[type="file"]') ?? null,
            document.querySelectorAll('input[type="file"]').length === 1 ? document.querySelector('input[type="file"]') : null,
          ];
          el = candidates.find(isFile) ?? null;
        }
        if (!isFile(el)) throw new Error("No file input found for that target. Try selector 'input[type=file]'.");
        el.setAttribute("data-chromancer-upload", String(arg.nonce));
        return { desc: describe(el), multiple: el.multiple, accept: el.accept };
      }
      case "unmark": {
        document.querySelectorAll("[data-chromancer-upload]").forEach((e) => e.removeAttribute("data-chromancer-upload"));
        const el = document.querySelector('input[type="file"]') as HTMLInputElement | null;
        return { files: el?.files ? [...el.files].map((f) => `${f.name} (${f.size} bytes)`) : [] };
      }
      case "storage": {
        const store = arg.kind === "session" ? sessionStorage : localStorage;
        const SECRET = /token|auth|secret|session|passw|jwt|cookie|credential|api[-_]?key|bearer/i;
        if (arg.key) {
          const v = store.getItem(arg.key);
          if (v === null) return { key: arg.key, missing: true };
          if (!arg.reveal && SECRET.test(arg.key)) return { key: arg.key, masked: true, length: v.length };
          return { key: arg.key, value: v.length > 4000 ? v.slice(0, 4000) + "…" : v, length: v.length };
        }
        const keys: Array<{ key: string; length: number; secretLooking: boolean }> = [];
        for (let i = 0; i < store.length && keys.length < 300; i++) {
          const k = store.key(i)!;
          keys.push({ key: k, length: (store.getItem(k) ?? "").length, secretLooking: SECRET.test(k) });
        }
        return { origin: location.origin, count: store.length, keys };
      }
      case "timing": {
        const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
        const fcp = performance.getEntriesByName("first-contentful-paint")[0];
        const ms = (n?: number) => (n === undefined ? null : Math.round(n));
        return {
          url: location.href,
          ttfbMs: ms(nav?.responseStart),
          domContentLoadedMs: ms(nav?.domContentLoadedEventEnd),
          loadMs: ms(nav?.loadEventEnd),
          firstContentfulPaintMs: ms(fcp?.startTime),
          documentTransferBytes: nav?.transferSize ?? null,
          resources: res.length,
          resourceTransferBytes: res.reduce((a, r) => a + (r.transferSize || 0), 0),
          domElements: document.getElementsByTagName("*").length,
        };
      }
      case "viewport":
        return { w: innerWidth, h: innerHeight, scrollY: Math.round(scrollY), pageHeight: document.documentElement.scrollHeight };
    }
    return { error: `unknown op ${op}` };
  } catch (e) {
    return { error: (e as Error)?.message ?? String(e) };
  }
}
