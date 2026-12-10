'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const maneviyat = require('../maneviyat');
const penaltyJob = require('../penaltyJob');

test('her anket WhatsApp sınırını (12) aşmaz ve seçenekler tekil', () => {
  for (const part of maneviyat.POLL_PARTS) {
    assert.ok(part.options.length >= 2 && part.options.length <= 12);
  }
  assert.equal(new Set(maneviyat.POLL_OPTIONS).size, maneviyat.POLL_OPTIONS.length);
});

test('seçimler bölüm bölüm okunur, aynı bölümde en yüksek alınır', () => {
  const parsed = maneviyat.parseSelection(
    ['📖 Risale 5 sayfa', '📖 Risale 15 sayfa', '📗 Kuran 1 sayfa', '🤲 Cevşen 10 Bab', '📿 Tesbihat 3 vakit', '📿 Tesbihat 5 vakit'],
    '2026-12-11'
  );
  assert.deepEqual(
    { risale: parsed.risale, kuran: parsed.kuran, cevsen: parsed.cevsen, tesbihat: parsed.tesbihat, targetMet: parsed.targetMet },
    { risale: 15, kuran: 1, cevsen: 10, tesbihat: 5, targetMet: true }
  );
});

test('eski anket seçenekleri hâlâ okunur', () => {
  const parsed = maneviyat.parseSelection(['📖 Risale 40+ sayfa', '📗 Kuran 3+ sayfa', '🤲 Cevşen 30+ Bab'], '2026-12-10');
  assert.deepEqual([parsed.risale, parsed.kuran, parsed.cevsen, parsed.recognized], [40, 3, 30, 3]);
  assert.equal(parsed.targetMet, true, 'Tesbihat 11 Aralık öncesinde hedefe dahil değil');
});

test('bir bölüm eksikse hedef tamam sayılmaz; Tesbihat 11 Aralık itibarıyla dahil', () => {
  assert.equal(maneviyat.parseSelection(['📖 Risale 15 sayfa', '📗 Kuran 1 sayfa'], '2026-12-10').targetMet, false);
  const full = ['📖 Risale 15 sayfa', '📗 Kuran 1 sayfa', '🤲 Cevşen 10 Bab'];
  assert.equal(maneviyat.parseSelection(full, '2026-12-11').targetMet, false);
  assert.equal(maneviyat.parseSelection([...full, '📿 Tesbihat 5 vakit'], '2026-12-11').targetMet, true);
});

test('Kuran muafiyeti (quranExempt) olan üyede Kuran hedefe dahil değil', () => {
  const selection = ['📖 Risale 15 sayfa', '🤲 Cevşen 10 Bab', '📿 Tesbihat 5 vakit'];
  assert.equal(maneviyat.parseSelection(selection, '2026-12-11').targetMet, false);
  assert.equal(maneviyat.parseSelection(selection, '2026-12-11', { quranExempt: true }).targetMet, true);
});

test('tanınmayan seçenekler yok sayılır', () => {
  const parsed = maneviyat.parseSelection(['20', 'okumadım']);
  assert.equal(parsed.recognized, 0);
});

test('hafta pazartesi başlar', () => {
  assert.equal(maneviyat.weekStart('2026-12-09'), '2026-12-07'); // Çarşamba
  assert.equal(maneviyat.weekStart('2026-12-13'), '2026-12-07'); // Pazar
  assert.equal(maneviyat.weekStart('2026-12-14'), '2026-12-14'); // Pazartesi
});

function statuses(entries) {
  return new Map(entries.map(([date, targetMet]) => [date, { date, status: 'okudum', targetMet }]));
}

test('ilk kaçırmada bildirim yok, 2. kaçırmada WANTED, 3. kaçırmada BUSTED', () => {
  const thresholds = maneviyat.DEFAULT_PENALTY_THRESHOLDS;
  // Pzt eksik, Sal tamam, Çar hiç oy yok
  const week = statuses([['2026-12-07', false], ['2026-12-08', true]]);
  const mon = maneviyat.countWeeklyMisses({ day: '2026-12-07', statusesByDate: week });
  assert.equal(maneviyat.penaltyLevelFor(mon, thresholds), null);
  const wed = maneviyat.countWeeklyMisses({ day: '2026-12-09', statusesByDate: week });
  assert.equal(wed.misses, 2);
  assert.equal(maneviyat.penaltyLevelFor(wed, thresholds), 'WANTED');
  const thu = maneviyat.countWeeklyMisses({ day: '2026-12-10', statusesByDate: week });
  assert.equal(maneviyat.penaltyLevelFor(thu, thresholds), 'BUSTED');
});

test('o gün hedef tamamsa geçmiş kaçırmalar yüzünden bildirim gitmez', () => {
  const week = statuses([['2026-12-07', false], ['2026-12-08', false], ['2026-12-09', true]]);
  const result = maneviyat.countWeeklyMisses({ day: '2026-12-09', statusesByDate: week });
  assert.equal(result.misses, 2);
  assert.equal(maneviyat.penaltyLevelFor(result), null);
});

test('takip başlangıcından ve üyenin eklenmesinden önceki günler sayılmaz', () => {
  const empty = new Map();
  const fromStart = maneviyat.countWeeklyMisses({ day: '2026-12-09', statusesByDate: empty, trackingStartDate: '2026-12-09' });
  assert.equal(fromStart.misses, 1);
  const fromJoin = maneviyat.countWeeklyMisses({ day: '2026-12-09', statusesByDate: empty, userCreatedDay: '2026-12-08' });
  assert.equal(fromJoin.misses, 2);
});

test('elle girilen eski "okudum" kayıtları (targetMet yok) tamam sayılır', () => {
  assert.equal(maneviyat.isStatusComplete({ status: 'okudum' }), true);
  assert.equal(maneviyat.isStatusComplete({ status: 'okumadım' }), false);
});

function fakeDb({ users, readings }) {
  const notices = new Map();
  const collections = {
    'users_ofis': { find: () => ({ toArray: async () => users }) },
    'readingstatuses_ofis': {
      find: ({ date }) => ({ toArray: async () => readings.filter(r => r.date >= date.$gte && r.date <= date.$lte) })
    },
    usergroups: { findOne: async () => ({ groupName: 'Ofis Maneviyat' }) },
    penalty_notices: {
      insertOne: async doc => {
        if (notices.has(doc._id)) { const e = new Error('dup'); e.code = 11000; throw e; }
        notices.set(doc._id, doc);
      },
      updateOne: async ({ _id }, { $set }) => { Object.assign(notices.get(_id), $set); },
      deleteOne: async ({ _id }) => { notices.delete(_id); }
    }
  };
  return { collection: name => collections[name], notices };
}

test('ceza kontrolü görsel gönderir ve aynı gün ikinci kez göndermez', async () => {
  const userId = '6750a0000000000000000001'; // Aralık 2024'te oluşturulmuş gibi
  const db = fakeDb({
    users: [{ _id: userId, name: 'Ahmet', phone: '905551112233' }],
    // Pzt–Cum tam, Cmt–Paz boş → 2 günlük açık → WANTED
    readings: ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'].map(date => ({
      userId, date, status: 'okudum', amount: 15, quranPages: 1, cevsenBab: 10, tesbihatVakit: 5, targetMet: true
    }))
  });
  const sent = [];
  const args = {
    db,
    groupConfig: { readingGroupId: 'ofis', groupId: '123-456@g.us', penaltyStartDate: '2026-12-07' },
    configKey: 'test',
    day: '2026-12-13',
    send: async (groupId, message) => sent.push({ groupId, message }),
    getWhatsAppPhotoUrl: async () => { throw new Error('not-authorized'); },
    siteBaseUrl: null
  };
  const first = await penaltyJob.runDailyPenaltyCheck(args);
  assert.equal(first.sent.length, 1);
  assert.equal(first.sent[0].level, 'WANTED');
  assert.equal(first.sent[0].photoSource, 'silhouette');
  assert.equal(sent.length, 1);
  assert.ok(Buffer.isBuffer(sent[0].message.image));
  assert.match(sent[0].message.caption, /WANTED/);

  const second = await penaltyJob.runDailyPenaltyCheck(args);
  assert.equal(second.sent.length, 0);
  assert.equal(sent.length, 1);

  // Hafta bitmeden (Pazar dışı günler) gerçek gönderim yapılmaz.
  const midWeek = await penaltyJob.runDailyPenaltyCheck({ ...args, day: '2026-12-10' });
  assert.equal(midWeek.skipped, 'week_not_ended');
  assert.equal(sent.length, 1);
});

test('dryRun hiçbir şey göndermez', async () => {
  const userId = '6750a0000000000000000002';
  const db = fakeDb({ users: [{ _id: userId, name: 'Mehmet' }], readings: [] });
  let sends = 0;
  const result = await penaltyJob.runDailyPenaltyCheck({
    db,
    groupConfig: { readingGroupId: 'ofis', groupId: '123-456@g.us', penaltyStartDate: '2026-12-07' },
    configKey: 'test',
    day: '2026-12-08',
    dryRun: true,
    send: async () => { sends += 1; }
  });
  assert.equal(result.sent.length, 1);
  assert.equal(sends, 0);
  assert.equal(db.notices.size, 0);
});

test('deneme görselleri oluşturulur, hiçbir yere gönderilmez, başka bir üyeyi kullanır', async () => {
  const db = fakeDb({
    users: [
      { _id: '6750a0000000000000000011', name: 'Bot Sahibi', phone: '905550000000' },
      { _id: '6750a0000000000000000012', name: 'Baybars', phone: '905551112244' }
    ],
    readings: []
  });
  const result = await penaltyJob.buildPenaltyTestImages({
    db,
    groupConfig: { readingGroupId: 'ofis', groupId: '123-456@g.us' },
    ownPhone: '905550000000',
    getWhatsAppPhotoUrl: async () => { throw new Error('not-authorized'); },
    siteBaseUrl: null
  });
  assert.equal(result.success, true);
  assert.equal(result.name, 'Baybars');
  assert.equal(result.images.length, 2);
  assert.match(result.images[0].dataUrl, /^data:image\/jpeg;base64,/);
  assert.match(result.images[1].caption, /BUSTED/);
  assert.equal(db.notices.size, 0);
});
