(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PortableTranscript = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function dedupeCues(cues) {
    const sorted = (Array.isArray(cues) ? cues : []).filter(cue => cue && Number.isFinite(Number(cue.start)) && String(cue.text || '').trim())
      .map(cue => ({ ...cue, start: Number(cue.start), end: Number(cue.end) || Number(cue.start) + 4, text: String(cue.text).replace(/\s+/g, ' ').trim() }))
      .sort((a, b) => a.start - b.start);
    const result = [];
    for (const cue of sorted) {
      const previous = result.at(-1);
      const sameText = previous && previous.text.toLocaleLowerCase() === cue.text.toLocaleLowerCase();
      if (sameText && cue.start <= previous.end + 0.35) {
        previous.end = Math.max(previous.end, cue.end);
        continue;
      }
      result.push(cue);
    }
    return result;
  }

  function parseCaptionText(raw) {
    const clean = value => String(value || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
    const seconds = value => value.trim().split(/\s+/)[0].replace(',', '.').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    const cues = String(raw || '').split(/\r?\n\r?\n/).flatMap(block => {
      const lines = block.split(/\r?\n/), index = lines.findIndex(line => line.includes(' --> '));
      if (index < 0) return [];
      const [startRaw, endRaw] = (lines[index] || '').split(' --> ');
      const start = seconds(startRaw || ''), end = seconds(endRaw || ''), text = clean(lines.slice(index + 1).join(' '));
      if (!Number.isFinite(start) || !text) return [];
      return [{ start, end: Number.isFinite(end) && end > start ? end : start + 4, text }];
    });
    return dedupeCues(cues);
  }

  return { dedupeCues, parseCaptionText };
});
