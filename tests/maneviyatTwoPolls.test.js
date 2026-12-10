'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../maneviyat');
const { createReadingSync } = require('../readingSync');

function fakeStatuses() {
  const docs = new Map();
  const key = ({ userId, date }) => `${userId}|${date}`;
  return {
    docs,
    async findOne(filter) { return docs.get(key(filter)) || null; },
    async findOneAndUpdate(filter, update) {
      const doc = { ...(docs.get(key(filter)) || {}) };
      Object.assign(doc, update.$set || {});
      for (const field of Object.keys(update.$unset || {})) delete doc[field];
      docs.set(key(filter), doc);
      return doc;
    },
    async findOneAndDelete(filter) { const doc = docs.get(key(filter)); docs.delete(key(filter)); return doc; }
  };
}

const sync = createReadingSync({ db: { collection: () => ({}) } });
const { upsertPollReading, removePollReading } = sync._internal;
const [risalePart, digerPart] = m.POLL_PARTS;
const risalePoll = { pollMode: 'maneviyat', options: risalePart.options };
const digerPoll = { pollMode: 'maneviyat', options: digerPart.options };
const day = '2026-12-11';

test('günlük iki anket: Risale 5–15 tek seçim (11), diğer anket 8 seçenek', () => {
  assert.equal(risalePart.options.length, 11);
  assert.equal(risalePart.selectableCount, 1);
  assert.equal(risalePart.options[0], '📖 Risale 5 sayfa');
  assert.equal(risalePart.options[10], '📖 Risale 15 sayfa');
  assert.equal(digerPart.options.length, 8);
  assert.equal(digerPart.selectableCount, 0);
});

test('iki anketin oyları aynı günlük kayda birleşir, biri diğerini ezmez', async () => {
  const rs = fakeStatuses();
  await upsertPollReading(risalePoll, rs, 'u1', day, ['📖 Risale 12 sayfa']);
  await upsertPollReading(digerPoll, rs, 'u1', day, ['📗 Kuran 1 sayfa', '🤲 Cevşen 10 Bab', '📿 Tesbihat 5 vakit']);
  let doc = rs.docs.get(`u1|${day}`);
  assert.deepEqual([doc.amount, doc.quranPages, doc.cevsenBab, doc.tesbihatVakit, doc.targetMet], [12, 1, 10, 5, false]);
  // Risale oyunu 15'e değiştirir → hedef tamam, diğerleri korunur
  await upsertPollReading(risalePoll, rs, 'u1', day, ['📖 Risale 15 sayfa']);
  doc = rs.docs.get(`u1|${day}`);
  assert.deepEqual([doc.amount, doc.quranPages, doc.cevsenBab, doc.tesbihatVakit, doc.targetMet], [15, 1, 10, 5, true]);
  assert.equal(m.dailyPoints(doc, day), 30);
});

test('bir anketteki oy geri çekilince yalnızca o anketin değerleri silinir', async () => {
  const rs = fakeStatuses();
  await upsertPollReading(risalePoll, rs, 'u1', day, ['📖 Risale 15 sayfa']);
  await upsertPollReading(digerPoll, rs, 'u1', day, ['🤲 Cevşen 5 Bab', '📿 Tesbihat 3 vakit']);
  await removePollReading(risalePoll, rs, 'u1', day);
  let doc = rs.docs.get(`u1|${day}`);
  assert.equal(doc.amount, undefined);
  assert.deepEqual([doc.cevsenBab, doc.tesbihatVakit, doc.status], [5, 3, 'okudum']);
  // Diğer anket de geri çekilince hiçbir değer kalmaz → kayıt silinir
  await removePollReading(digerPoll, rs, 'u1', day);
  assert.equal(rs.docs.has(`u1|${day}`), false);
});

test('Kuran muafiyeti olan üye: Kuran işaretlemese de hedef tamam', async () => {
  const rs = fakeStatuses();
  const onur = { _id: 'u2', quranExempt: true };
  await upsertPollReading(risalePoll, rs, 'u2', day, ['📖 Risale 15 sayfa'], onur);
  await upsertPollReading(digerPoll, rs, 'u2', day, ['🤲 Cevşen 10 Bab', '📿 Tesbihat 5 vakit'], onur);
  const doc = rs.docs.get(`u2|${day}`);
  assert.equal(doc.targetMet, true);
  assert.equal(m.dailyPoints(doc, day, onur), 30);
});
