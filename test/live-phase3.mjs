// Live Phase 3 test: fills the local test form in a real profile. Usage: node test/live-phase3.mjs "My Profile"
import fs from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node <script> <profile name | folder like \"Profile 3\" | isolated>");
  process.exit(2);
}
const html = fs.readFileSync("test/fixtures/form.html");
const site = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(html)).listen(47900, "127.0.0.1");

const client = new Client({ name: "chromancer-live-phase3", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"], stderr: "inherit" }));

let failed = false;
async function step(name, args = {}, expect) {
  const r = await client.callTool({ name, arguments: args });
  const txt = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const bad = r.isError || (expect && !expect.test(txt));
  console.log(`\n▶ ${name} ${JSON.stringify(args)}${bad ? "  ✗" : "  ✓"}\n${txt.slice(0, 1500)}`);
  if (bad) failed = true;
  return txt;
}

if (profile === "isolated") {
  await step("isolated_start", { headless: true }, /started|already running/);
} else {
  await step("profile_open", { profile });
  await step("extension_reload", { profile }, /reconnected/); // load the latest build
}
const testTab = JSON.parse(await step("tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false })).tabId;
const snap = await step("snapshot", {}, /textbox "Email"/);
const ref = (label) => {
  const r = new RegExp(String.raw`"${label}"[^\n]*\[ref=(e\d+)\]`).exec(snap)?.[1];
  if (!r) throw new Error(`no ref for ${label}`);
  return r;
};
await step("type", { ref: ref("Email"), text: "alex@example.com", slowly: true }, /Typed 16 chars/);
await step("type", { element: "Password", text: "hunter2!" }, /Typed 8 chars/);
await step("select_option", { element: "Country", values: ["Bangladesh"] }, /Bangladesh/);
await step("click", { element: "Pro" }, /Clicked/);
await step("type", { selector: "#notes", text: "Line one" }, /Typed/);
await step("check", { element: "I agree to the terms", checked: true }, /checked/);
await step("check", { element: "I agree to the terms", checked: true }, /already/);
await step("click", { element: "Fancy button" }, /Clicked/);
await step("hover", { element: "Hover menu" }, /Hovering/);
await step("find", { query: "secret" }, /Secret item/);
await step("type", { ref: ref("Email"), text: "new@example.com", clear: true }, /Typed 15/);
await step("scroll", { direction: "down", amount: 6 }, /Scroll position [1-9]/);
await step("batch", { steps: [
  { tool: "click", args: { ref: ref("Create account") } }, // ref from the first snapshot must survive scroll
  { tool: "wait_for", args: { text: "SUBMITTED" } },
] }, /All 2 steps done/);
const out = await step("get_text", { maxChars: 4000 }, /SUBMITTED/);
const m = /SUBMITTED (\{.*\})/.exec(out);
if (m) {
  const d = JSON.parse(m[1]);
  console.log("\nForm data received by the page:", d);
  const want = { email: "new@example.com", pw: "8 chars", country: "bd", plan: "pro", notes: "Line one", agree: "on", fancyClicks: "1", trustedSubmit: true };
  for (const [k, v] of Object.entries(want)) if (d[k] !== v) { console.log(`  ✗ ${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(d[k])}`); failed = true; }
} else failed = true;
await step("press_key", { keys: "Control+A" });
const shot = await client.callTool({ name: "screenshot", arguments: {} });
fs.writeFileSync("test/live-phase3.png", Buffer.from(shot.content.find((c) => c.type === "image").data, "base64"));

await client.callTool({ name: "tab_close", arguments: { tabId: testTab } }).catch(() => {}); // leave no test tabs behind
await client.close();
site.close();
console.log(failed ? "\nLIVE PHASE 3: SOME CHECKS FAILED" : "\nLIVE PHASE 3: ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
