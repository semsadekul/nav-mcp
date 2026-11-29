# Nav — Build Plan

> **Nav** (short for *navigate*): your own local MCP server that lets Claude drive your real, signed-in Chrome profiles.
> No third-party extension, no outside server. Every line of code is yours.

**Tagline:** *Your browser, your rules.*

Status: Phases 0–4 and 6 built and live-tested 2026-11-29, plus the shared service for multiple sessions. Was: Phases 0–2 built 2026-11-29 (server + extension, 15 tools, mock-extension tests passing). Live test passed in a real profile.

---

## 1. Goals

1. Replace Browser MCP with our own code: same tools and more.
2. Control **any Chrome profile** by name ("use my Work profile"), in the real signed-in browser.
3. DevTools-level power: console, network, JS, storage, emulation, screenshots.
4. Optional **Playwright mode**: an isolated browser for jobs that shouldn't touch real accounts.
5. **Nothing leaves the PC** except what Claude reads as part of the conversation.
6. Safe by default: local only, token auth, site blocklist, kill switch, action log.

## 2. Architecture

```
┌────────┐  stdio (MCP)  ┌──────────────────────────┐  WebSocket 127.0.0.1 + token  ┌──────────────────────────┐
│ Claude │ ⇄──────────── │  Nav server (Node) │ ⇄──────────────────────────── │ Nav extension     │
└────────┘               │  - MCP tools              │                               │ (one per Chrome profile)  │
                         │  - profile manager        │                               │ - chrome.tabs / scripting │
                         │  - router (profile → conn)│                               │ - chrome.debugger (CDP)   │
                         │  - policy + audit log     │                               └──────────────────────────┘
                         │  - Playwright driver ─────┼──► isolated Chromium (optional)
                         └──────────────────────────┘
```

**Why an extension, not plain CDP?** Chrome 136+ refuses `--remote-debugging-port` on your
normal user-data folder, and copying profiles breaks sign-ins on Windows (cookies are tied to
the original profile). An extension running *inside* each profile avoids both problems.
Browser MCP uses the same approach.

### Components

| Part | Tech | Job |
|---|---|---|
| `server/` | Node 20+, TypeScript, `@modelcontextprotocol/sdk`, `ws`, `zod` | MCP tools, WebSocket bridge, profile launch, routing, policy, logs |
| `extension/` | Chrome Manifest V3, TypeScript, bundled with esbuild | Runs commands in its profile: tabs, DOM snapshot, input via CDP, devtools data |
| `shared/` | TypeScript types | One message protocol for server and extension |
| Playwright driver | `playwright` | Separate browser for isolated mode |

## 3. Multi-profile control

1. **Discover profiles:** read `%LOCALAPPDATA%\Google\Chrome\User Data\Local State` →
   `profile.info_cache` gives folder (`Default`, `Profile 1`…) → display name + email.
2. **Open a profile:** `chrome.exe --profile-directory="Profile 2" "http://127.0.0.1:<port>/pair?profile=Profile%202&nonce=…"`
   (works even while Chrome is already running: it opens a window in that profile).
3. **Pairing:** the extension in that profile sees the `/pair` URL, connects to the server and
   registers itself as `Profile 2`. The server remembers it, so later reconnects are automatic.
4. **Routing:** every tool takes an optional `profile` (name or folder). With none given, use
   the last active profile.
5. Several profiles can be connected at once.

One-time setup per profile: `chrome://extensions` → Developer mode → **Load unpacked** →
`extension/dist`. (Later option: a `nav install` helper that walks through it.)

## 4. Tool list

### Profiles and session
- `profiles_list`: all Chrome profiles, plus which are connected
- `profile_open` `{profile}`: launch or focus a profile and pair it
- `profile_use` `{profile}`: set the default profile for later calls
- `status`: server health, connections, policy mode

### Tabs and navigation
- `tabs_list`, `tab_new {url?}`, `tab_select {tabId}`, `tab_close {tabId}`
- `navigate {url}`, `go_back`, `go_forward`, `reload`
- `wait_for {text | selector | ref | ms}`

### Reading the page
- `snapshot {interactiveOnly?}`: accessibility tree with `ref_N` handles (CDP `Accessibility.getFullAXTree` + DOM backend IDs)
- `find {text}`: matching elements with refs
- `get_text {max?}`: main readable text
- `screenshot {fullPage? | ref?}`
- `get_html {ref?}`: outer HTML (size-capped)

### Actions (real trusted events through CDP `Input.*`)
- `click {ref | selector | x,y, button?, double?}`
- `type {ref?, text, submit?}`, `press_key {keys}`, `clear {ref}`
- `select_option {ref, value}`, `check {ref, on}`, `hover {ref}`
- `scroll {direction, amount | ref}`, `drag {from, to}`
- `upload_file {ref, path}` (path must be inside an allowed folder)
- `handle_dialog {accept, text?}`

### DevTools
- `console_logs {level?, limit?}`
- `network_requests {filter?, limit?}`, `network_response {requestId}`
- `eval_js {code}` (off by default; turned on in config)
- `cookies_get {domain}`, `storage_get {local|session}`
- `emulate {device | width,height | colorScheme | offline}`
- `performance_metrics`

### Playwright (isolated) mode
- `isolated_start {headless?}`, `isolated_stop`. While it runs, the same tools above are
  answered by Playwright instead of a real profile (`profile: "isolated"`).

### Batching
- `batch {steps[]}`: run several tools in one call and stop at the first error (cuts round trips)

## 5. Security and privacy (non-negotiable)

- WebSocket binds to **127.0.0.1 only**. Random **token** made on first run, saved to
  `%APPDATA%\nav\config.json`. The extension pairs with it once.
- Extension accepts commands only from that server (origin + token check).
- **Policy file** per profile: `blockedSites` (default: banking, password managers,
  `chrome://`, Chrome Web Store), optional `allowedSites`, `allowEval: false`.
- **Kill switch:** extension popup toggle (pause/resume), and the badge shows when Claude is in control.
- **Audit log:** JSONL of every action (time, profile, tool, URL, arguments with typed text masked)
  at `%APPDATA%\nav\logs\`.
- No telemetry, no remote calls, no auto-update from the internet. Dependencies pinned.
- Treat page text as untrusted (prompt injection). Tool results label page content as data.

## 6. Folder layout

```
nav-mcp/
├─ PLAN.md
├─ brand\              logo.svg, icon sizes (16/32/48/128)
├─ shared\             protocol.ts (message types)
├─ server\
│  ├─ src\index.ts         MCP entry (stdio)
│  ├─ src\bridge.ts        WebSocket server + pairing
│  ├─ src\profiles.ts      read Local State, launch chrome.exe
│  ├─ src\router.ts        profile → connection
│  ├─ src\policy.ts        blocklist, eval gate
│  ├─ src\audit.ts         JSONL log
│  ├─ src\tools\*.ts       one file per tool group
│  └─ src\isolated\playwright.ts
└─ extension\
   ├─ manifest.json
   ├─ src\background.ts    WS client, keepalive, command dispatch
   ├─ src\cdp.ts           chrome.debugger helpers
   ├─ src\snapshot.ts      AX tree → refs
   ├─ src\popup.html/.ts   status, pause toggle, pairing info
   └─ icons\
```

## 7. Build phases

### Phase 0: Setup (≈30 min)
- [x] `git init`, Node 20+ check, TypeScript workspace (`server`, `extension`, `shared`)
- [x] esbuild for the extension, tsc for the server
- [x] Register the server in Claude Code (project `.mcp.json`; user scope is optional, see README)

### Phase 1: Core bridge (MVP)
- [x] WebSocket bridge + token + pairing
- [x] MV3 service worker with keepalive (ping every 20 s keeps the worker alive)
- [x] Tools: `status`, `tabs_list`, `tab_new`, `tab_select`, `navigate`, `get_text`, `screenshot`
- [x] ✅ Done when Claude can open a URL in one profile and read it back (verified live in a real profile, 2026-11-29: pairing, auto-reconnect in 6s, text, screenshot)

### Phase 2: Profiles
- [x] `profiles_list`, `profile_open`, `profile_alias`, `profile_use`, auto-pair through `/pair` URL
- [x] ✅ Done when two profiles are connected and controlled by name in one session (verified live 2026-11-29: `test/live-two-profiles.mjs`, explicit `profile` per call and `profile_use`)

### Phase 3: Interaction
- [x] `snapshot` with refs, `find`, `click`, `type`, `press_key`, `select_option`, `check`, `hover`, `scroll`, `wait_for`, `batch`, `extension_reload`
- [x] ✅ Done when it can fill and submit a test form on a local page (verified live in a real profile 2026-11-29: `test/live-phase3.mjs`, trusted clicks + keys, all fields correct)

### Phase 4: DevTools
- [x] console, network (+ response bodies), cookies/storage (secrets masked), emulation, performance, `eval_js` behind a flag, dialogs, uploads (allowed folders only), iframes (refs like `f2:e5`). Verified live in a real profile 2026-11-29 (`test/live-phase4.mjs`).

### Phase 5: Safety and polish
- [x] blocklist, audit log, popup kill switch, badge (per-profile policy file still to do)
- [x] Logo applied to extension icons and README

### Phase 6: Isolated mode
- [x] Playwright driver behind the same tool interface: `isolated_start` / `isolated_stop`, or `profile: "isolated"` on any tool.
  Uses the installed Chrome with a fresh temporary profile (playwright-core, no browser download). Console and network are
  always captured there. Verified 2026-11-29: `test/live-phase3.mjs isolated` and `test/live-phase4.mjs isolated` pass.

## 8. Testing
- Local test page (`server/test/fixtures/form.html`) served on localhost for click and type tests
- Unit tests for profile parsing, policy, protocol (vitest)
- Manual checklist: 2 profiles, reconnect after Chrome restart, service worker sleep/wake, pause toggle

## 9. Known gotchas
- `chrome.debugger` shows a "Nav started debugging this browser" bar. That's expected
  and doubles as a visible "Claude is driving" warning. It attaches per tab only when needed.
- MV3 service workers sleep. Keepalive pings plus a reconnect loop handle it.
- Pages can't be scripted on `chrome://` or the Web Store (also blocked by policy).
- Opening a profile the first time needs the extension loaded in it (one-time manual step).

## 9b. Follow-ups found while building
- ✅ Fixed: shared Nav service (`server/src/daemon.ts`) owns port 47821; every Claude session or other MCP app connects to it on `/client` with a local key. It starts on demand, exits after 10 min idle, recovers if killed, and newer builds replace older ones. Verified live 2026-11-29 (`test/live-shared.mjs`: two sessions at once + kill/restart).
- "Forget pairing" clears the extension's token, but the server's copy stays in config until removed by hand.
- ✅ Fixed: if an extension loses its key (removed and re-added), `profile_open` now re-pairs automatically after 10s.
- ✅ Fixed: calls without a tabId go to the "working tab" Nav last used, not whichever window the user clicked last.
- ✅ Fixed: actions that open an alert/confirm hung until someone closed it (the take-over "own input" marker was injected into the frozen page), so `handle_dialog` came too late and a person clicking OK looked like a take-over. The marker now skips pages with an open dialog and never waits over 1 s. Phase 4 passes again in a real profile (2026-11-29).
- ✅ Fixed: `profile_open` no longer opens a new window when the profile is already running (it waits for the extension to reconnect first); `tab_new` reuses an empty New Tab and never opens a window; live tests close their own tabs (`test/cleanup.mjs` tidies leftovers).
- ✅ Fixed: snapshot/find/actions now cover iframes, including cross-origin ones (real clicks via frame offsets).

## 10. Open questions for tomorrow
1. Which profiles should be connected first? (names)
2. Any sites to always block or always allow?
3. Allow `eval_js` at all, or keep it off permanently?
4. ✅ Name: **Nav** (renamed from Chromancer, 2026-11-29).

## 11. Tomorrow's first steps
1. Confirm the name and logo direction
2. Phase 0 setup
3. Phase 1: first "open a page and read it" round trip
