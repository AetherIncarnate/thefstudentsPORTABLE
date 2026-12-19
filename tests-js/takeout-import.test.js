const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsv, categoryFor, videoRecord, parseGoogleTakeout } = require('../takeout-import.js');

test('classifies requested Takeout export families', () => {
  const cases = {
    'YouTube and YouTube Music/history/watch-history.json': 'history',
    'YouTube/search-history/search-history.json': 'searches',
    'YouTube/likes/liked-videos.json': 'likes',
    'YouTube/watch-later/watch-later.json': 'later',
    'YouTube/subscriptions/subscriptions.csv': 'channels',
    'YouTube/comments/comments.csv': 'comments',
    'YouTube/live chat/live-chat.json': 'liveChats',
    'YouTube Music/library/music-library-songs.json': 'music',
    'YouTube/playables/games.json': 'playables',
    'YouTube/playlists/playlistItems.csv': 'playlists',
    'YouTube/shopping/orders.json': 'shopping',
    'YouTube/support/issues.json': 'supportIssues',
    'YouTube/creator-demographics/audience.json': 'creatorDemographics',
    'YouTube/children/watch-history.json': 'children',
    'YouTube/video metadata/metadata.json': 'videoMetadata',
    'YouTube/videos/videos.json': 'videos'
  };
  for (const [path, expected] of Object.entries(cases)) assert.equal(categoryFor(path), expected);
});

test('parses quoted Takeout CSV and extracts YouTube video IDs from watch URLs', () => {
  const rows = parseCsv('Channel Id,Channel Title\nUC123,\"Creator, One\"\n');
  assert.equal(rows[0]['Channel Title'], 'Creator, One');
  const row = videoRecord({ title: 'Watched Interesting title', titleUrl: 'https://www.youtube.com/watch?v=abcdefghijk', time: '2024-05-01T12:30:00Z' });
  assert.deepEqual([row.id, row.title, row.at], ['abcdefghijk', 'Interesting title', Date.parse('2024-05-01T12:30:00Z')]);
});

test('imports Google Takeout watch-history HTML exports', async () => {
  const html = `<!doctype html><div class="content-cell">Watched <a href="https://www.youtube.com/watch?v=abcdefghijk">A &amp; B: Night Sky</a><br/>From <a href="https://www.youtube.com/channel/UCcreator">Sky &amp; Space</a><br/>Dec 1, ${new Date().getFullYear()}, 8:15:00 PM UTC</div>`;
  const { parseHtmlRecords } = require('../takeout-import.js');
  const rows = parseHtmlRecords(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'abcdefghijk');
  assert.equal(rows[0].title, 'A & B: Night Sky');
  assert.equal(rows[0].channel, 'Sky & Space');
  const parsed = await parseGoogleTakeout([{ name: 'YouTube/history/watch-history.html', content: html }]);
  assert.equal(parsed.data.history[0].id, 'abcdefghijk');
});

test('reads a compressed Takeout ZIP fully locally', async () => {
  const zlib = require('node:zlib');
  const name = Buffer.from('YouTube/history/watch-history.json');
  const payload = Buffer.from(JSON.stringify([{ title: 'Watched Space', titleUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }]));
  const compressed = zlib.deflateRawSync(payload);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(payload.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(payload.length, 24); central.writeUInt16LE(name.length, 28);
  const directory = Buffer.concat([central, name]); central.writeUInt32LE(local.length + name.length + compressed.length, 42);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(local.length + name.length + compressed.length, 16);
  const zip = Buffer.concat([local, name, compressed, directory, end]);
  const parsed = await parseGoogleTakeout([
    { name: 'takeout.zip', size: zip.length, slice: (start, end) => new Blob([zip.subarray(start, end)]) },
    { name: 'YouTube/history/watch-history.json', content: JSON.stringify([{ title: 'Watched another video', videoId: 'bcdefghijkl' }]) }
  ]);
  assert.deepEqual(parsed.data.history.map(row => row.id), ['abcdefghijk', 'bcdefghijkl']);
  assert.deepEqual(parsed.data.history.map(row => row.title), ['Space', 'another video']);
});

test('keeps only current-year watch history while retaining other Takeout records', async () => {
  const year = new Date().getFullYear();
  const rows = [
    { title: 'Watched this year', titleUrl: 'https://www.youtube.com/watch?v=abcdefghijk', time: `${year}-02-04T10:00:00Z` },
    { title: 'Watched last year', titleUrl: 'https://www.youtube.com/watch?v=bcdefghijkl', time: `${year - 1}-12-20T10:00:00Z` }
  ];
  const parsed = await parseGoogleTakeout([{ name: 'YouTube/history/watch-history.json', content: JSON.stringify(rows) }]);
  assert.deepEqual(parsed.data.history.map(row => row.id), ['abcdefghijk']);
  assert.equal(parsed.report.categoryCounts.history, 1);
});

test('trims watch and search history to the most recent records', async () => {
  const year = new Date().getFullYear();
  const history = Array.from({ length: 10005 }, (_, i) => ({ title: `Watched ${i}`, videoId: `vid${String(i).padStart(8, '0')}`, time: new Date(Date.UTC(year, 0, 1) + i * 60000).toISOString() }));
  const searches = Array.from({ length: 10005 }, (_, i) => ({ query: `query ${i}`, time: new Date(Date.UTC(year, 0, 1) + i * 60000).toISOString() }));
  const parsed = await parseGoogleTakeout([
    { name: 'YouTube/history/watch-history.json', content: JSON.stringify(history) },
    { name: 'YouTube/search-history/search-history.json', content: JSON.stringify(searches) }
  ]);
  assert.equal(parsed.data.history.length, 10000);
  assert.equal(parsed.data.searches.length, 10000);
  assert.match(parsed.data.history[0].title, /10004$/);
  assert.equal(parsed.data.searches[0].query, 'query 10004');
});

test('bounds large history imports and yields between JSON batches', async () => {
  const rows = Array.from({ length: 10200 }, (_, index) => ({
    title: `Watched History video ${index}`,
    titleUrl: `https://www.youtube.com/watch?v=${index.toString(36).padStart(11, 'a')}`
  }));
  const parsed = await parseGoogleTakeout([{ name: 'YouTube/history/watch-history.json', content: JSON.stringify(rows) }]);
  assert.equal(parsed.data.history.length, 10000);
  assert.equal(parsed.report.categoryCounts.history, 10000);
});

test('reports a truncated Takeout ZIP with an actionable error instead of throwing a range crash', async () => {
  await assert.rejects(() => parseGoogleTakeout({ name: 'broken.zip', size: 10, slice: () => new Blob([new Uint8Array(10)]) }), /not a complete ZIP archive/);
});

test('normalizes Takeout history, subscriptions, comments, and playlist videos', async () => {
  const parsed = await parseGoogleTakeout([
    { name: 'YouTube/history/watch-history.json', content: JSON.stringify([{ title: 'Watched Space documentary', titleUrl: 'https://www.youtube.com/watch?v=abcdefghijk', time: `${new Date().getFullYear()}-01-01T00:00:00Z` }]) },
    { name: 'YouTube/subscriptions/subscriptions.csv', content: 'Channel Id,Channel Title\nUCchannel,Space Channel\n' },
    { name: 'YouTube/comments/comments.json', content: JSON.stringify([{ comment: 'Great explanation', videoId: 'abcdefghijk', time: '2024-01-02T00:00:00Z' }]) },
    { name: 'YouTube/playlists/playlistItems.json', content: JSON.stringify([{ playlistTitle: 'Space videos', videoId: 'abcdefghijk', title: 'Space documentary' }]) }
  ]);
  assert.equal(parsed.data.history[0].id, 'abcdefghijk');
  assert.equal(parsed.data.channels[0].channelId, 'UCchannel');
  assert.equal(parsed.data.comments[0].video.id, 'abcdefghijk');
  assert.equal(parsed.data.playlists[0].name, 'Space videos');
  assert.equal(parsed.data.playlists[0].videos[0].id, 'abcdefghijk');
  assert.equal(parsed.report.videosFound, 1);
});
