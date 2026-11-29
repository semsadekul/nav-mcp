// Live test of the shared service: two Claude sessions on one profile at once, then the service is
// killed and must come back on its own (sessions reconnect, the extension reconnects).
// Usage: node test/live-shared.mjs "My Profile"
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node <script> <profile name | folder like \"Profile 3\" | isolated>");
  process.exit(2);
}
let failed = 0;

async function session(name) {
  const c = new Client({ name, version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
  c.step = async (tool, args = {}, expect) => {
    const r = await c.callTool({ name: tool, arguments: args });
    const txt = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
    const bad = r.isError || (expect && !expect.test(txt));
    console.log(`\n▶ [${name}] ${tool} ${JSON.stringify(args)}${bad ? "  ✗" : "  ✓"}\n${txt.slice(0, 500)}`);
    if (bad) failed++;
    return txt;
  };
  return c;
}

const A = await session("session-A");
const B = await session("session-B");
let tabId;
try {
  await A.step("profile_open", { profile }, /connected/);
  await B.step("profile_open", { profile }, /connected/);
  const windowsBefore = new Set(JSON.parse(await A.step("tabs_list")).map((t) => t.windowId)).size;

  tabId = JSON.parse(await A.step("tab_new", { url: "https://example.com/", reuseBlank: false })).tabId;
  await B.step("get_text", { tabId, maxChars: 200 }, /Example Domain/);
  const st = await A.step("status", {}, /"sessions": ([2-9]|\d{2,})/); // 2 here, plus any other connected AI apps
  const pid = Number(/"pid": (\d+)/.exec(st)?.[1]);

  console.log(`\n--- killing the Nav service (pid ${pid}) ---`);
  process.kill(pid);
  await new Promise((r) => setTimeout(r, 1000));

  await A.step("profile_open", { profile }, /connected/); // waits for the restarted service + extension
  await B.step("get_text", { tabId, maxChars: 200 }, /Example Domain/);
  const st2 = await B.step("status", {}, /"sessions": ([2-9]|\d{2,})/);
  const pid2 = Number(/"pid": (\d+)/.exec(st2)?.[1]);
  if (!pid2 || pid2 === pid) {
    console.log("  ✗ service did not restart with a new pid");
    failed++;
  } else console.log(`  ✓ service restarted (pid ${pid} → ${pid2})`);

  const windowsAfter = new Set(JSON.parse(await A.step("tabs_list")).map((t) => t.windowId)).size;
  if (windowsAfter !== windowsBefore) {
    console.log(`  ✗ window count changed ${windowsBefore} → ${windowsAfter}`);
    failed++;
  } else console.log(`  ✓ no new windows (${windowsAfter})`);
} finally {
  if (tabId) await A.callTool({ name: "tab_close", arguments: { tabId } }).catch(() => {});
  await A.close();
  await B.close();
}
console.log(failed ? `\nLIVE SHARED: ${failed} CHECK(S) FAILED` : "\nLIVE SHARED: ALL CHECKS PASSED");
process.exit(failed ? 1 : 0);
