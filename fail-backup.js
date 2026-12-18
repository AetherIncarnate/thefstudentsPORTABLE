/* ZIP-container support for YT Watcher .fail and legacy .fail.zip archives. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PortableFailBackup = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const MAGIC = "YT-WATCHER-FAIL";
  const EXPECTED_FILE = "watcher-full-backup.json";
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
    return table;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (const value of bytes) c = CRC_TABLE[(c ^ value) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function dosDateTime(date = new Date()) {
    return { time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
      date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate() };
  }
  function makeStoredZip(name, text) {
    const enc = new TextEncoder(), nameBytes = enc.encode(name), data = enc.encode(text), crc = crc32(data), stamp = dosDateTime();
    if (!nameBytes.length || nameBytes.length > 0xffff || data.length > 0xffffffff) throw new Error("Backup is too large for the supported ZIP format.");
    const local = new Uint8Array(30 + nameBytes.length + data.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x800, true); lv.setUint16(8, 0, true);
    lv.setUint16(10, stamp.time, true); lv.setUint16(12, stamp.date, true); lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true); lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length), cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x800, true);
    cv.setUint16(10, 0, true); cv.setUint16(12, stamp.time, true); cv.setUint16(14, stamp.date, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, 0, true); central.set(nameBytes, 46);
    const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, 1, true); ev.setUint16(10, 1, true);
    ev.setUint32(12, central.length, true); ev.setUint32(16, local.length, true);
    return new Blob([local, central, eocd], { type: "application/zip" });
  }
  function requireRange(bytes, offset, length, limit = bytes.length) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > limit)
      throw new Error("Backup archive is truncated or has invalid ZIP offsets.");
  }
  function uint32(view, offset) { return view.getUint32(offset, true); }
  function validatePayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.format !== MAGIC)
      throw new Error("This is not a recognized YT Watcher .fail backup.");
    if (![1, 2].includes(payload.version)) throw new Error(`Unsupported .fail backup schema version: ${payload.version ?? "missing"}.`);
    if (!payload.stores || typeof payload.stores !== "object" || Array.isArray(payload.stores)) throw new Error("Backup database section is missing or invalid.");
    for (const [store, entries] of Object.entries(payload.stores)) {
      if (!store || !Array.isArray(entries)) throw new Error(`Backup data for storage section “${store}” is invalid.`);
      for (const entry of entries) if (!entry || !Object.hasOwn(entry, "key") || !Object.hasOwn(entry, "value"))
        throw new Error(`Backup contains an incomplete record in storage section “${store}”.`);
    }
    if (payload.localStorage !== undefined && (!payload.localStorage || typeof payload.localStorage !== "object" || Array.isArray(payload.localStorage)))
      throw new Error("Backup local browser-storage section is invalid.");
    if (payload.version >= 2) {
      const rec = payload.recommendationData;
      if (!rec || rec.schemaVersion !== 1 || !rec.profile || typeof rec.profile !== "object")
        throw new Error("Recommendation data is missing or uses an unsupported schema.");
    } else if (payload.recommendationData && payload.recommendationData.schemaVersion !== 1) {
      throw new Error("Recommendation data uses an unsupported schema.");
    }
    return payload;
  }
  async function readStoredZipJson(file) {
    if (!file || typeof file.arrayBuffer !== "function") throw new Error("Choose a .fail or .fail.zip backup file first.");
    let bytes;
    try { bytes = new Uint8Array(await file.arrayBuffer()); }
    catch { throw new Error("Could not read the selected backup file."); }
    if (bytes.length < 22) throw new Error("Backup is incomplete: ZIP end record is missing.");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1, min = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= min; i--) if (uint32(view, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("Not a valid ZIP-based .fail archive (end record not found).");
    requireRange(bytes, eocd, 22);
    const disk = view.getUint16(eocd + 4, true), centralDisk = view.getUint16(eocd + 6, true);
    const diskCount = view.getUint16(eocd + 8, true), count = view.getUint16(eocd + 10, true);
    const centralSize = uint32(view, eocd + 12), centralOffset = uint32(view, eocd + 16), commentLength = view.getUint16(eocd + 20, true);
    requireRange(bytes, eocd + 22, commentLength);
    if (eocd + 22 + commentLength !== bytes.length) throw new Error("Backup has trailing or malformed ZIP data.");
    if (disk || centralDisk || diskCount !== count) throw new Error("Multi-disk ZIP backups are not supported.");
    if (!count || count > 64 || count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
      throw new Error("Backup has an unsupported or invalid ZIP entry count/size.");
    requireRange(bytes, centralOffset, centralSize, eocd);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let cursor = centralOffset, found = null, foundCount = 0;
    for (let i = 0; i < count; i++) {
      requireRange(bytes, cursor, 46, centralOffset + centralSize);
      if (uint32(view, cursor) !== 0x02014b50) throw new Error("Invalid ZIP central directory entry.");
      const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
      const crc = uint32(view, cursor + 16), compressed = uint32(view, cursor + 20), uncompressed = uint32(view, cursor + 24);
      const nameLength = view.getUint16(cursor + 28, true), extraLength = view.getUint16(cursor + 30, true), noteLength = view.getUint16(cursor + 32, true);
      const localOffset = uint32(view, cursor + 42);
      requireRange(bytes, cursor + 46, nameLength + extraLength + noteLength, centralOffset + centralSize);
      let name;
      try { name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)); }
      catch { throw new Error("ZIP entry filename is not valid UTF-8."); }
      if (name === EXPECTED_FILE) {
        foundCount++;
        if (foundCount > 1) throw new Error("Backup contains duplicate data entries.");
        if ((flags & 1) || method !== 0) throw new Error("This .fail archive uses encryption or compression not supported by YT Watcher.");
        if (compressed !== uncompressed) throw new Error("Backup entry size is inconsistent.");
        requireRange(bytes, localOffset, 30, centralOffset);
        if (uint32(view, localOffset) !== 0x04034b50) throw new Error("Backup local ZIP header is invalid.");
        const localFlags = view.getUint16(localOffset + 6, true), localMethod = view.getUint16(localOffset + 8, true);
        const localCrc = uint32(view, localOffset + 14), localCompressed = uint32(view, localOffset + 18), localUncompressed = uint32(view, localOffset + 22);
        const localNameLength = view.getUint16(localOffset + 26, true), localExtraLength = view.getUint16(localOffset + 28, true);
        requireRange(bytes, localOffset + 30, localNameLength + localExtraLength + compressed, centralOffset);
        let localName;
        try { localName = decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)); }
        catch { throw new Error("Backup local filename is invalid."); }
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        if (localName !== name || (localFlags & 1) || localMethod !== method || localCrc !== crc || localCompressed !== compressed || localUncompressed !== uncompressed)
          throw new Error("ZIP local and central directory metadata do not match.");
        const body = bytes.subarray(dataStart, dataStart + compressed);
        if (crc32(body) !== crc) throw new Error("Backup data is corrupted (CRC check failed).");
        let parsed;
        try { parsed = JSON.parse(decoder.decode(body)); }
        catch { throw new Error("Backup JSON is incomplete or invalid."); }
        found = validatePayload(parsed);
      }
      cursor += 46 + nameLength + extraLength + noteLength;
    }
    if (cursor !== centralOffset + centralSize) throw new Error("ZIP central directory length does not match its entries.");
    if (count !== 1 || foundCount !== 1 || !found) throw new Error("Backup is missing its expected watcher-full-backup.json data entry or contains unsupported extra files.");
    return found;
  }
  return { MAGIC, EXPECTED_FILE, makeStoredZip, readStoredZipJson, validatePayload, crc32 };
});
