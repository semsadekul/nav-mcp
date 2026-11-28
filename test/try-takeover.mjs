// Hands-on try of take over / give back. Opens a test page, works on it, then watches what YOU do:
//   1) click or type on the page (or press "Take over")  -> it should switch to amber "You're in control"
//   2) click "Done – give back to Claude"                -> Claude continues
//   3) then Claude asks you to take over (CAPTCHA-style) -> click Done again
// Usage: node test/try-takeover.mjs "My Profile"
import fs from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error('Usage: node test/try-takeover.mjs <profile>');
  process.exit(2);
}
const page = fs.readFileSync("test/fixtures/form.html");
const site = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(page)).listen(47900, "127.0.0.1");
const c = new Client({ name: "claude-code", version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
const call = async (name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { err: !!r.isError, text: r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n") };
};
const log = (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;

async function waitDone(label) {
  for (let i = 0; i < 12; i++) {
    const r = await call("wait_for_user", {});
    if (/handed control back/.test(r.text)) return log(`✓ ${label}: ${r.text.split("\n")[0]}`);
    log(`… still waiting for Done (${(i + 1) * 50}s)`);
  }
  log(`✗ ${label}: nobody clicked Done`);
  ok = false;
}

let tabId;
try {
  await call("profile_open", { profile });
  log((await call("extension_reload", { profile })).text);
  tabId = JSON.parse((await call("tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false })).text).tabId;
  await call("type", { element: "Email", text: "alex@example.com" });
  await call("click", { element: "Free" });
  log("Claude is working on the test page (purple frame).");
  log(">>> STEP 1: click anywhere on the page, or press \"Take over\" on the pill. <<<");

  // Claude keeps "working" (reads the page every 2 s) until you take over
  let took = false;
  for (let i = 0; i < 150 && !took; i++) {
    const r = await call("snapshot", { interactiveOnly: true, max: 3 });
    if (r.err && /taken control/.test(r.text)) took = true;
    else await sleep(2000);
  }
  if (!took) {
    log("✗ STEP 1: no take-over detected in 5 minutes");
    ok = false;
  } else {
    log("✓ STEP 1: you took over. Claude is locked out (its reads are refused).");
    log('>>> STEP 2: click "Done – give back to Claude". <<<');
    await waitDone("STEP 2");
    const r = await call("click", { element: "Pro" });
    log(r.err ? `✗ Claude couldn't act after Done: ${r.text}` : "✓ Claude is acting again (clicked \"Pro\").");
    if (r.err) ok = false;

    log('>>> STEP 3: Claude now asks you (like a CAPTCHA). Click "Done – give back to Claude" when you see the amber banner. <<<');
    const first = await call("wait_for_user", { reason: "Please solve the CAPTCHA, then click Done.", timeoutSeconds: 50 });
    if (/handed control back/.test(first.text)) log(`✓ STEP 3: ${first.text.split("\n")[0]}`);
    else await waitDone("STEP 3");
  }
} finally {
  if (tabId) await call("tab_close", { tabId }).catch(() => {});
  await c.close();
  site.close();
}
log(ok ? "TRY-TAKEOVER: ALL STEPS WORKED" : "TRY-TAKEOVER: SOMETHING FAILED (see ✗ above)");
process.exit(ok ? 0 : 1);
