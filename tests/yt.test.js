'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const yt = require('../youtubeNotifier');

const channel = { id: 'UCb2NNTeDSPr2sFHrI2AwHTQ', name: 'Hisar Kapısı' };
const feed = (entries) => `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">${entries.map(([id, title, date, shorts]) => `
<entry><yt:videoId>${id}</yt:videoId><title>${title}</title>
<link rel="alternate" href="https://www.youtube.com/${shorts ? 'shorts/' + id : 'watch?v=' + id}"/>
<published>${date}</published></entry>`).join('')}</feed>`;

test('kanal listesi ayrıştırılır ve geçersiz kimlikler atlanır', () => {
  assert.deepEqual(yt.parseChannels('UCb2NNTeDSPr2sFHrI2AwHTQ:Hisar Kapısı, hatali:X'), [channel]);
});

test('RSS girdileri ayrıştırılır, HTML karakterleri çözülür', () => {
  const videos = yt.parseFeed(feed([['AAAAAAAAAAA', 'Soru &amp; Cevap', '2026-12-01T10:00:00+00:00', true]]), channel);
  assert.equal(videos.length, 1);
  assert.equal(videos[0].title, 'Soru & Cevap');
  assert.equal(videos[0].isShort, true);
  assert.match(yt.buildVideoMessage(videos[0]), /kısa video[\s\S]*Soru & Cevap[\s\S]*shorts\/AAAAAAAAAAA/);
});

test('sadece yakın zamanda yayınlanan videolar alınır, eskiden yeniye sıralanır', async () => {
  const xml = feed([
    ['BBBBBBBBBBB', 'Yeni', '2026-12-01T11:00:00Z'],
    ['CCCCCCCCCCC', 'Biraz önce', '2026-12-01T09:00:00Z'],
    ['DDDDDDDDDDD', 'Eski', '2026-11-20T09:00:00Z']
  ]);
  const fetchImpl = async () => ({ ok: true, text: async () => xml });
  const videos = await yt.getRecentVideos({ fetchImpl, now: new Date('2026-12-01T12:00:00Z'), channels: [channel] });
  assert.deepEqual(videos.map(v => v.videoId), ['CCCCCCCCCCC', 'BBBBBBBBBBB']);
});

test('aynı video aynı gruba iki kez gönderilmez; hata olursa kayıt geri alınır', async () => {
  const seen = new Set();
  const reserve = async v => (seen.has(v.videoId) ? false : (seen.add(v.videoId), true));
  const release = async v => { seen.delete(v.videoId); };
  const sentTexts = [];
  const videos = yt.parseFeed(feed([['EEEEEEEEEEE', 'Video', '2026-12-01T10:00:00Z']]), channel);

  const first = await yt.notifyGroupAboutVideos({ videos, groupId: 'g@g.us', reserve, release, send: async (g, t) => sentTexts.push(t) });
  const second = await yt.notifyGroupAboutVideos({ videos, groupId: 'g@g.us', reserve, release, send: async (g, t) => sentTexts.push(t) });
  assert.deepEqual(first, ['EEEEEEEEEEE']);
  assert.deepEqual(second, []);
  assert.equal(sentTexts.length, 1);

  seen.clear();
  await assert.rejects(yt.notifyGroupAboutVideos({ videos, groupId: 'g@g.us', reserve, release, send: async () => { throw new Error('ağ'); } }));
  assert.equal(seen.size, 0);
});
