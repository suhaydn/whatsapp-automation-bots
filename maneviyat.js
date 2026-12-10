'use strict';

/**
 * Ofis Maneviyat modu: tek çoklu seçimli anketle günlük Risale / Kuran / Cevşen / Tesbihat
 * takibi ve haftalık kaçırma sayımına göre WANTED / BUSTED cezaları.
 *
 * Bu dosya saf iş kurallarını taşır (WhatsApp ve veritabanına dokunmaz),
 * böylece testlerle doğrudan sınanabilir.
 */

const POLL_MODE = 'maneviyat';

// Tesbihat bu tarihten itibaren puana dahildir (öncesinde ankette yoktu).
const TESBIHAT_START_DATE = '2026-12-11';

// WhatsApp anketi en fazla 12 seçenek alır. Her bölümden bir seçenek işaretlenir.
// Puan: Risale (15 sayfa), Kuran (1 sayfa), Cevşen (10 bab) ve Tesbihat (5 vakit) eşit
// ağırlıktadır; her bölüm hedefe oranla puan alır, hedefin üstü sayılmaz. Üye kaydında
// quranExempt: true olanlar için Kuran puanlanmaz (geçici istisna). legacyOptions: eski anketlerdeki seçenekler (eski oylar okunabilsin diye).
const CATEGORIES = Object.freeze([
  Object.freeze({
    key: 'risale',
    label: 'Risale',
    unit: 'sayfa',
    field: 'amount',
    target: 15,
    scored: true,
    // Her sayfa ayrı seçenek: 5, 6, ..., 15 (11 seçenek, ayrı ankette tek seçim).
    options: Object.freeze(Array.from({ length: 11 }, (_, i) => [`📖 Risale ${i + 5} sayfa`, i + 5])),
    legacyOptions: Object.freeze([
      ['📖 Risale 20 sayfa', 20],
      ['📖 Risale 25 sayfa', 25],
      ['📖 Risale 30 sayfa', 30],
      ['📖 Risale 35 sayfa', 35],
      ['📖 Risale 40+ sayfa', 40]
    ])
  }),
  Object.freeze({
    key: 'kuran',
    label: 'Kuran',
    unit: 'sayfa',
    field: 'quranPages',
    target: 1,
    scored: true,
    // Bazı üyeler için (users kaydında quranExempt: true) geçici olarak puanlanmaz.
    exemptFlag: 'quranExempt',
    options: Object.freeze([
      ['📗 Kuran 1 sayfa', 1]
    ]),
    legacyOptions: Object.freeze([
      ['📗 Kuran 2 sayfa', 2],
      ['📗 Kuran 3+ sayfa', 3]
    ])
  }),
  Object.freeze({
    key: 'cevsen',
    label: 'Cevşen',
    unit: 'Bab',
    field: 'cevsenBab',
    target: 10,
    scored: true,
    // Cevşen asgari 10 bab: ankette yalnızca 10 Bab seçeneği var.
    options: Object.freeze([
      ['🤲 Cevşen 10 Bab', 10]
    ]),
    legacyOptions: Object.freeze([
      ['🤲 Cevşen 5 Bab', 5],
      ['🤲 Cevşen 20 Bab', 20],
      ['🤲 Cevşen 30+ Bab', 30]
    ])
  }),
  Object.freeze({
    key: 'tesbihat',
    label: 'Tesbihat',
    unit: 'vakit',
    field: 'tesbihatVakit',
    target: 5,
    scored: true,
    startDate: TESBIHAT_START_DATE,
    options: Object.freeze([
      ['📿 Tesbihat 1 vakit', 1],
      ['📿 Tesbihat 2 vakit', 2],
      ['📿 Tesbihat 3 vakit', 3],
      ['📿 Tesbihat 4 vakit', 4],
      ['📿 Tesbihat 5 vakit', 5]
    ]),
    legacyOptions: Object.freeze([])
  })
]);

const SCORED_CATEGORIES = Object.freeze(CATEGORIES.filter(category => category.scored));

/** Üyeye göre puanlanan bölümler (ör. quranExempt üyede Kuran çıkar). */
function scoredCategoriesFor(user = null) {
  return SCORED_CATEGORIES.filter(category => !(category.exemptFlag && user && user[category.exemptFlag] === true));
}

const POLL_OPTIONS = Object.freeze(CATEGORIES.flatMap(category => category.options.map(([label]) => label)));

// Günlük iki anket gönderilir (WhatsApp anketi en fazla 12 seçenek alır):
// 1) Risale 5–15 sayfa, tek seçim; 2) Kuran, Cevşen ve Tesbihat, çoklu seçim.
// İki anketin oyları aynı günlük kayda birleştirilir; biri diğerinin alanlarını değiştirmez.
const POLL_PARTS = Object.freeze([
  Object.freeze({ key: 'risale', titleSuffix: '📖 Risale', categories: Object.freeze(['risale']), selectableCount: 1 }),
  Object.freeze({ key: 'diger', titleSuffix: '📗 Kuran · 🤲 Cevşen · 📿 Tesbihat', categories: Object.freeze(['kuran', 'cevsen', 'tesbihat']), selectableCount: 0 })
].map(part => Object.freeze({
  ...part,
  options: Object.freeze(CATEGORIES
    .filter(category => part.categories.includes(category.key))
    .flatMap(category => category.options.map(([label]) => label)))
})));
/** Yeni ve eski anketlerdeki tüm Maneviyat seçenekleri (elle açılan anketleri tanımak için). */
const ALL_OPTIONS = Object.freeze(CATEGORIES.flatMap(category =>
  [...category.options, ...category.legacyOptions].map(([label]) => label)));

const OPTION_LOOKUP = new Map();
for (const category of CATEGORIES) {
  for (const [label, value] of [...category.options, ...category.legacyOptions]) {
    OPTION_LOOKUP.set(normalizeLabel(label), { category: category.key, value });
  }
}

const DEFAULT_PENALTY_THRESHOLDS = Object.freeze({ wantedAt: 2, bustedAt: 3 });

function normalizeLabel(label) {
  return String(label || '').normalize('NFC').trim().toLocaleLowerCase('tr-TR');
}

/**
 * Anket seçimlerini bölüm bölüm miktara çevirir. Aynı bölümden birden fazla
 * seçenek işaretlendiyse en yükseği alınır. Tanınmayan seçenekler yok sayılır.
 * @param {string[]} selectedOptions
 * @param {string|null} date  Okuma günü (YYYY-MM-DD); Tesbihat başlangıcı için.
 */
function parseSelection(selectedOptions, date = null, user = null) {
  const result = { risale: 0, kuran: 0, cevsen: 0, tesbihat: 0, recognized: 0, targetMet: false };
  for (const option of Array.isArray(selectedOptions) ? selectedOptions : []) {
    const match = OPTION_LOOKUP.get(normalizeLabel(option));
    if (!match) continue;
    result.recognized += 1;
    result[match.category] = Math.max(result[match.category], match.value);
  }
  result.targetMet = isTargetMet(result, date, user);
  return result;
}

/** Anket seçeneklerinin kapsadığı bölümler (ör. yalnızca Risale anketi → ['risale']). */
function categoriesInOptions(options) {
  const keys = new Set();
  for (const option of Array.isArray(options) ? options : []) {
    const match = OPTION_LOOKUP.get(normalizeLabel(option));
    if (match) keys.add(match.category);
  }
  return CATEGORIES.map(category => category.key).filter(key => keys.has(key));
}

/** Bölüm anahtarı → readingstatuses alan adı. */
function fieldFor(categoryKey) {
  const category = CATEGORIES.find(item => item.key === categoryKey);
  return category ? category.field : null;
}

/** Tesbihat bu gün için puana/hedefe dahil mi? */
function isCategoryActive(category, date, value) {
  if (!category.startDate) return true;
  if (value != null) return true;
  return !date || date >= category.startDate;
}

/** Üye için puanlanan bölümlerin hepsi hedefte mi? */
function isTargetMet(amounts = {}, date = null, user = null) {
  return scoredCategoriesFor(user).every(category => {
    const value = amounts[category.key];
    if (category.startDate && date && date < category.startDate && !value) return true;
    return Number(value || 0) >= category.target;
  });
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Pazartesi başlayan haftanın ilk günü (YYYY-MM-DD). */
function weekStart(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const isoDay = d.getUTCDay() || 7; // 1=Pzt ... 7=Paz
  return addDays(dateStr, 1 - isoDay);
}

/** start..end (dahil) arasındaki günler. */
function daysBetween(start, end) {
  const days = [];
  for (let day = start; day <= end; day = addDays(day, 1)) days.push(day);
  return days;
}

/** ObjectId (veya 24 haneli hex) içinden oluşturulma gününü TR saatine göre çıkarır. */
function createdDayFromObjectId(id) {
  const hex = String(id || '');
  if (!/^[0-9a-f]{24}$/i.test(hex)) return null;
  const seconds = parseInt(hex.slice(0, 8), 16);
  const tr = new Date(seconds * 1000 + 3 * 60 * 60 * 1000);
  return tr.toISOString().slice(0, 10);
}

/**
 * Bir kullanıcının, ilgili günün haftasında o güne kadar (dahil) kaç gün hedefi
 * kaçırdığını hesaplar.
 * @param {object} p
 * @param {string} p.day             Kapanan okuma günü (YYYY-MM-DD)
 * @param {Map<string, object>} p.statusesByDate  Kullanıcının o haftaki kayıtları (date → kayıt)
 * @param {string|null} p.trackingStartDate       Ceza takibinin başladığı gün
 * @param {string|null} p.userCreatedDay          Üyenin eklendiği gün
 */
function countWeeklyMisses({ day, statusesByDate, trackingStartDate = null, userCreatedDay = null }) {
  let start = weekStart(day);
  if (trackingStartDate && trackingStartDate > start) start = trackingStartDate;
  if (userCreatedDay && userCreatedDay > start) start = userCreatedDay;
  if (start > day) return { misses: 0, missedToday: false, missedDays: [] };

  const missedDays = [];
  for (const d of daysBetween(start, day)) {
    const status = statusesByDate.get(d);
    if (!isStatusComplete(status)) missedDays.push(d);
  }
  return {
    misses: missedDays.length,
    missedToday: missedDays.includes(day),
    missedDays
  };
}

/** Kayıt hedefi tutturmuş mu? (Panelden/siteden elle "okudum" girilen eski kayıtlar da tamam sayılır.) */
function isStatusComplete(status) {
  if (!status || status.status !== 'okudum') return false;
  if (typeof status.targetMet === 'boolean') return status.targetMet;
  return true;
}

/**
 * Kaçırma sayısına göre gönderilecek bildirim türü.
 * Yalnızca o gün kaçırıldıysa bildirim gider; eşik altındaysa null.
 */
function penaltyLevelFor({ misses, missedToday }, thresholds = DEFAULT_PENALTY_THRESHOLDS) {
  if (!missedToday) return null;
  if (misses >= thresholds.bustedAt) return 'BUSTED';
  if (misses >= thresholds.wantedAt) return 'WANTED';
  return null;
}

function formatAmounts(amounts) {
  return CATEGORIES
    .filter(category => category.key !== 'tesbihat' || amounts.tesbihat != null)
    .map(category => {
      const value = amounts[category.key] || 0;
      if (category.key === 'cevsen') return `${category.label} ${value} Bab`;
      if (category.key === 'tesbihat') return `${category.label} ${value}/5 vakit`;
      return `${category.label} ${value}`;
    })
    .join(' · ');
}

function penaltyCaption({ level, name, misses, thresholds = DEFAULT_PENALTY_THRESHOLDS }) {
  const who = name || 'Bir kardeşimiz';
  if (level === 'BUSTED') {
    return `🚨 *BUSTED* 🚨\n${who} bu hafta ${misses}. kez günlük hedefi kaçırdı ve cezayı hak etti.`;
  }
  const left = Math.max(thresholds.bustedAt - misses, 1);
  return `⚠️ *WANTED* ⚠️\n${who} bu hafta ${misses}. kez günlük hedefi kaçırdı. ${left} kaçırma daha olursa BUSTED!`;
}

// ---------------------------------------------------------------------------
// Haftalık skor (yüzdelik): Risale 15 sayfa, Cevşen 10 bab ve Tesbihat 5 vakit eşit
// ağırlıktadır (Kuran 1 sayfa da; quranExempt üyede Kuran çıkar). Her bölüm
// min(değer / hedef, 1) oranında puan alır; günlük en fazla 30 puan (%100).
// Hedefin üstü ve fazla okuma başka güne aktarılmaz.
// Tesbihat TESBIHAT_START_DATE'ten önceki günlerde (kayıtta yoksa) hesaba katılmaz.
// Haftalık hedef 7 × 30 = 210. 1 günlük açık (30 puan) ve üstü → WANTED,
// 2 günden fazla açık (60 puandan fazla) → BUSTED. Site (RoTaKip) ile aynı kural.
// ---------------------------------------------------------------------------
const DAILY_TARGET_POINTS = 30;
const DEFAULT_WEEKLY_THRESHOLDS = Object.freeze({ wantedDeficitDays: 1, bustedAboveDeficitDays: 2 });

function roundPoints(value) {
  return Math.round(value * 100) / 100;
}

function hasDetailFields(status) {
  return CATEGORIES.some(category => category.field !== 'amount' && status[category.field] != null);
}

/** Bir günlük kaydın puanı (0..30). Eski/elle girilmiş "okudum" kayıtları tam gün (30) sayılır. */
function dailyPoints(status, date = status?.date, user = null) {
  if (!status || status.status !== 'okudum') return 0;
  if (!hasDetailFields(status) && typeof status.targetMet !== 'boolean') return DAILY_TARGET_POINTS;
  let ratioSum = 0;
  let sectionCount = 0;
  for (const category of scoredCategoriesFor(user)) {
    const raw = status[category.field];
    if (!isCategoryActive(category, date, raw)) continue;
    const value = Math.max(Number(raw) || 0, 0);
    ratioSum += Math.min(value / category.target, 1);
    sectionCount += 1;
  }
  if (!sectionCount) return 0;
  return roundPoints(DAILY_TARGET_POINTS * ratioSum / sectionCount);
}

/**
 * Haftalık skor. Hafta Pazartesi başlar; takip veya üyelik hafta ortasında
 * başladıysa hedef yalnızca o günlerle orantılıdır.
 */
function weeklyScore({ day, statusesByDate, trackingStartDate = null, userCreatedDay = null, user = null }) {
  let start = weekStart(day);
  if (trackingStartDate && trackingStartDate > start) start = trackingStartDate;
  if (userCreatedDay && userCreatedDay > start) start = userCreatedDay;
  if (start > day) return { days: 0, points: 0, target: 0, deficit: 0, deficitDays: 0, percent: null };
  const days = daysBetween(start, day);
  const effective = days.map(d => Math.min(dailyPoints(statusesByDate.get(d), d, user), DAILY_TARGET_POINTS));
  const points = roundPoints(effective.reduce((sum, value) => sum + value, 0));
  const target = days.length * DAILY_TARGET_POINTS;
  const deficit = roundPoints(Math.max(target - points, 0));
  return {
    days: days.length,
    points,
    target,
    deficit,
    deficitDays: roundPoints(deficit / DAILY_TARGET_POINTS),
    percent: target > 0 ? Math.round((points / target) * 100) : null
  };
}

/** Haftalık açığa göre bildirim türü (null = ceza yok). */
function weeklyPenaltyLevel(score, thresholds = DEFAULT_WEEKLY_THRESHOLDS) {
  if (!score || !score.target) return null;
  const eps = 1e-9;
  if (score.deficit > thresholds.bustedAboveDeficitDays * DAILY_TARGET_POINTS + eps) return 'BUSTED';
  if (score.deficit + eps >= thresholds.wantedDeficitDays * DAILY_TARGET_POINTS) return 'WANTED';
  return null;
}

function formatDeficitDays(deficitDays) {
  const rounded = Math.round(deficitDays * 10) / 10;
  return String(rounded).replace('.', ',');
}

function weeklyPenaltyCaption({ level, name, score }) {
  const who = name || 'Bir kardeşimiz';
  const summary = `Haftalık skor: ${score.points} / ${score.target}`;
  if (level === 'BUSTED') {
    return `🚨 *BUSTED* 🚨\n${who} bu hafta 2 günden fazla okuma açığı verdi ve cezayı hak etti.\n${summary}`;
  }
  return `⚠️ *WANTED* ⚠️\n${who} bu hafta en az 1 günlük okuma açığı verdi.\n${summary}`;
}

module.exports = {
  POLL_MODE,
  CATEGORIES,
  POLL_PARTS,
  categoriesInOptions,
  fieldFor,
  scoredCategoriesFor,
  POLL_OPTIONS,
  DEFAULT_PENALTY_THRESHOLDS,
  parseSelection,
  isTargetMet,
  isStatusComplete,
  addDays,
  weekStart,
  daysBetween,
  createdDayFromObjectId,
  countWeeklyMisses,
  penaltyLevelFor,
  formatAmounts,
  penaltyCaption,
  TESBIHAT_START_DATE,
  ALL_OPTIONS,
  DAILY_TARGET_POINTS,
  DEFAULT_WEEKLY_THRESHOLDS,
  dailyPoints,
  weeklyScore,
  weeklyPenaltyLevel,
  weeklyPenaltyCaption
};
