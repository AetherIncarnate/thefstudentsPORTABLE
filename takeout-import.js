/* Google Takeout YouTube importer. Parses local ZIP/JSON/CSV only; never uploads archive contents. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PortableTakeoutImport = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const MAX_ARCHIVE_BYTES = 250 * 1024 * 1024;
  const MAX_UNCOMPRESSED_BYTES = 350 * 1024 * 1024;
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
    if (/child|family/.test(p)) return "children";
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
    const title = String(findValue(row, ["title", "videotitle", "name"]) || "").replace(/^Watched\s+/i, "").trim();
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
  async function unzip(file) {
    if (file.size > MAX_ARCHIVE_BYTES) throw new Error("Takeout ZIP exceeds the 250 MB import limit.");
    const bytes = new Uint8Array(await file.arrayBuffer()), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("This ZIP archive has no readable central directory.");
    const count = view.getUint16(eocd + 10, true), directorySize = view.getUint32(eocd + 12, true);
    let offset = view.getUint32(eocd + 16, true); if (count > MAX_ENTRIES || directorySize > bytes.length) throw new Error("Takeout ZIP contains too many files.");
    const files = []; let total = 0;
    for (let n = 0; n < count; n++) {
      if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("Invalid ZIP directory entry.");
      const method = view.getUint16(offset + 10, true), compressedSize = view.getUint32(offset + 20, true), uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true), extraLength = view.getUint16(offset + 30, true), commentLength = view.getUint16(offset + 32, true), localOffset = view.getUint32(offset + 42, true);
      const name = text(bytes.subarray(offset + 46, offset + 46 + nameLength)); offset += 46 + nameLength + extraLength + commentLength;
      if (name.endsWith("/")) continue;
      total += uncompressedSize; if (total > MAX_UNCOMPRESSED_BYTES) throw new Error("Uncompressed Takeout data exceeds the 350 MB safety limit.");
      if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
      const localName = view.getUint16(localOffset + 26, true), localExtra = view.getUint16(localOffset + 28, true), dataStart = localOffset + 30 + localName + localExtra;
      const compressed = bytes.subarray(dataStart, dataStart + compressedSize); let content;
      if (method === 0) content = compressed;
      else if (method === 8 && typeof DecompressionStream !== "undefined") {
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        const reader = stream.getReader(), chunks = []; let size = 0;
        const remainingLimit = MAX_UNCOMPRESSED_BYTES - Math.max(0, total - uncompressedSize);
        while (true) {
          const part = await reader.read(); if (part.done) break;
          size += part.value.byteLength;
          if (size > remainingLimit) { await reader.cancel(); throw new Error("Takeout ZIP expands beyond the 350 MB safety limit."); }
          chunks.push(part.value);
        }
        content = new Uint8Array(size); let cursor = 0;
        for (const chunk of chunks) { content.set(chunk, cursor); cursor += chunk.byteLength; }
      } else if (method === 8) throw new Error("This browser cannot decompress Takeout ZIP files. Import the extracted JSON or CSV files instead.");
      else continue;
      if (uncompressedSize && content.byteLength !== uncompressedSize) continue;
      files.push({ name, content: text(content) });
    }
    return files;
  }
  async function parseGoogleTakeout(input) {
    const files = Array.isArray(input) ? input : String(input?.name || "").toLowerCase().endsWith(".zip") ? await unzip(input) : [{ name: input?.name || "takeout.json", content: await input.text() }];
    const data = { history: [], channels: [], comments: [], liveChats: [], music: [], playables: [], playlists: [], shopping: [], supportIssues: [], creatorDemographics: [], children: [], videoMetadata: [], videos: [] };
    const counts = {}, importedVideos = new Map();
    for (const file of files) {
      const category = categoryFor(file.name); if (!category) continue;
      let records;
      try { records = /\.csv$/i.test(file.name) ? parseCsv(file.content) : /\.html?$/i.test(file.name) ? parseHtmlRecords(file.content) : flattenRecords(JSON.parse(file.content)); }
      catch { continue; }
      counts[category] = (counts[category] || 0) + records.length;
      for (const row of records) {
        if (category === "channels") {
          const channelId = String(findValue(row, ["channelid", "channel_id", "id"]) || "").trim();
          const title = String(findValue(row, ["channeltitle", "channel", "title", "name"]) || "").trim();
          if (channelId || title) data.channels.push({ channelId, title, url: String(findValue(row, ["channelurl", "url", "link"]) || "") });
          continue;
        }
        const video = videoRecord(row);
        if (video) {
          importedVideos.set(video.id, { ...(importedVideos.get(video.id) || {}), ...video });
          if (["history", "music", "children", "playables"].includes(category)) data[category].push(video);
          else if (category === "comments") {
            const body = String(findValue(row, ["comment", "text", "content"]) || "").trim();
            if (body) data.comments.push({ video, text: body.slice(0, 4000), at: timestampOf(row) });
          } else if (category === "liveChats") {
            const message = String(findValue(row, ["message", "text", "content"]) || "").trim();
            if (message) data.liveChats.push({ video, text: message.slice(0, 1000), at: timestampOf(row) });
          } else if (category === "playlists") {
            const name = String(findValue(row, ["playlisttitle", "playlistname", "playlist"]) || "Imported playlist").trim();
            let playlist = data.playlists.find(item => item.name.toLowerCase() === name.toLowerCase());
            if (!playlist) { playlist = { name, videos: [] }; data.playlists.push(playlist); }
            playlist.videos.push(video);
          } else if (["videos", "videoMetadata"].includes(category)) data[category].push(video);
        } else if (category === "playlists") {
          const name = String(findValue(row, ["playlisttitle", "playlistname", "playlist", "title"]) || "Imported playlist").trim();
          const key = name.toLowerCase(); let playlist = data.playlists.find(item => item.name.toLowerCase() === key && !item.videos);
          if (!playlist) { playlist = { name, videos: [] }; data.playlists.push(playlist); }
        } else if (category === "comments") {
          const body = String(findValue(row, ["comment", "text", "content"]) || "").trim(); if (body) data.comments.push({ video, text: body.slice(0, 4000), at: timestampOf(row) });
        } else if (category === "liveChats") {
          const message = String(findValue(row, ["message", "text", "content"]) || "").trim(); if (message) data.liveChats.push({ video, text: message.slice(0, 1000), at: timestampOf(row) });
        } else data[category].push({ category, at: timestampOf(row) });
      }
    }
    data.videos = [...importedVideos.values()];
    for (const category of Object.keys(data)) data[category] = data[category].slice(0, 50000);
    return { data, report: { filesRead: files.length, categoryCounts: counts, videosFound: data.videos.length, importedAt: Date.now() } };
  }
  return { parseCsv, parseHtmlRecords, categoryFor, videoRecord, parseGoogleTakeout, MAX_ARCHIVE_BYTES, MAX_UNCOMPRESSED_BYTES };
});
