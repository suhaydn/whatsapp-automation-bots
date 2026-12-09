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

// ---------------------------------------------------------------------------
// Haftalık skor: her bölüm günde hedefi 1 kez tamamlarsa 10, 2 kez tamamlarsa 20 puan alır.
// Günlük hedef 30 puan, haftalık hedef 7 × 30 = 210 puan. Bir günün fazlası yalnızca
// bir önceki günün açığını kapatır. Hafta sonunda
// 1 günlük açık (30 puan) ve üstü → WANTED, 2 günden fazla açık (60 puandan fazla) → BUSTED.
// ---------------------------------------------------------------------------
const MAX_CATEGORY_MULTIPLIER = 2;
const POINTS_PER_TARGET = 10;
const DAILY_TARGET_POINTS = CATEGORIES.length * POINTS_PER_TARGET; // 30
const DEFAULT_WEEKLY_THRESHOLDS = Object.freeze({ wantedDeficitDays: 1, bustedAboveDeficitDays: 2 });

function roundPoints(value) {
  return Math.round(value * 100) / 100;
}

/** Bir günlük kaydın puanı (0..60). Eski/elle girilmiş "okudum" kayıtları tam gün (30) sayılır. */
function dailyPoints(status) {
  if (!status || status.status !== 'okudum') return 0;
  const hasDetail = status.quranPages != null || status.cevsenBab != null || typeof status.targetMet === 'boolean';
  if (!hasDetail) return DAILY_TARGET_POINTS;
  const amounts = {
    risale: Number(status.amount) || 0,
    kuran: Number(status.quranPages) || 0,
    cevsen: Number(status.cevsenBab) || 0
  };
  let total = 0;
  for (const category of CATEGORIES) {
    // Hedefi 1 kez tamamlayan 10 puan, 2 kez tamamlayan 20 puan (ara değerler aşağı yuvarlanır).
    total += POINTS_PER_TARGET * Math.min(Math.floor(Math.max(amounts[category.key], 0) / category.minimum), MAX_CATEGORY_MULTIPLIER);
  }
  return roundPoints(total);
}

/**
 * Haftalık skor. Hafta Pazartesi başlar; takip veya üyelik hafta ortasında
 * başladıysa hedef yalnızca o günlerle orantılıdır.
 */
function weeklyScore({ day, statusesByDate, trackingStartDate = null, userCreatedDay = null }) {
  let start = weekStart(day);
  if (trackingStartDate && trackingStartDate > start) start = trackingStartDate;
  if (userCreatedDay && userCreatedDay > start) start = userCreatedDay;
  if (start > day) return { days: 0, points: 0, target: 0, deficit: 0, deficitDays: 0, percent: null };
  const days = daysBetween(start, day);
  // Her gün en fazla 30 puan sayılır; fazlası yalnızca bir önceki günün açığını kapatır, artanı yanar.
  const effective = days.map(d => Math.min(dailyPoints(statusesByDate.get(d)), DAILY_TARGET_POINTS));
  days.forEach((d, index) => {
    const surplus = dailyPoints(statusesByDate.get(d)) - DAILY_TARGET_POINTS;
    if (surplus > 0 && index > 0) {
      effective[index - 1] += Math.min(surplus, DAILY_TARGET_POINTS - effective[index - 1]);
    }
  });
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
  MAX_CATEGORY_MULTIPLIER,
  POINTS_PER_TARGET,
  DAILY_TARGET_POINTS,
  DEFAULT_WEEKLY_THRESHOLDS,
  dailyPoints,
  weeklyScore,
  weeklyPenaltyLevel,
  weeklyPenaltyCaption
};
