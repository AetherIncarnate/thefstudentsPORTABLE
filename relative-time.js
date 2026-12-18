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
    if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"} ago`;
    if (seconds < 3600) {
      const minutes = Math.floor(seconds / 60), remainder = seconds % 60;
      return `${minutes} minute${minutes === 1 ? "" : "s"} ${remainder} second${remainder === 1 ? "" : "s"} ago`;
    }
    if (seconds < 86400) {
      const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), remainder = seconds % 60;
      return `${hours} hour${hours === 1 ? "" : "s"} ${minutes} minute${minutes === 1 ? "" : "s"} ${remainder} second${remainder === 1 ? "" : "s"} ago`;
    }
    for (const [unit, divisor] of [["year", 31557600], ["month", 2629800], ["week", 604800], ["day", 86400]]) {
      const count = Math.floor(seconds / divisor);
      if (count >= 1) return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
    }
    return "0 seconds ago";
  }

  return { normalize, format };
});
