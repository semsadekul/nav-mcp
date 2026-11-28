import { extensionDir } from "./config.js";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Page shown in the profile Chrome opens for pairing. The extension watches for this URL. */
export function pairPage(profile: string, nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Chromancer · pairing ${esc(profile)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root{color-scheme:dark;--bg:#0f0b1f;--card:#1a1433;--fg:#ede9fe;--mute:#a59fc4;--ok:#2dd4bf;--acc:#a78bfa}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,Segoe UI,sans-serif}
  main{background:var(--card);padding:32px 36px;border-radius:20px;max-width:520px;box-shadow:0 10px 40px #0008}
  h1{margin:0 0 4px;font-size:22px} .mute{color:var(--mute)} code{background:#0006;padding:2px 6px;border-radius:6px}
  #s{margin-top:18px;padding:12px 14px;border-radius:12px;background:#0004}
  .ok{color:var(--ok);font-weight:600} ol{padding-left:20px;margin:8px 0}
</style></head>
<body><main>
  <h1>🔮 Chromancer</h1>
  <div class="mute">Pairing Chrome profile <code>${esc(profile)}</code></div>
  <div id="s">Waiting for the Chromancer extension in this profile…
    <ol class="mute">
      <li>Open <code>chrome://extensions</code> in <b>this</b> window</li>
      <li>Turn on <b>Developer mode</b> (top right)</li>
      <li><b>Load unpacked</b> → choose <code>${esc(extensionDir())}</code></li>
      <li>Come back and reload this page</li>
    </ol>
  </div>
</main>
<script>
  const nonce = ${JSON.stringify(nonce)};
  const s = document.getElementById('s');
  async function poll(){
    try{
      const r = await fetch('/pair/status?nonce=' + encodeURIComponent(nonce)).then(r=>r.json());
      if (r.done){ s.innerHTML = '<span class="ok">✓ Paired.</span> Claude can now use this profile. You can close this tab.'; return; }
      if (r.expired){ s.textContent = 'This pairing link has expired. Ask Claude to open the profile again.'; return; }
    }catch{}
    setTimeout(poll, 1000);
  }
  poll();
</script>
</body></html>`;
}
