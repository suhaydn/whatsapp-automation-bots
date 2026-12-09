'use strict';

/**
 * Ofis Maneviyat modu: tek çoklu seçimli anketle günlük Risale / Kuran / Cevşen
 * takibi ve haftalık kaçırma sayımına göre WANTED / BUSTED cezaları.
 *
 * Bu dosya saf iş kurallarını taşır (WhatsApp ve veritabanına dokunmaz),
 * böylece testlerle doğrudan sınanabilir.
 */

const POLL_MODE = 'maneviyat';

// WhatsApp anketi en fazla 12 seçenek alır. Her bölümden bir seçenek işaretlenir.
const CATEGORIES = Object.freeze([
  Object.freeze({
    key: 'risale',
    label: 'Risale',
    unit: 'sayfa',
    minimum: 15,
    options: Object.freeze([
      ['📖 Risale 15 sayfa', 15],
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
    minimum: 1,
    options: Object.freeze([
      ['📗 Kuran 1 sayfa', 1],
      ['📗 Kuran 2 sayfa', 2],
      ['📗 Kuran 3+ sayfa', 3]
    ])
  }),
  Object.freeze({
    key: 'cevsen',
    label: 'Cevşen',
    unit: 'Bab',
    minimum: 10,
    options: Object.freeze([
      ['🤲 Cevşen 10 Bab', 10],
      ['🤲 Cevşen 20 Bab', 20],
      ['🤲 Cevşen 30+ Bab', 30]
    ])
  })
]);

const POLL_OPTIONS = Object.freeze(CATEGORIES.flatMap(category => category.options.map(([label]) => label)));

const OPTION_LOOKUP = new Map();
for (const category of CATEGORIES) {
  for (const [label, value] of category.options) {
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
 * @returns {{ risale: number, kuran: number, cevsen: number, recognized: number, targetMet: boolean }}
 */
function parseSelection(selectedOptions) {
  const result = { risale: 0, kuran: 0, cevsen: 0, recognized: 0, targetMet: false };
  for (const option of Array.isArray(selectedOptions) ? selectedOptions : []) {
    const match = OPTION_LOOKUP.get(normalizeLabel(option));
    if (!match) continue;
    result.recognized += 1;
    result[match.category] = Math.max(result[match.category], match.value);
  }
  result.targetMet = isTargetMet(result);
  return result;
}

function isTargetMet(amounts = {}) {
  return CATEGORIES.every(category => Number(amounts[category.key] || 0) >= category.minimum);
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
    .map(category => `${category.label} ${amounts[category.key] || 0}${category.key === 'cevsen' ? ' Bab' : ''}`)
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

module.exports = {
  POLL_MODE,
  CATEGORIES,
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
  penaltyCaption
};
