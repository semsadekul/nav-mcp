// Live Phase 4 test: iframes, console, network, storage, cookies, dialogs, upload, emulation, perf.
// Usage: node test/live-phase4.mjs "My Profile"
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node <script> <profile name | folder like \"Profile 3\" | isolated>");
  process.exit(2);
}
const page = fs.readFileSync("test/fixtures/devtools.html");
const pay = fs.readFileSync("test/fixtures/pay.html");
const main = http
  .createServer((q, r) => {
    if (q.url === "/api/data") return r.writeHead(200, { "Content-Type": "application/json" }).end('{"hello":"world"}');
    if (q.url === "/") return r.writeHead(200, { "Content-Type": "text/html" }).end(page);
    r.writeHead(404).end("nope");
  })
  .listen(47900, "127.0.0.1");
const other = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(pay)).listen(47901, "127.0.0.1");

// a small file inside an allowed upload folder (Downloads); removed at the end
const uploadFile = path.join(os.homedir(), "Downloads", "chromancer-upload-test.txt");
fs.writeFileSync(uploadFile, "hello from chromancer\n");

const client = new Client({ name: "chromancer-live-phase4", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"], stderr: "inherit" }));

let failed = 0;
let testTab;
/** expectError=true: the call is supposed to fail (and match `expect`). */
async function step(name, args = {}, expect, { show = 900, expectError = false } = {}) {
  const r = await client.callTool({ name, arguments: args });
  const txt = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const bad = !!r.isError !== expectError || (expect && !expect.test(txt));
  console.log(`\n▶ ${name} ${JSON.stringify(args)}${bad ? "  ✗" : "  ✓"}\n${txt.slice(0, show)}`);
  if (bad) failed++;
  return txt;
}
const refIn = (snap, label) => new RegExp(String.raw`"${label}"[^\n]*\[ref=((?:f\d+:)?e\d+)\]`).exec(snap)?.[1];

try {
  if (profile === "isolated") {
    await step("isolated_start", { headless: true }, /started|already running/);
  } else {
    await step("profile_open", { profile });
    await step("extension_reload", { profile }, /reconnected/); // load the latest build
  }
  testTab = JSON.parse(await step("tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false }, undefined, { show: 2000 })).tabId;
  await step("wait_for", { ms: 800 });

  // iframes
  const snap = await step("snapshot", {}, /frame f\d+: 127\.0\.0\.1:47901\/pay\.html[\s\S]*Card name/, { show: 2000 });
  await step("type", { element: "Card name", text: "Alex" }, /Typed 4 chars/);
  await step("click", { ref: refIn(snap, "Pay now") }, /Clicked/);
  await step("find", { query: "PAID" }, /PAID \(trusted\) Alex/);
  await step("click", { element: "Inner button" }, /Clicked/);
  await step("find", { query: "inner clicked" }, /inner clicked/);

  // console + network (start capture, then reload to record from the start)
  await step("console_logs", {});
  await step("network_requests", {});
  await step("reload", {});
  await step("wait_for", { ms: 1200 });
  await step("console_logs", {}, /hello from console[\s\S]*careful: test warning[\s\S]*boom: test exception/);
  await step("console_logs", { level: "error" }, /boom/);
  const net = await step("network_requests", { filter: "/api/data" }, /GET 200 Fetch[\s\S]*\/api\/data/i);
  await step("network_requests", { failedOnly: true }, /404[\s\S]*\/missing/);
  const apiId = /^(\S+)\s+GET 200/m.exec(net)?.[1];
  await step("network_response", { requestId: apiId ?? "missing-id" }, /"hello":"world"/);

  // storage + cookies
  await step("storage_get", {}, /authToken[\s\S]*"secretLooking": true/);
  await step("storage_get", { key: "authToken" }, /"masked": true/);
  await step("storage_get", { key: "theme" }, /"value": "dark"/);
  await step("cookies_get", {}, /"name": "visited"[\s\S]*"valuesHidden": true/);

  // dialogs
  await step("click", { element: "Show alert" }, /alert dialog is open: "Hello from page"/);
  await step("snapshot", {}, /dialog is open/, { expectError: true });
  await step("handle_dialog", {}, /Accepted alert "Hello from page"/);
  await step("click", { element: "Ask" }, /confirm dialog is open/);
  await step("handle_dialog", { accept: false }, /Dismissed confirm/);
  await step("find", { query: "Answer:" }, /Answer: false/);

  // upload
  await step("upload_file", { paths: [uploadFile], element: "Attach" }, /Attached 1 file/);
  await step("find", { query: "Chosen:" }, /chromancer-upload-test\.txt 22b/);

  // emulation
  await step("emulate", { device: "iphone-15" }, /"width": 393/);
  await step("find", { query: "Width:" }, /Width: 393/);
  await step("emulate", { reset: true }, /reset/);
  await step("reload", {});
  const after = await step("find", { query: "Width:" });
  if (/Width: 393\b/.test(after)) {
    console.log("  ✗ width still emulated after reset");
    failed++;
  }

  // performance + eval gate
  await step("performance_metrics", {}, /ttfbMs[\s\S]*Nodes/);
  await step("eval_js", { code: "document.title" }, /turned off/, { expectError: true });
  await step("devtools_watch", { on: false }, /Stopped/);
} finally {
  fs.rmSync(uploadFile, { force: true });
  if (testTab) await client.callTool({ name: "tab_close", arguments: { tabId: testTab } }).catch(() => {}); // leave no test tabs behind
  await client.close();
  main.close();
  other.close();
}
console.log(failed ? `\nLIVE PHASE 4: ${failed} CHECK(S) FAILED` : "\nLIVE PHASE 4: ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
