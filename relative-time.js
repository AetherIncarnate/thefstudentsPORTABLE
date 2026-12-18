/* Shared publication/comment timestamp parsing and formatting. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PortableRelativeTime = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const SECOND = 1000;
  const UNIT_MS = { second: SECOND, minute: 60 * SECOND, hour: 3600 * SECOND, day: 86400 * SECOND,
    week: 604800 * SECOND, month: 2629800 * SECOND, year: 31557600 * SECOND };

  function normalize(value, now = Date.now()) {
    if (value == null || value === "") return "";
    const raw = String(value).trim();
    const relative = raw.toLowerCase().replace(/^streamed\s+/, "")
      .match(/^(\d+(?:\.\d+)?)\s*(second|minute|hour|day|week|month|year)s?\s+ago$/);
    if (relative) return new Date(now - Number(relative[1]) * UNIT_MS[relative[2]]).toISOString();
    const numeric = typeof value === "number" || /^\d+(?:\.\d+)?$/.test(raw) ? Number(value) : null;
    const date = new Date(numeric !== null ? numeric < 1e12 ? numeric * 1000 : numeric : value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : "";
  }

  function format(value, now = Date.now()) {
    const timestamp = Date.parse(normalize(value, now));
    if (!Number.isFinite(timestamp)) return typeof value === "string" ? value : "";
    const seconds = Math.max(0, Math.floor((now - timestamp) / SECOND));
    const part = (count, unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;
    if (seconds < 60) return `${part(seconds, "second")} ago`;
    const units = seconds < 3600 ? [60, "minute"]
      : seconds < 86400 ? [3600, "hour", 60, "minute"]
      : seconds < 604800 ? [86400, "day", 3600, "hour"]
      : seconds < 2629800 ? [604800, "week", 86400, "day"]
      : seconds < 31557600 ? [2629800, "month", 86400, "day"]
      : [31557600, "year", 2629800, "month"];
    const [divisor, unit, subDivisor, subUnit] = units;
    const count = Math.floor(seconds / divisor);
    const remainder = subDivisor ? Math.floor(seconds % divisor / subDivisor) : 0;
    return `${part(count, unit)}${remainder ? ` ${part(remainder, subUnit)}` : ""} ago`;
  }

  function nextUpdateDelay(value, now = Date.now()) {
    const timestamp = Date.parse(normalize(value, now));
    if (!Number.isFinite(timestamp)) return 60000;
    const ageSeconds = Math.max(0, (now - timestamp) / SECOND);
    const stepSeconds = ageSeconds < 60 ? 1 : ageSeconds < 86400 ? 60 : ageSeconds < 604800 ? 3600 : ageSeconds < 31557600 ? 86400 : 2629800;
    const remainder = ageSeconds % stepSeconds;
    return Math.max(100, Math.ceil((stepSeconds - remainder) * SECOND));
  }

  return { normalize, format, nextUpdateDelay };
});
