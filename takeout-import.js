/* Google Takeout YouTube importer. Parses local ZIP/JSON/CSV only; never uploads archive contents. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PortableTakeoutImport = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
  const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
  const MAX_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
  const MAX_JSON_STREAM_BYTES = 512 * 1024 * 1024;
  const MAX_RECORDS_PER_CATEGORY = 10000;
  const MAX_IMPORTED_COMMENTS = 3000;
  const MAX_ENTRIES = 6000;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  function text(bytes) { return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, ""); }
  function parseCsv(source) {
    const rows = []; let row = [], field = "", quoted = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (quoted) {
        if (ch === '"' && source[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && source[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.some(value => value.trim())) rows.push(row);
        row = [];
      } else field += ch;
    }
    row.push(field); if (row.some(value => value.trim())) rows.push(row);
    if (!rows.length) return [];
    const headers = rows.shift().map(value => value.trim());
    return rows.map(values => Object.fromEntries(headers.map((header, i) => [header, values[i] ?? ""])));
  }
  function categoryFor(path) {
    const p = path.toLowerCase().replace(/\\/g, "/");
    if (/child|family/.test(p)) return "children";
    if (/search.?history|searches/.test(p)) return "searches";
    if (/liked.?videos?|likes/.test(p)) return "likes";
    if (/watch.?later|saved.?videos?/.test(p)) return "later";
    if (/watch.?history|history/.test(p)) return "history";
    if (/subscription|channel/.test(p)) return "channels";
    if (/comment/.test(p)) return "comments";
    if (/live.?chat/.test(p)) return "liveChats";
    if (/music/.test(p)) return "music";
    if (/playable|game/.test(p)) return "playables";
    if (/upload/.test(p)) return "videos";
    if (/playlist/.test(p)) return "playlists";
    if (/shopping|purchase|order/.test(p)) return "shopping";
    if (/support|issue|report/.test(p)) return "supportIssues";
    if (/demographic|audience/.test(p)) return "creatorDemographics";
    if (/video.?metadata|metadata/.test(p)) return "videoMetadata";
    if (/videos?/.test(p)) return "videos";
    return null;
  }
  function urlVideoId(value) {
    const raw = String(value || "");
    if (VIDEO_ID.test(raw)) return raw;
    try {
      const url = new URL(raw, "https://www.youtube.com");
      const v = url.searchParams.get("v"); if (VIDEO_ID.test(v || "")) return v;
      const parts = url.pathname.split("/").filter(Boolean);
      const id = parts.at(-1); return VIDEO_ID.test(id || "") ? id : "";
    } catch { return ""; }
  }
  function findValue(row, names) {
    if (!row || typeof row !== "object") return "";
    const entries = Object.entries(row);
    for (const name of names) {
      const key = entries.find(([k]) => k.toLowerCase().replace(/[^a-z0-9]/g, "") === name);
      if (key && key[1] != null && typeof key[1] !== "object") return key[1];
    }
    return "";
  }
  function timestampOf(row) {
    const raw = findValue(row, ["time", "timestamp", "date", "datetime", "publishedat", "creationtime"]);
    const value = Date.parse(raw); return Number.isFinite(value) ? value : 0;
  }
  function videoRecord(row) {
    if (!row || typeof row !== "object") return null;
    const rawTitle = findValue(row, ["title", "videotitle", "name"]);
    const title = String(rawTitle || "").replace(/^Watched\s+/i, "").trim();
    const link = findValue(row, ["titleurl", "videourl", "url", "link", "videoid", "video_id", "id"]);
    const id = urlVideoId(link) || urlVideoId(findValue(row, ["videoid", "video_id", "id"]));
    if (!id) return null;
    const channel = String(findValue(row, ["channeltitle", "channel", "creator", "author"]) || "").trim();
    const channelId = String(findValue(row, ["channelid", "channel_id"]) || "").trim();
    const watchSeconds = Number(findValue(row, ["watchseconds", "watchtime", "durationseconds"])) || 0;
    return { id, videoId: id, title: title || id, channel, channelId, lastWatched: timestampOf(row), at: timestampOf(row), watchSeconds };
  }
  function decodeHtml(value) {
    return String(value || "").replace(/<br\s*\/?\s*>/gi, " ").replace(/<\/p\s*>/gi, " ").replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, "\"").replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([a-f0-9]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/\s+/g, " ").trim();
  }
  function parseHtmlRecords(source) {
    const html = String(source || "");
    const cells = html.match(/<div\b[^>]*class=["'][^"']*content-cell[^"']*["'][^>]*>[\s\S]*?<\/div>/gi) || [html];
    const rows = [];
    for (const cell of cells) {
      const anchors = [...cell.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
      for (const anchor of anchors) {
        const href = anchor[1].replace(/&amp;/gi, "&"), anchorText = decodeHtml(anchor[2]);
        const id = urlVideoId(href); if (!id) continue;
        const channelLink = anchors.find(other => other !== anchor && /\/(?:channel|user)\/|\/@/.test(other[1]));
        const cellText = decodeHtml(cell);
        const dateMatch = cellText.match(/(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[^,;]{0,40}(?:,?\s+\d{4})?/i);
        rows.push({ id, videoId: id, title: anchorText.replace(/^(?:Watched|Viewed)\s+/i, "").trim() || id, titleUrl: href,
          channel: channelLink ? decodeHtml(channelLink[2]) : "", channelId: channelLink ? channelLink[1].split("/").filter(Boolean).at(-1) : "",
          time: dateMatch?.[0] || "", comment: cellText });
      }
    }
    return rows;
  }
  function flattenRecords(data) {
    if (Array.isArray(data)) return data.flatMap(flattenRecords);
    if (!data || typeof data !== "object") return [];
    const keys = Object.keys(data).map(key => key.toLowerCase().replace(/[^a-z0-9]/g, ""));
    const looksLikeRecord = keys.some(key => ["titleurl", "videoid", "video_id", "channelid", "comment", "message", "playlisttitle", "channeltitle"].includes(key));
    if (looksLikeRecord) return [data];
    const nested = Object.values(data).filter(value => value && typeof value === "object");
    return nested.length ? nested.flatMap(flattenRecords) : [data];
  }
  async function scanJsonArrayStream(stream, onRecord) {
    const reader = stream.getReader(), decoder = new TextDecoder();
    let started = false, done = false, depth = 0, inString = false, escaped = false, record = "", parsedAny = false, rows = 0;
    const consume = async chunk => {
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (!started) {
          if (ch === "[") { started = true; continue; }
          if (ch === "\ufeff" || /\s/.test(ch)) continue;
          done = true;
          return false;
        }
        if (depth === 0) {
          if (ch === "]") { done = true; return true; }
          if (ch === "{") { depth = 1; record = "{"; inString = false; escaped = false; }
          continue;
        }
        record += ch;
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '\"') inString = false;
          continue;
        }
        if (ch === '\"') inString = true;
        else if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) {
          try {
            const row = JSON.parse(record);
            if (await onRecord(row) === false) { done = true; return true; }
            parsedAny = true; rows++;
            if (rows % 500 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          } catch { /* Ignore a malformed individual history row. */ }
          record = "";
        }
      }
      return true;
    };
    try {
      while (!done) {
        const part = await reader.read(); if (part.done) break;
        if (!(await consume(decoder.decode(part.value, { stream: true })))) return { parsed: false, rows };
      }
      if (!done) await consume(decoder.decode());
      if (!started) { done = true; return { parsed: false, rows }; }
      return { parsed: parsedAny || done, rows };
    } finally { if (done) await reader.cancel().catch(() => {}); }
  }
  async function unzip(file, onFile) {
    if (!file || !Number.isFinite(Number(file.size)) || typeof file.slice !== "function") throw new Error("This browser could not read the selected ZIP file.");
    if (file.size > MAX_ARCHIVE_BYTES) throw new Error(`Takeout ZIP is ${(file.size / 1048576).toFixed(0)} MB; the safe import limit is ${Math.round(MAX_ARCHIVE_BYTES / 1048576)} MB.`);
    const tailStart = Math.max(0, file.size - 65557), tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
    const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= Math.max(0, tail.length - 65557); i--) {
      if (i + 22 <= tail.length && tailView.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("The selected file is not a complete ZIP archive (ZIP end record not found).");
    if (tailView.getUint16(eocd + 4, true) !== 0 || tailView.getUint16(eocd + 6, true) !== 0) throw new Error("Multi-disk ZIP archives are not supported. Select a single Google Takeout ZIP part.");
    const count = tailView.getUint16(eocd + 10, true), directorySize = tailView.getUint32(eocd + 12, true), directoryOffset = tailView.getUint32(eocd + 16, true);
    if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw new Error("This ZIP uses ZIP64 metadata, which this portable importer cannot read yet. Extract the archive and select its JSON/CSV/HTML files instead.");
    if (count > MAX_ENTRIES || directorySize > 64 * 1024 * 1024 || directorySize > file.size || directoryOffset + directorySize > file.size) throw new Error("Takeout ZIP directory is invalid or contains too many files.");
    const directory = new Uint8Array(await file.slice(directoryOffset, directoryOffset + directorySize).arrayBuffer());
    const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength), files = [], warnings = [];
    let offset = 0, total = 0, processed = 0;
    for (let n = 0; n < count; n++) {
      if (offset + 46 > directory.length || view.getUint32(offset, true) !== 0x02014b50) { warnings.push("Stopped at a malformed ZIP directory entry."); break; }
      const flags = view.getUint16(offset + 8, true), method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true), uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true), extraLength = view.getUint16(offset + 30, true), commentLength = view.getUint16(offset + 32, true), localOffset = view.getUint32(offset + 42, true);
      const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
      if (entryEnd > directory.length) { warnings.push("Stopped at a truncated ZIP directory entry."); break; }
      const name = text(directory.subarray(offset + 46, offset + 46 + nameLength)); offset = entryEnd;
      if (name.endsWith("/") || !categoryFor(name)) continue;
      const isJson = /\.json$/i.test(name);
      if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES && (!isJson || uncompressedSize > MAX_JSON_STREAM_BYTES)) { warnings.push(`Skipped large non-streamable file (${(uncompressedSize / 1048576).toFixed(1)} MB): ${name}`); continue; }
      if (total + uncompressedSize > MAX_UNCOMPRESSED_BYTES) { warnings.push("Stopped reading relevant files at the 512 MB expanded-data limit."); break; }
      total += uncompressedSize;
      if ((flags & 1) !== 0) { warnings.push(`Skipped encrypted file: ${name}`); continue; }
      if (method !== 0 && method !== 8) { warnings.push(`Skipped unsupported compression for: ${name}`); continue; }
      const localHeader = new Uint8Array(await file.slice(localOffset, localOffset + 30).arrayBuffer());
      if (localHeader.byteLength < 30 || new DataView(localHeader.buffer, localHeader.byteOffset, localHeader.byteLength).getUint32(0, true) !== 0x04034b50) { warnings.push(`Skipped invalid local header: ${name}`); continue; }
      const localView = new DataView(localHeader.buffer, localHeader.byteOffset, localHeader.byteLength);
      const dataStart = localOffset + 30 + localView.getUint16(26, true) + localView.getUint16(28, true);
      if (dataStart + compressedSize > file.size) { warnings.push(`Skipped truncated file: ${name}`); continue; }
      try {
        if (typeof file.slice(localOffset, localOffset + 30).stream !== "function") throw new Error("Streaming file reads are not available in this Safari version.");
        let stream = file.slice(dataStart, dataStart + compressedSize).stream();
        if (method === 8) {
          if (typeof DecompressionStream === "undefined") throw new Error("This Safari version cannot decompress ZIP entries; extract the ZIP and select the JSON files instead.");
          try { stream = stream.pipeThrough(new DecompressionStream("deflate-raw")); }
          catch { throw new Error("This Safari version does not support raw ZIP deflate; extract the ZIP and select the JSON files instead."); }
        }
        if (isJson && onFile) {
          await onFile({ name, contentStream: stream });
          processed++;
          continue;
        }
        const reader = stream.getReader(), chunks = []; let size = 0;
        while (true) {
          const part = await reader.read(); if (part.done) break;
          size += part.value.byteLength;
          if (size > uncompressedSize || size > MAX_ENTRY_UNCOMPRESSED_BYTES) { await reader.cancel(); throw new Error("Expanded non-JSON file exceeds the per-file safety limit."); }
          chunks.push(part.value);
        }
        const content = new Uint8Array(size); let cursor = 0;
        for (const chunk of chunks) { content.set(chunk, cursor); cursor += chunk.byteLength; }
        if (uncompressedSize && content.byteLength !== uncompressedSize) { warnings.push(`Skipped size-mismatched file: ${name}`); continue; }
        const entry = { name, content: text(content) };
        if (onFile) await onFile(entry); else files.push(entry);
        processed++;
      } catch (error) { warnings.push(`Could not read ${name}: ${error?.message || "invalid data"}`); }
    }
    if (processed === 0 && warnings.length) throw new Error(`No readable YouTube Takeout files were found. ${warnings.slice(0, 2).join(" ")}`);
    if (!onFile) files.warnings = warnings;
    return warnings;
  }
  async function forEachJsonArrayRecord(source, onRecord) {
    let index = source.charCodeAt(0) === 0xfeff ? 1 : 0;
    while (/\s/.test(source[index] || "")) index++;
    if (source[index] !== "[") return false;
    let depth = 0, inString = false, escaped = false, record = "", parsedAny = false;
    for (index++; index < source.length; index++) {
      const ch = source[index];
      if (depth === 0) {
        if (ch === "{") { depth = 1; record = "{"; inString = false; escaped = false; }
        else if (ch === "]") return true;
        continue;
      }
      record += ch;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          const value = JSON.parse(record);
          if (await onRecord(value) === false) return true;
          parsedAny = true;
          if (parsedAny % 500 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        } catch { /* skip an invalid row while continuing the rest of the Takeout export */ }
        record = "";
      }
    }
    return parsedAny;
  }
  async function parseGoogleTakeout(input) {
    const data = { history: [], channels: [], comments: [], liveChats: [], music: [], likes: [], later: [], searches: [], playables: [], playlists: [], shopping: [], supportIssues: [], creatorDemographics: [], children: [], videoMetadata: [], videos: [] };
    const counts = {}, warnings = [], playlistByName = new Map(); let filesRead = 0, filteredOldHistory = 0;
    const currentYear = new Date().getFullYear();
    const push = (key, value) => {
      const limit = key === "comments" ? MAX_IMPORTED_COMMENTS : MAX_RECORDS_PER_CATEGORY;
      if (!data[key]) return;
      if (key === "history" || key === "searches") {
        data[key].push(value);
        if (data[key].length > limit * 2) data[key].sort((a, b) => (b.lastWatched || b.at || 0) - (a.lastWatched || a.at || 0)).length = limit;
      } else if (data[key].length < limit) data[key].push(value);
    };
    const processRecord = (category, row) => {
      if (!row || typeof row !== "object") return false;
      if (category === "history" || category === "children") {
        const watchedAt = timestampOf(row);
        if (watchedAt && new Date(watchedAt).getFullYear() !== currentYear) { filteredOldHistory++; return false; }
      }
      if (category === "channels") {
        const channelId = String(findValue(row, ["channelid", "channel_id", "id"]) || "").trim();
        const title = String(findValue(row, ["channeltitle", "channel", "title", "name"]) || "").trim();
        if (channelId || title) push("channels", { channelId, title, url: String(findValue(row, ["channelurl", "url", "link"]) || "") });
        return true;
      }
      const video = videoRecord(row);
      if (video) {
        if (["history", "music", "children", "playables", "likes", "later"].includes(category)) push(category, video);
        else if (category === "comments") {
          const body = String(findValue(row, ["comment", "text", "content"]) || "").trim();
          if (body) push("comments", { video, text: body.slice(0, 4000), at: timestampOf(row) });
        } else if (category === "liveChats") {
          const message = String(findValue(row, ["message", "text", "content"]) || "").trim();
          if (message) push("liveChats", { video, text: message.slice(0, 1000), at: timestampOf(row) });
        } else if (category === "playlists") {
          const name = String(findValue(row, ["playlisttitle", "playlistname", "playlist"]) || "Imported playlist").trim();
          let playlist = playlistByName.get(name.toLowerCase());
          if (!playlist && data.playlists.length < MAX_RECORDS_PER_CATEGORY) { playlist = { name, videos: [] }; data.playlists.push(playlist); playlistByName.set(name.toLowerCase(), playlist); }
          if (playlist && playlist.videos.length < MAX_RECORDS_PER_CATEGORY) playlist.videos.push(video);
        } else if (["videos", "videoMetadata"].includes(category)) push(category, video);
      } else if (category === "playlists") {
        const name = String(findValue(row, ["playlisttitle", "playlistname", "playlist", "title"]) || "Imported playlist").trim();
        const key = name.toLowerCase();
        if (!playlistByName.has(key) && data.playlists.length < MAX_RECORDS_PER_CATEGORY) {
          const playlist = { name, videos: [] }; data.playlists.push(playlist); playlistByName.set(key, playlist);
        }
      } else if (category === "comments") {
        const body = String(findValue(row, ["comment", "text", "content"]) || "").trim(); if (body) push("comments", { video: null, text: body.slice(0, 4000), at: timestampOf(row) });
      } else if (category === "liveChats") {
        const message = String(findValue(row, ["message", "text", "content"]) || "").trim(); if (message) push("liveChats", { video: null, text: message.slice(0, 1000), at: timestampOf(row) });
      } else if (category === "searches") {
        const query = String(findValue(row, ["query", "searchquery", "title", "text"]) || "").trim(); if (query) push("searches", { query: query.slice(0, 200), at: timestampOf(row) });
      } else push(category, { category, at: timestampOf(row) });
      return true;
    };
    const processFile = async file => {
      filesRead++;
      const category = categoryFor(file.name); if (!category) return;
      let records = 0;
      if (file.contentStream) {
        try {
          const result = await scanJsonArrayStream(file.contentStream, row => {
            if (records >= MAX_RECORDS_PER_CATEGORY && category !== "history" && category !== "searches") return false;
            if (processRecord(category, row) !== false) records++;
            return records < MAX_RECORDS_PER_CATEGORY || category === "history" || category === "searches";
          });
          if (!result.parsed) warnings.push(`Could not incrementally parse ${file.name}; its JSON root must be an array.`);
        } catch (error) { warnings.push(`Could not stream ${file.name}: ${error?.message || "invalid JSON"}`); }
      } else if (/\.csv$/i.test(file.name)) {
        try { for (const row of parseCsv(file.content)) { if (processRecord(category, row) !== false) records++; } }
        catch (error) { warnings.push(`Could not parse ${file.name}: ${error?.message || "invalid CSV"}`); }
      } else if (/\.html?$/i.test(file.name)) {
        try { for (const row of parseHtmlRecords(file.content)) { if (processRecord(category, row) !== false) records++; } }
        catch (error) { warnings.push(`Could not parse ${file.name}: ${error?.message || "invalid HTML"}`); }
      } else {
        let parsedArray = false;
        try { parsedArray = await forEachJsonArrayRecord(file.content, row => { if (records >= MAX_RECORDS_PER_CATEGORY && category !== "history" && category !== "searches") return false; if (processRecord(category, row) !== false) records++; return records < MAX_RECORDS_PER_CATEGORY || category === "history" || category === "searches"; }); }
        catch (error) { warnings.push(`Could not parse rows in ${file.name}: ${error?.message || "invalid JSON"}`); }
        if (!parsedArray) {
          try { for (const row of flattenRecords(JSON.parse(file.content))) { if (records >= MAX_RECORDS_PER_CATEGORY && category !== "history" && category !== "searches") break; if (processRecord(category, row) !== false) records++; } }
          catch (error) { warnings.push(`Could not parse ${file.name}: ${error?.message || "invalid JSON"}`); }
        }
      }
      counts[category] = (counts[category] || 0) + records;
    };
    if (Array.isArray(input)) {
      for (const file of input) {
        try {
          const sourceFile = typeof file?.text === "function" ? file : file?.file;
          const name = file?.name || sourceFile?.name || "";
          if (String(name).toLowerCase().endsWith(".zip")) {
            const archiveWarnings = await unzip(sourceFile || file, processFile);
            warnings.push(...archiveWarnings);
            continue;
          }
          const isJson = /\.json$/i.test(name);
          if (sourceFile && Number(sourceFile.size) > MAX_ENTRY_UNCOMPRESSED_BYTES && (!isJson || Number(sourceFile.size) > MAX_JSON_STREAM_BYTES)) { warnings.push(`Skipped oversized selected file (${(sourceFile.size / 1048576).toFixed(1)} MB): ${name}`); continue; }
          let entry = file;
          if (sourceFile && isJson && Number(sourceFile.size) > MAX_ENTRY_UNCOMPRESSED_BYTES && typeof sourceFile.stream === "function") entry = { name, contentStream: sourceFile.stream() };
          else if (typeof file?.text === "function") entry = { name, content: await file.text() };
          else if (file?.file && typeof file.file.text === "function") entry = { name, content: await file.file.text() };
          if (entry?.content != null || entry?.contentStream) await processFile(entry);
        } catch (error) { warnings.push(`Could not read ${file?.name || "selected file"}: ${error?.message || "read failed"}`); }
      }
    } else if (String(input?.name || "").toLowerCase().endsWith(".zip")) {
      const archiveWarnings = await unzip(input, processFile);
      warnings.push(...archiveWarnings);
    } else {
      const name = input?.name || "takeout.json", isJson = /\.json$/i.test(name);
      if (Number(input?.size) > MAX_ENTRY_UNCOMPRESSED_BYTES && (!isJson || Number(input?.size) > MAX_JSON_STREAM_BYTES)) throw new Error(`Selected file exceeds the safe per-file limit. Select a ZIP or smaller files; large JSON arrays can be streamed up to ${(MAX_JSON_STREAM_BYTES / 1048576).toFixed(0)} MB.`);
      try {
        if (isJson && Number(input?.size) > MAX_ENTRY_UNCOMPRESSED_BYTES && typeof input.stream === "function") await processFile({ name, contentStream: input.stream() });
        else await processFile({ name, content: await input.text() });
      } catch (error) { throw new Error(`Could not read the selected Takeout file: ${error?.message || "file read failed"}`); }
    }
    for (const key of ["history", "searches"]) {
      data[key].sort((a, b) => (b.lastWatched || b.at || 0) - (a.lastWatched || a.at || 0));
      if (data[key].length > MAX_RECORDS_PER_CATEGORY) data[key].length = MAX_RECORDS_PER_CATEGORY;
      if ((counts[key] || 0) > MAX_RECORDS_PER_CATEGORY) warnings.push(`Kept the ${MAX_RECORDS_PER_CATEGORY.toLocaleString()} most recent ${key === "history" ? "watch-history entries" : "search-history entries"}.`);
      counts[key] = Math.min(counts[key] || 0, MAX_RECORDS_PER_CATEGORY);
    }
    if (filteredOldHistory) warnings.push(`Ignored ${filteredOldHistory} watch-history entries older than ${currentYear}.`);
    const videosFound = ["history", "children", "music", "likes", "later", "playables", "videos", "videoMetadata"].reduce((sum, key) => sum + data[key].length, 0);
    return { data, report: { filesRead, categoryCounts: counts, videosFound, warnings, importedAt: Date.now() } };
  }
  return { parseCsv, parseHtmlRecords, categoryFor, videoRecord, parseGoogleTakeout, MAX_ARCHIVE_BYTES, MAX_UNCOMPRESSED_BYTES };
});
