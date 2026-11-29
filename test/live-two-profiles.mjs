// Live Phase 2 check: two real profiles connected at once and driven by name in one session.
// Usage: node test/live-two-profiles.mjs "Profile 3" "Profile 5"
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [p1, p2] = process.argv.slice(2);
if (!p1 || !p2) {
  console.error('Usage: node test/live-two-profiles.mjs <profile A> <profile B>');
  process.exit(2);
}
const page = (who) => `<!doctype html><title>Nav two-profile test</title><h1>I am ${who}</h1>`;
const site = http.createServer((q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(page(decodeURIComponent(q.url.slice(1))))).listen(47900, "127.0.0.1");

const c = new Client({ name: "nav-two-profiles", version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
let failed = 0;
const step = async (n, a = {}, expect) => {
  const r = await c.callTool({ name: n, arguments: a });
  const t = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  const bad = r.isError || (expect && !expect.test(t));
  console.log(`▶ ${n} ${JSON.stringify(a)}${bad ? "  ✗" : "  ✓"}\n  ${t.split("\n").slice(0, 2).join("\n  ")}`);
  if (bad) failed++;
  return t;
};

const tabs = {};
try {
  for (const p of [p1, p2]) await step("profile_open", { profile: p }, /connected/);
  const list = JSON.parse(await step("profiles_list"));
  const both = [p1, p2].every((p) => list.some((x) => (x.dir === p || x.name === p) && x.connected));
  console.log(`▶ both profiles connected at once${both ? "  ✓" : "  ✗"}`);
  if (!both) failed++;
  // interleave: each call names its profile explicitly
  for (const p of [p1, p2]) {
    const t = await step("tab_new", { profile: p, url: `http://127.0.0.1:47900/${encodeURIComponent(p)}`, reuseBlank: false });
    const id = /"tabId": (\d+)/.exec(t)?.[1];
    if (!id) throw new Error(`Could not open a tab in ${p}: ${t}`);
    tabs[p] = Number(id);
  }
  for (const p of [p2, p1]) await step("get_text", { profile: p }, new RegExp(`I am ${p}`));
  // profile_use switches the default; a call without "profile" then goes there
  await step("profile_use", { profile: p2 });
  await step("get_text", {}, new RegExp(`I am ${p2}`));
  await step("profile_use", { profile: p1 });
  await step("get_text", {}, new RegExp(`I am ${p1}`));
} finally {
  for (const [p, id] of Object.entries(tabs)) await c.callTool({ name: "tab_close", arguments: { profile: p, tabId: id } }).catch(() => {});
  await c.close();
  site.close();
}
console.log(failed ? `\nLIVE TWO PROFILES: ${failed} CHECK(S) FAILED` : "\nLIVE TWO PROFILES: ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
