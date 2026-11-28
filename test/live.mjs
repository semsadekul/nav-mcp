// Live smoke test against your REAL Chrome. Usage: node test/live.mjs "Profile 10"
// Opens the profile (pairing it the first time), reads example.com and saves a screenshot.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const profile = process.argv[2];
if (!profile) {
  console.error("Usage: node <script> <profile name | folder like \"Profile 3\" | isolated>");
  process.exit(2);
}
const client = new Client({ name: "chromancer-live-test", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server/dist/index.js"], stderr: "inherit" }));

async function step(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const txt = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  console.log(`\n▶ ${name} ${JSON.stringify(args)}${r.isError ? "  ✗ FAILED" : "  ✓"}\n${txt.slice(0, 600)}`);
  if (r.isError) {
    await client.close();
    process.exit(1);
  }
  return r;
}

await step("profile_open", { profile });
const opened = await step("tab_new", { url: "https://example.com/", reuseBlank: false });
const testTab = JSON.parse(opened.content[0].text).tabId;
await step("get_text", { maxChars: 500 });
const shot = await step("screenshot");
const img = shot.content.find((c) => c.type === "image");
fs.writeFileSync("test/live-screenshot.png", Buffer.from(img.data, "base64"));
console.log("\nScreenshot saved to test/live-screenshot.png");
await step("tabs_list");
await client.callTool({ name: "tab_close", arguments: { tabId: testTab } }).catch(() => {}); // leave no test tabs behind
await client.close();
console.log("\nLive test passed.");
process.exit(0);
