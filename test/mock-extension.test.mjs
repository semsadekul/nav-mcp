// End-to-end test of the server: real MCP client over stdio + a fake extension over WebSocket.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PORT = 47899;
const ORIGIN = "chrome-extension://kmfkhkbfppibmkdcffjnloidlfbjgloh";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "chromancer-test-"));
// A fake Chrome "User Data" folder, so the test never reads the real profiles on this PC.
const userData = path.join(home, "User Data");
fs.mkdirSync(userData);
fs.writeFileSync(
  path.join(userData, "Local State"),
  JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: "Personal" },
        "Profile 3": { name: "Work" },
        "Profile 7": { name: "Work" },
        "Profile 10": { name: "Test" },
      },
    },
  }),
);
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ tokens: { "Profile 10": "test-token" }, userDataDir: userData }));

const client = new Client({ name: "test", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["server/dist/index.js"],
    env: { ...process.env, CHROMANCER_HOME: home, CHROMANCER_PORT: String(PORT), CHROMANCER_DAEMON_IDLE_MS: "2000" },
    stderr: "pipe",
  }),
);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, txt: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") };
};
const ok = (m) => console.log("  ✓", m);
await new Promise((r) => setTimeout(r, 300));

// tools are registered
const { tools } = await client.listTools();
assert.ok(tools.length >= 40, "tool count");
ok(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);

// no profile connected yet (this also waits for the shared service to start)
let r = await call("tabs_list");
assert.equal(r.isError, true);
ok("tabs_list without a connected profile fails clearly");

r = await call("status");
assert.match(r.txt, /"sessions": 1/);
const servicePid = Number(/"pid": (\d+)/.exec(r.txt)[1]);
assert.notEqual(servicePid, process.pid);
ok(`shared service started on demand (pid ${servicePid})`);

// the session door: web pages (Origin header) and wrong keys are refused
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/client`, { origin: "https://evil.example", headers: { "x-chromancer-token": "x" } });
  bad.on("unexpected-response", (_q, res) => { assert.equal(res.statusCode, 403); resolve(); });
  bad.on("open", () => assert.fail("browser origin accepted on /client"));
  bad.on("error", () => {});
});
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/client`, { headers: { "x-chromancer-token": "wrong" } });
  bad.on("close", (code) => { assert.equal(code, 4003); resolve(); });
  bad.on("error", () => {});
});
ok("service refuses web pages and wrong session keys");

// wrong origin is refused
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: "https://evil.example" });
  bad.on("error", () => resolve());
  bad.on("open", () => assert.fail("evil origin accepted"));
});
ok("WebSocket from a non-extension origin is refused");

// wrong token is rejected
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: ORIGIN });
  bad.on("open", () => bad.send(JSON.stringify({ type: "hello", token: "nope", profileDir: "Profile 10", version: "t" })));
  bad.on("message", (d) => {
    assert.equal(JSON.parse(d).type, "reject");
    resolve();
  });
});
ok("wrong token is rejected");

// fake extension
const tabs = [{ tabId: 1, windowId: 1, active: true, title: "Example", url: "https://example.com/" }];
const ext = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { origin: ORIGIN });
await new Promise((resolve) => {
  ext.on("open", () => ext.send(JSON.stringify({ type: "hello", token: "test-token", profileDir: "profile 10", version: "mock" })));
  ext.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "welcome") return resolve();
    if (m.type !== "cmd") return;
    const reply = (result) => ext.send(JSON.stringify({ type: "result", id: m.id, ok: true, result }));
    switch (m.name) {
      case "tabs_list": return reply(tabs);
      case "navigate": return reply({ ...tabs[0], url: m.args.url, loaded: true });
      case "get_text":
        return reply({ url: globalThis.nextUrl ?? "https://example.com/", title: "Example", text: "Hello world", truncated: false });
      case "current_url":
        return reply({ ...tabs[0], url: globalThis.nextUrl ?? "https://example.com/" });
      case "snapshot":
        return reply({ url: "https://example.com/", title: "Example", lines: ["## form", '- textbox "Email" [ref=e1]', '- button "Go" [ref=e2]'], count: 2, total: 2, truncated: false, scrollY: 0, pageHeight: 900, viewportHeight: 700 });
      case "click":
        globalThis.lastClick = m.args;
        return reply({ clicked: 'button "Go" [ref=e2]', url: "https://example.com/done", title: "Done" });
      case "type":
        return reply({ typedInto: 'textbox "Email" [ref=e1]', chars: m.args.text.length, submitted: false, url: "https://example.com/", title: "Example" });
      case "cookies_get":
        return reply({ url: "https://example.com/", cookies: [{ name: "sid", valueLength: 32, value: m.args.includeValues ? "secret" : undefined }] });
      case "screenshot":
        return reply({ url: "https://example.com/", dataUrl: "data:image/png;base64,iVBORw0KGgo=" });
      default:
        return ext.send(JSON.stringify({ type: "result", id: m.id, ok: false, error: "nope" }));
    }
  });
});
ok("token hello accepted (profile name matched case-insensitively)");

r = await call("status");
assert.match(r.txt, /Profile 10/);
ok("status shows the connected profile");

// a second Claude session at the same time shares the same service and profile
const client2 = new Client({ name: "test2", version: "0" });
await client2.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["server/dist/index.js"],
    env: { ...process.env, CHROMANCER_HOME: home, CHROMANCER_PORT: String(PORT), CHROMANCER_DAEMON_IDLE_MS: "2000" },
    stderr: "pipe",
  }),
);
const r2 = await client2.callTool({ name: "tabs_list", arguments: {} });
assert.equal(r2.isError, undefined, r2.content?.[0]?.text);
assert.match(r2.content[0].text, /example\.com/);
r = await call("status");
assert.match(r.txt, /"sessions": 2/);
assert.match(r.txt, new RegExp(`"pid": ${servicePid}`));
await client2.close();
ok("two Claude sessions use Chromancer at the same time");

r = await call("tabs_list");
assert.equal(r.isError, undefined);
assert.match(r.txt, /example\.com/);
ok("tabs_list routed to the only connected profile");

r = await call("navigate", { url: "https://www.paypal.com/signin" });
assert.equal(r.isError, true);
assert.match(r.txt, /blocked/);
ok("navigate to a blocked site is refused before reaching Chrome");

r = await call("navigate", { url: "file:///C:/Windows/win.ini" });
assert.equal(r.isError, true);
ok("non-http URLs are refused");

r = await call("navigate", { url: "https://example.org/" });
assert.match(r.txt, /example\.org/);
ok("navigate to an allowed site works");

r = await call("get_text");
assert.match(r.txt, /untrusted website data[\s\S]*Hello world/);
ok("get_text labels page content as untrusted");

globalThis.nextUrl = "https://chromewebstore.google.com/detail/x";
r = await call("get_text");
assert.equal(r.isError, true);
assert.match(r.txt, /withheld/);
ok("content from a blocked page is withheld");

r = await call("screenshot");
assert.equal(r.content[0].type, "image");
ok("screenshot returns an MCP image");

r = await call("profiles_list");
assert.match(r.txt, /"dir": "Default"/);
ok("profiles_list reads Chrome's Local State");

r = await call("profile_alias", { alias: "test", profile: "Profile 10" });
r = await call("profile_use", { profile: "test" });
assert.match(r.txt, /Profile 10/);
ok("nicknames resolve");

r = await call("profile_use", { profile: "Work" });
assert.equal(r.isError, true);
assert.match(r.txt, /More than one profile/);
ok("ambiguous display names are reported");

globalThis.nextUrl = undefined;
r = await call("snapshot");
assert.match(r.txt, /\[ref=e2\]/);
assert.match(r.txt, /untrusted/);
ok("snapshot returns refs with an untrusted-data label");

r = await call("click", { ref: "e2" });
assert.match(r.txt, /Clicked: button "Go"/);
assert.deepEqual(globalThis.lastClick.target, { ref: "e2" });
ok("click passes the ref target through");

r = await call("batch", { steps: [
  { tool: "type", args: { element: "Email", text: "me@example.com" } },
  { tool: "click", args: { element: "Go" } },
] });
assert.equal(r.isError, undefined);
assert.match(r.txt, /1\. type ✓[\s\S]*2\. click ✓[\s\S]*All 2 steps done/);
ok("batch runs steps in order");

r = await call("batch", { steps: [
  { tool: "navigate", args: { url: "https://paypal.com/" } },
  { tool: "click", args: { ref: "e2" } },
] });
assert.equal(r.isError, true);
assert.match(r.txt, /Stopped at step 1 of 2/);
ok("batch stops at the first failure");

r = await call("batch", { steps: [{ tool: "click", args: { ref: 5 } }] });
assert.equal(r.isError, true);
assert.match(r.txt, /bad arguments/);
ok("batch validates step arguments");

globalThis.nextUrl = "https://www.paypal.com/myaccount";
r = await call("click", { element: "Send" });
assert.equal(r.isError, true);
assert.match(r.txt, /Refused/);
ok("actions on a blocked page are refused");
globalThis.nextUrl = undefined;

r = await call("profiles_list");
assert.match(r.txt, /"dir": "isolated"/);
r = await call("tabs_list", { profile: "isolated" });
assert.equal(r.isError, true);
assert.match(r.txt, /isolated browser is not running/);
r = await call("isolated_stop");
assert.match(r.txt, /was not running/);
ok("isolated profile is listed and reports when it isn't running");

r = await call("eval_js", { code: "1+1" });
assert.equal(r.isError, true);
assert.match(r.txt, /turned off/);
ok("eval_js is off by default");

r = await call("upload_file", { paths: ["C:/Windows/win.ini"] });
assert.equal(r.isError, true);
assert.match(r.txt, /outside the allowed upload folders/);
ok("uploads from outside the allowed folders are refused");

r = await call("upload_file", { paths: ["C:/definitely/not/here.txt"] });
assert.match(r.txt, /File not found/);
ok("missing upload files are reported");

r = await call("cookies_get");
assert.doesNotMatch(r.txt, /"value": "secret"/);
assert.match(r.txt, /"valuesHidden": true/);
ok("cookie values are hidden by default");

r = await call("cookies_get", { url: "https://www.paypal.com/" });
assert.equal(r.isError, true);
ok("cookies for blocked sites are refused");

const log = fs.readdirSync(path.join(home, "logs"));
assert.ok(log.length === 1);
ok("audit log written");

ext.close();
await client.close();
// with no sessions left, the service exits after its idle time (2s in this test)
await new Promise((r) => setTimeout(r, 3500));
const portFree = await new Promise((resolve) => {
  const probe = new WebSocket(`ws://127.0.0.1:${PORT}/client`);
  probe.on("error", (e) => resolve(e.code === "ECONNREFUSED"));
  probe.on("open", () => resolve(false));
  probe.on("close", () => {});
});
assert.ok(portFree, "service still running after idle timeout");
ok("service shuts down on its own when no session is left");
fs.rmSync(home, { recursive: true, force: true });
console.log("\nAll tests passed.");
process.exit(0);
