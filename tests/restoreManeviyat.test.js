'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../maneviyat');
const { createReadingSync } = require('../readingSync');

function matches(doc, filter) {
  return Object.entries(filter).every(([field, cond]) => {
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$in' in cond) return cond.$in.includes(doc[field]);
      if ('$exists' in cond) return (doc[field] !== undefined) === cond.$exists;
    }
    return doc[field] === cond;
  });
}

function fakeDb(seed) {
  const data = {};
  const coll = name => {
    data[name] = data[name] || [];
    const rows = data[name];
    return {
      rows,
      find(filter = {}) {
        let out = rows.filter(row => matches(row, filter));
        const cursor = { limit(n) { out = out.slice(0, n); return cursor; }, async toArray() { return out.slice(); } };
        return cursor;
      },
      async findOne(filter) { return rows.find(row => matches(row, filter)) || null; },
      async updateOne(filter, update, options = {}) {
        const found = rows.find(row => matches(row, filter));
        if (found) { Object.assign(found, update.$set || {}); return { upsertedCount: 0, modifiedCount: 1 }; }
        if (options.upsert) { rows.push({ ...filter, ...(update.$setOnInsert || {}), ...(update.$set || {}) }); return { upsertedCount: 1 }; }
        return { upsertedCount: 0, modifiedCount: 0 };
      }
    };
  };
  for (const [name, rows] of Object.entries(seed)) coll(name).rows.push(...rows);
  return { collection: coll, data };
}

const [risalePart, digerPart] = m.POLL_PARTS;
const G = 'rg1';

function setup() {
  const db = fakeDb({
    polls: [
      { pollId: 'p1', readingGroupId: G, groupId: 'wa', configKey: 'k', pollMode: 'maneviyat', title: 'Ofis · 📖 Risale', createdAt: new Date('2026-12-09T05:00:00Z'), options: risalePart.options },
      { pollId: 'p2', readingGroupId: G, groupId: 'wa', configKey: 'k', pollMode: 'maneviyat', title: 'Ofis · 📗 Kuran', createdAt: new Date('2026-12-09T05:00:00Z'), options: digerPart.options },
      { pollId: 'x', readingGroupId: G, groupId: 'wa', configKey: 'k', title: 'Normal', options: ['Okudum'] }
    ],
    poll_votes: [
      { pollId: 'p1', configKey: 'k', voterPhone: '905551112233', selectedOptions: ['📖 Risale 15 sayfa'], updatedAt: '2026-12-09 09:00:00' },
      { pollId: 'p2', configKey: 'k', voterPhone: '905551112233', selectedOptions: ['📗 Kuran 1 sayfa', '🤲 Cevşen 10 Bab'], updatedAt: '2026-12-09 09:01:00' },
      // Ali'nin kaydı sitede duruyor (elle düzeltilmiş) → dokunulmamalı
      { pollId: 'p1', configKey: 'k', voterPhone: '905554445566', selectedOptions: ['📖 Risale 5 sayfa'], updatedAt: '2026-12-09 09:02:00' },
      // Önce oy verip sonra geri çeken → kayıt yok
      { pollId: 'p1', configKey: 'k', voterPhone: '905557778899', selectedOptions: [], updatedAt: '2026-12-09 09:03:00' },
      // Bozuk (Unknown) oy
      { pollId: 'p2', configKey: 'k', voterPhone: '905557778899', selectedOptions: ['Unknown'], updatedAt: '2026-12-09 09:04:00' },
      // Sitede olmayan kişi
      { pollId: 'p1', configKey: 'k', voterPhone: '905550000000', pushName: 'Yabancı', selectedOptions: ['📖 Risale 10 sayfa'], updatedAt: '2026-12-09 09:05:00' }
    ],
    usergroups: [{ groupId: G }],
    [`users_${G}`]: [
      { _id: 'u1', name: 'Süha', phone: '905551112233' },
      { _id: 'u2', name: 'Ali', phone: '905554445566' },
      { _id: 'u3', name: 'Veli', phone: '905557778899' }
    ],
    [`readingstatuses_${G}`]: [
      { userId: 'u2', date: '2026-12-09', status: 'okudum', amount: 15, quranPages: 1, cevsenBab: 10 }
    ]
  });
  const sync = createReadingSync({ db, getScope: async () => ({}) });
  return { db, sync };
}

test('önizleme hiçbir şey yazmaz; yalnızca eksik kaydı listeler', async () => {
  const { db, sync } = setup();
  const result = await sync.restoreMissingManeviyatReadings({ readingGroupId: G, groupId: 'wa', configKey: 'k' });
  assert.equal(result.success, true);
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.restored.map(r => [r.name, r.date]), [['Süha', '2026-12-09']]);
  assert.equal(result.skippedExisting, 1);
  assert.deepEqual(result.unmatched, ['Yabancı']);
  assert.equal(result.unreadable, 1);
  assert.equal(db.data[`readingstatuses_${G}`].length, 1);
});

test('geri yükleme iki anketi tek kayıtta birleştirir ve var olan kayda dokunmaz', async () => {
  const { db, sync } = setup();
  const result = await sync.restoreMissingManeviyatReadings({ readingGroupId: G, groupId: 'wa', configKey: 'k', dryRun: false });
  assert.equal(result.restored.length, 1);
  const rows = db.data[`readingstatuses_${G}`];
  assert.equal(rows.length, 2);
  const suha = rows.find(r => r.userId === 'u1');
  assert.deepEqual([suha.status, suha.amount, suha.quranPages, suha.cevsenBab, suha.tesbihatVakit, suha.targetMet],
    ['okudum', 15, 1, 10, undefined, true]);
  const ali = rows.find(r => r.userId === 'u2');
  assert.equal(ali.amount, 15); // elle girilen değer korunur
  // İkinci çalıştırma hiçbir şey eklemez
  const again = await sync.restoreMissingManeviyatReadings({ readingGroupId: G, groupId: 'wa', configKey: 'k', dryRun: false });
  assert.equal(again.restored.length, 0);
  assert.equal(rows.length, 2);
});

test('tarih aralığı dışındaki oylar atlanır', async () => {
  const { sync } = setup();
  const result = await sync.restoreMissingManeviyatReadings({ readingGroupId: G, configKey: 'k', fromDate: '2026-12-10' });
  assert.equal(result.restored.length, 0);
});
