// Live hand-over test (needs a person): Chromancer asks you to take over, checks it's locked out while
// you're in control, then waits for you to click "Done – give back" on the page.
// Usage: node test/live-takeover.mjs "My Profile"
import fs from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error('Usage: node test/live-takeover.mjs <profile name | folder like "Profile 3">');
  process.exit(2);
}
const page = fs.readFileSync("test/fixtures/form.html");
const site = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(page)).listen(47900, "127.0.0.1");

async function session(name) {
  const c = new Client({ name, version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
  return c;
}
let failed = 0;
async function step(c, tool, args, expect, wantError = false) {
  const r = await c.callTool({ name: tool, arguments: args ?? {} });
  const t = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  const bad = !!r.isError !== wantError || (expect && !expect.test(t));
  console.log(`▶ ${tool} ${JSON.stringify(args ?? {})}${bad ? "  ✗" : "  ✓"}\n  ${t.split("\n").slice(0, 3).join("\n  ")}`);
  if (bad) failed++;
  return t;
}

const A = await session("claude-code");
const B = await session("claude-code");
let tabId;
/** Keep calling wait_for_user (each call stays under the 60 s MCP limit) until the person clicks Done. */
async function waitForDone() {
  console.log('\n>>> In Chrome: the test tab has an amber "You\'re in control" banner. Click "Done – give back to Claude". <<<\n');
  for (let i = 0; i < 10; i++) {
    const r = await A.callTool({ name: "wait_for_user", arguments: { profile } });
    const t = r.content.map((x) => x.text).join("\n");
    if (/handed control back/.test(t)) {
      console.log(`▶ wait_for_user  ✓\n  ${t.split("\n")[0]}`);
      return true;
    }
    console.log(`  … still waiting (${(i + 1) * 50}s)`);
  }
  console.log("▶ wait_for_user  ✗ nobody clicked Done");
  failed++;
  return false;
}

try {
  // a hand-over left over from an earlier run? finish that one first
  const probe = await A.callTool({ name: "snapshot", arguments: { profile, interactiveOnly: true, max: 1 } });
  if (probe.isError && /taken control/.test(probe.content[0].text)) {
    console.log("A hand-over from an earlier run is still active.");
    await waitForDone();
  }
  await step(A, "profile_open", { profile }, /connected/);
  await step(A, "extension_reload", { profile }, /reconnected/);
  tabId = JSON.parse(await step(A, "tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false })).tabId;
  await step(A, "type", { element: "Email", text: "alex@example.com" }, /Typed/);

  // 1) the AI asks you to take over; a short wait times out with stillWaiting
  await step(A, "wait_for_user", { reason: "Test: please click Done when you see this banner.", timeoutSeconds: 4 }, /Still waiting/);

  // 2) locked out while you're in control (from another session too)
  await step(B, "click", { profile, element: "Pro" }, /taken control/, true);
  await step(B, "snapshot", { profile }, /taken control/, true);
  await step(B, "screenshot", { profile }, /taken control/, true);
  await step(B, "tabs_list", { profile }); // bookkeeping still works

  // 3) wait for the person to click Done
  await waitForDone();

  // 4) Chromancer can act again
  await step(A, "click", { element: "Pro" }, /Clicked/);
  await step(B, "snapshot", { profile }, /radio "Pro"[^\n]*\[checked\]/);
} finally {
  if (tabId) await A.callTool({ name: "tab_close", arguments: { tabId } }).catch(() => {});
  await A.close();
  await B.close();
  site.close();
}
console.log(failed ? `\nLIVE TAKEOVER: ${failed} CHECK(S) FAILED` : "\nLIVE TAKEOVER: ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
