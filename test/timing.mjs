// Measure how long each Chromancer step takes end to end (what the AI feels as speed).
// Usage: node test/timing.mjs <profile | isolated>
import fs from "node:fs";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node test/timing.mjs <profile | isolated>");
  process.exit(2);
}
const page = fs.readFileSync("test/fixtures/form.html");
const site = http.createServer((_q, r) => r.writeHead(200, { "Content-Type": "text/html" }).end(page)).listen(47900, "127.0.0.1");
const c = new Client({ name: "claude-code", version: "0" });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"] }));
const rows = [];
async function t(label, name, args = {}) {
  const t0 = performance.now();
  const r = await c.callTool({ name, arguments: args });
  const ms = Math.round(performance.now() - t0);
  rows.push([label, ms, r.isError ? "ERROR " + r.content[0]?.text?.slice(0, 80) : ""]);
  return r;
}
if (profile === "isolated") await t("isolated_start", "isolated_start", { headless: false });
else await t("profile_open", "profile_open", { profile });
const r = await t("tab_new", "tab_new", { url: "http://127.0.0.1:47900/", reuseBlank: false });
const tabId = JSON.parse(r.content[0].text).tabId;
await t("snapshot", "snapshot");
await t("find", "find", { query: "Fancy" });
await t("click (1st)", "click", { element: "Fancy button" });
await t("click (2nd)", "click", { element: "Fancy button" });
await t("click far away", "click", { element: "Create account" });
await t("type 17 chars", "type", { element: "Email", text: "alex@example.com" });
await t("check", "check", { element: "I agree to the terms", checked: true });
await t("select", "select_option", { element: "Country", values: ["Bangladesh"] });
await t("press Tab", "press_key", { keys: "Tab" });
await t("get_text", "get_text", { maxChars: 2000 });
await t("screenshot", "screenshot");
await t("tabs_list", "tabs_list");
await t("tab_close", "tab_close", { tabId });
if (profile === "isolated") await t("isolated_stop", "isolated_stop");
console.table(rows.map(([step, ms, note]) => ({ step, ms, note })));
await c.close();
site.close();
process.exit(0);
