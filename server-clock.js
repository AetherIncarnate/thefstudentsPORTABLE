/* Periodically sync the client clock to the app's server-backed time endpoint. */
(function (root) {
  "use strict";
  let offsetMs = 0;
  let syncedAt = 0;
  let inFlight = null;
  const REFRESH_MS = 15 * 60 * 1000;

  async function sync({ force = false } = {}) {
    if (inFlight) return inFlight;
    if (!force && Date.now() - syncedAt < REFRESH_MS) return now();
    inFlight = (async () => {
      const started = Date.now();
      const response = await fetch("/api/time", { cache: "no-store", credentials: "same-origin" });
      if (!response.ok) throw new Error(`Server time unavailable (${response.status}).`);
      const body = await response.json();
      const serverTime = Date.parse(body?.utc);
      if (!Number.isFinite(serverTime)) throw new Error("Server returned an invalid UTC time.");
      const finished = Date.now();
      offsetMs = serverTime - (started + finished) / 2;
      syncedAt = finished;
      root.dispatchEvent?.(new CustomEvent("portable-clock-sync", { detail: { offsetMs, syncedAt } }));
      return now();
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  function now() { return Date.now() + offsetMs; }
  function getOffset() { return offsetMs; }
  root.PortableServerClock = { now, sync, getOffset, get syncedAt() { return syncedAt; } };
  if (typeof document !== "undefined") {
    const start = () => { void sync().catch(() => {}); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true }); else start();
    setInterval(() => { void sync({ force: true }).catch(() => {}); }, REFRESH_MS);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void sync().catch(() => {}); });
  }
})(typeof window !== "undefined" ? window : globalThis);
