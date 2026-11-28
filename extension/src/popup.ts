interface Status {
  state: "unpaired" | "offline" | "connecting" | "connected";
  profileDir: string | null;
  paused: boolean;
  lastError: string;
  version: string;
  takeover: { by: string; reason?: string; client: string } | null;
}

const $ = (id: string) => document.getElementById(id)!;
const COLORS: Record<Status["state"], string> = {
  connected: "var(--ok)",
  connecting: "var(--acc)",
  offline: "var(--bad)",
  unpaired: "var(--mute)",
};

function render(s: Status) {
  $("ver").textContent = `v${s.version}`;
  const label = s.paused ? "Paused" : { connected: "Connected", connecting: "Connecting…", offline: "Offline", unpaired: "Not paired" }[s.state];
  const color = s.paused ? "var(--warn)" : COLORS[s.state];
  $("state").innerHTML = `<span class="dot" style="background:${color}"></span>${label}`;
  $("profile").textContent = s.profileDir ?? "–";
  $("err").textContent =
    s.state === "connected" ? "" : s.state === "unpaired" ? "Ask Claude to open this profile with Chromancer to pair it." : s.lastError;
  $("pause").textContent = s.paused ? "Resume control" : "Pause control";
  ($("forget") as HTMLButtonElement).hidden = !s.profileDir;
  ($("yours") as HTMLElement).hidden = !s.takeover;
  if (s.takeover) {
    $("why").textContent = s.takeover.reason ? `${s.takeover.client} asks: ${s.takeover.reason}` : `${s.takeover.client} is waiting for you.`;
    $("giveback").textContent = `Done – give back to ${s.takeover.client}`;
  }
}

const ask = (msg: object) => chrome.runtime.sendMessage(msg).then(render);

let paused = false;
$("pause").addEventListener("click", () => ask({ type: "setPaused", paused: !paused }).then(refresh));
$("reconnect").addEventListener("click", () => ask({ type: "reconnect" }));
$("giveback").addEventListener("click", () => chrome.runtime.sendMessage({ type: "giveBack" }).then(refresh));
$("forget").addEventListener("click", () => {
  if (confirm("Remove this profile's pairing? Claude will need to pair it again.")) void ask({ type: "forget" });
});

async function refresh() {
  const s: Status = await chrome.runtime.sendMessage({ type: "status" });
  paused = s.paused;
  render(s);
}
void refresh();
setInterval(refresh, 1500);
