// Live check of the "who is driving" UI: tab group named after the AI app, and the on-page pointer.
// Usage: node test/live-visible.mjs "My Profile" [client name]   (saves test/live-visible.png)
// The client name is what this test tells Nav it is (default "claude-code", like Claude Code does).
import fs from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error('Usage: node test/live-visible.mjs <profile name | folder like "Profile 3">');
  process.exit(2);
}
const page = fs.readFileSync("test/fixtures/form.html");
const site = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(page)).listen(47900, "127.0.0.1");

const clientName = process.argv[3] ?? "claude-code";
// same tidying as labelFor() in server/src/index.ts: "my-agent_app" -> "My Agent App" (max 18 chars, whole words)
const tidy = (n) => {
  const w = n.replace(/[-_.]+/g, " ").trim().split(/\s+/).map((x) => x[0].toUpperCase() + x.slice(1));
  let l = w[0].slice(0, 18);
  for (const x of w.slice(1)) if (l.length + 1 + x.length <= 18) l += " " + x; else break;
  return l;
};
const expectedLabel = /antigravity/i.test(clientName) ? "Antigravity" : /claude/i.test(clientName) ? "Claude"
  : /^nav[-_ ]/i.test(clientName) ? "Nav test" : tidy(clientName);
const c = new Client({ name: clientName, version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
let failed = 0;
const step = async (n, a = {}, expect) => {
  const r = await c.callTool({ name: n, arguments: a });
  const t = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  const bad = r.isError || (expect && !expect.test(t));
  console.log(`▶ ${n} ${JSON.stringify(a)}${bad ? "  ✗" : "  ✓"}${bad ? "\n" + t.slice(0, 400) : ""}`);
  if (bad) failed++;
  return { r, t };
};

await step("profile_open", { profile }, /connected/);
await step("extension_reload", { profile }, /reconnected/); // picks up the tabGroups permission
const tabId = JSON.parse((await step("tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false })).t).tabId;
await step("type", { element: "Email", text: "alex@example.com" }, /Typed/);
await step("click", { element: "I agree to the terms" }, /Clicked/);
const shot = await step("screenshot");
fs.writeFileSync("test/live-visible.png", Buffer.from(shot.r.content.find((x) => x.type === "image").data, "base64"));
const tabs = JSON.parse((await step("tabs_list")).t);
const mine = tabs.find((t) => t.tabId === tabId);
console.log(`tab group of the controlled tab: ${JSON.stringify(mine?.group)}`);
if (mine?.group !== `🔮 ${expectedLabel}`) {
  console.log(`  ✗ expected the tab in a group called "🔮 ${expectedLabel}"`);
  failed++;
} else console.log(`  ✓ tab is grouped as "🔮 ${expectedLabel}"`);

await c.callTool({ name: "tab_close", arguments: { tabId } }).catch(() => {});
await c.close();
site.close();
console.log(failed ? `\nLIVE VISIBLE: ${failed} CHECK(S) FAILED` : "\nLIVE VISIBLE: ALL CHECKS PASSED (see test/live-visible.png)");
process.exit(failed ? 1 : 0);
