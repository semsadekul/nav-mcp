// Close leftovers from Chromancer test runs in a profile: test pages, pairing pages, example.com tabs,
// and windows that hold nothing but empty New Tab pages. Always keeps at least one window open.
// Usage: node test/cleanup.mjs "My Profile" [--dry]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node <script> <profile name | folder like \"Profile 3\" | isolated>");
  process.exit(2);
}
const dry = process.argv.includes("--dry");
const client = new Client({ name: "chromancer-cleanup", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.map((c) => c.text ?? "").join("\n");
  if (r.isError) throw new Error(`${name}: ${t}`);
  return t;
};

console.log(await call("profile_open", { profile }));
await call("extension_reload", { profile }); // load the latest build
const tabs = JSON.parse(await call("tabs_list"));
const isTest = (u) => /^http:\/\/127\.0\.0\.1:(47900|47901|47821)\//.test(u) || /^https:\/\/example\.com\//.test(u);
const isBlank = (u) => /^(chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?|about:blank)$/.test(u);

const byWindow = new Map();
for (const t of tabs) byWindow.set(t.windowId, [...(byWindow.get(t.windowId) ?? []), t]);
console.log(`Before: ${byWindow.size} window(s), ${tabs.length} tab(s)`);

const close = new Set();
for (const t of tabs) if (isTest(t.url)) close.add(t.tabId);
// windows left with only blank tabs after removing test tabs are throwaway windows
const junkWindows = [...byWindow.entries()].filter(([, ts]) => ts.every((t) => close.has(t.tabId) || isBlank(t.url)));
const keepOne = junkWindows.length === byWindow.size ? junkWindows.shift() : null; // never close every window
for (const [, ts] of junkWindows) for (const t of ts) close.add(t.tabId);
if (keepOne) {
  // in the window we keep, leave one blank tab so the window survives
  const blanks = keepOne[1].filter((t) => isBlank(t.url));
  const survivor = blanks[0] ?? keepOne[1][0];
  close.delete(survivor.tabId);
  for (const t of keepOne[1]) if (t !== survivor && isBlank(t.url)) close.add(t.tabId);
}

for (const t of tabs.filter((t) => close.has(t.tabId))) {
  console.log(`${dry ? "would close" : "closing"}: [window ${t.windowId}] ${t.title || "(untitled)"}  ${t.url}`);
  if (!dry) await call("tab_close", { tabId: t.tabId });
}
const after = JSON.parse(await call("tabs_list"));
console.log(`After: ${new Set(after.map((t) => t.windowId)).size} window(s), ${after.length} tab(s)`);
await client.close();
process.exit(0);
