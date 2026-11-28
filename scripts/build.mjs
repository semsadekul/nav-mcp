import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");
// newer builds replace an older running Chromancer service (see server/src/bridgeClient.ts)
const define = { __BUILD_ID__: JSON.stringify(Date.now().toString(36)) };

const builds = [
  {
    entryPoints: ["server/src/index.ts"],
    outfile: "server/dist/index.js",
    define,
    platform: "node",
    format: "esm",
    target: "node20",
    bundle: true,
    packages: "external",
    sourcemap: true,
  },
  {
    entryPoints: ["server/src/daemon.ts"],
    outfile: "server/dist/daemon.js",
    platform: "node",
    format: "esm",
    target: "node20",
    bundle: true,
    packages: "external",
    sourcemap: true,
    define,
  },
  {
    entryPoints: ["extension/src/background.ts"],
    outfile: "extension/dist/background.js",
    platform: "browser",
    format: "esm",
    target: "chrome116",
    bundle: true,
  },
  {
    entryPoints: ["extension/src/popup.ts"],
    outfile: "extension/dist/popup.js",
    platform: "browser",
    format: "iife",
    target: "chrome116",
    bundle: true,
  },
];

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  console.log("watching…");
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  console.log("built server/dist and extension/dist");
}
