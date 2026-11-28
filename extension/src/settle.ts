// Injected into pages (self-contained: Chrome serializes this one function).
// Resolves once the page has stopped changing for `quietMs`, or after `maxMs` at the latest.
// Used after actions instead of a fixed delay: fast when nothing happens, patient when the page reacts.
export function pageSettle(quietMs: number, maxMs: number): Promise<{ waitedMs: number; mutations: number }> {
  return new Promise((resolve) => {
    const start = performance.now();
    let mutations = 0;
    let quietTimer: ReturnType<typeof setTimeout>;
    const done = () => {
      obs.disconnect();
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      resolve({ waitedMs: Math.round(performance.now() - start), mutations });
    };
    const obs = new MutationObserver((list) => {
      mutations += list.length;
      clearTimeout(quietTimer);
      quietTimer = setTimeout(done, quietMs);
    });
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    quietTimer = setTimeout(done, quietMs);
    const maxTimer = setTimeout(done, maxMs);
  });
}
