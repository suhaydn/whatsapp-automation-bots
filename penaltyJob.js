'use strict';

/**
 * Ofis Maneviyat günlük ceza kontrolü. Okuma günü 02:00'de kapandıktan sonra
 * çalışır; kapanan günü kaçıran üyeler için haftalık kaçırma sayısına göre
 * WANTED / BUSTED görselini WhatsApp grubuna gönderir.
 */
const maneviyat = require('./maneviyat');
const { renderPenaltyImage } = require('./penaltyImage');

const NOTICES_COLLECTION = 'penalty_notices';
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

function noticeId({ configKey, readingGroupId, userId, day }) {
  return `${configKey || 'default'}:${readingGroupId}:${userId}:${day}`;
}

async function downloadImage(url, fetchImpl = globalThis.fetch) {
  if (!url || typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) return null;
    const type = res.headers?.get?.('content-type') || '';
    if (type && !type.startsWith('image/')) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    return buffer.length > 0 && buffer.length <= MAX_PHOTO_BYTES ? buffer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Önce WhatsApp profil fotoğrafı, sonra RoTaKip profil fotoğrafı denenir.
 * İkisi de yoksa null döner ve görselde siluet çizilir.
 */
async function resolveUserPhoto(user, { getWhatsAppPhotoUrl, siteBaseUrl, fetchImpl } = {}) {
  const jids = [];
  const phone = String(user.phone || '').replace(/\D/g, '');
  if (phone) jids.push(`${phone}@s.whatsapp.net`);
  if (user.voterLid) jids.push(String(user.voterLid).includes('@') ? String(user.voterLid) : `${user.voterLid}@lid`);

  if (typeof getWhatsAppPhotoUrl === 'function') {
    for (const jid of jids) {
      try {
        const url = await getWhatsAppPhotoUrl(jid);
        const buffer = await downloadImage(url, fetchImpl);
        if (buffer) return { buffer, source: 'whatsapp' };
      } catch {
        // Gizlilik ayarı nedeniyle fotoğraf görünmüyor olabilir; sıradakini dene.
      }
    }
  }

  const image = String(user.profileImage || '').trim();
  if (image && !image.includes('default.png')) {
    let url = null;
    if (/^https?:\/\//i.test(image)) url = image;
    else if (siteBaseUrl) url = new URL(image, siteBaseUrl).toString();
    const buffer = await downloadImage(url, fetchImpl);
    if (buffer) return { buffer, source: 'site' };
  }
  return { buffer: null, source: 'silhouette' };
}

/**
 * Haftalık skorları hesaplar (gönderim yapmaz). Hafta Pazartesi başlar ve
 * verilen güne kadar (dahil) sayılır.
 * @returns {Promise<Array<{ user, score, level }>>}
 */
async function computeWeeklyScores({ db, readingGroupId, day, trackingStartDate, thresholds }) {
  const users = await db.collection(`users_${readingGroupId}`)
    .find({ visibility: { $ne: 'pasif' } })
    .toArray();
  if (users.length === 0) return [];

  const start = maneviyat.weekStart(day);
  const statuses = await db.collection(`readingstatuses_${readingGroupId}`)
    .find({ date: { $gte: start, $lte: day } })
    .toArray();
  const byUser = new Map();
  for (const status of statuses) {
    const key = String(status.userId);
    if (!byUser.has(key)) byUser.set(key, new Map());
    byUser.get(key).set(status.date, status);
  }

  return users.map(user => {
    const userId = String(user._id);
    const score = maneviyat.weeklyScore({
      day,
      statusesByDate: byUser.get(userId) || new Map(),
      trackingStartDate,
      userCreatedDay: maneviyat.createdDayFromObjectId(userId)
    });
    return { user, score, level: maneviyat.weeklyPenaltyLevel(score, thresholds) };
  });
}

function isSunday(day) {
  return new Date(`${day}T00:00:00Z`).getUTCDay() === 0;
}

/**
 * Bir eşleşme için kapanan günün cezalarını gönderir. Aynı kişi/gün için ikinci
 * kez gönderim yapılmaz (penalty_notices kaydı).
 */
async function runDailyPenaltyCheck({
  db,
  groupConfig,
  configKey,
  day,
  send,
  getWhatsAppPhotoUrl,
  siteBaseUrl = process.env.ROTAKIP_SITE_URL || null,
  thresholds = maneviyat.DEFAULT_WEEKLY_THRESHOLDS,
  dryRun = false
}) {
  const readingGroupId = groupConfig.readingGroupId;
  const trackingStartDate = groupConfig.penaltyStartDate || null;
  if (trackingStartDate && day < trackingStartDate) {
    return { success: true, day, sent: [], skipped: 'before_start' };
  }

  const scores = await computeWeeklyScores({ db, readingGroupId, day, trackingStartDate, thresholds });
  const weekEnded = isSunday(day);
  // Önizlemede haftanın o ana kadarki durumu gösterilir; gerçek gönderim yalnızca hafta kapanınca (Pazar → Pazartesi 02:05).
  if (!dryRun && !weekEnded) {
    return { success: true, day, sent: [], skipped: 'week_not_ended' };
  }
  const candidates = scores.filter(entry => entry.level);
  const group = await db.collection('usergroups').findOne({ groupId: readingGroupId });
  const groupName = group?.groupName || 'Ofis Maneviyat';
  const sent = [];
  const scoreList = scores.map(({ user, score, level }) => ({
    userId: String(user._id), name: user.name, points: score.points, target: score.target,
    deficitDays: score.deficitDays, level
  }));

  for (const { user, level, score } of candidates) {
    const userId = String(user._id);
    const id = noticeId({ configKey, readingGroupId, userId, day });
    if (dryRun) {
      sent.push({ userId, name: user.name, level, points: score.points, target: score.target, dryRun: true });
      continue;
    }
    try {
      await db.collection(NOTICES_COLLECTION).insertOne({
        _id: id, configKey, readingGroupId, groupId: groupConfig.groupId,
        userId, name: user.name || '', day, level, points: score.points, target: score.target, status: 'sending', createdAt: new Date()
      });
    } catch (error) {
      if (error?.code === 11000) continue; // daha önce gönderildi
      throw error;
    }

    try {
      const photo = await resolveUserPhoto(user, { getWhatsAppPhotoUrl, siteBaseUrl });
      const image = await renderPenaltyImage({
        level,
        name: user.name,
        photo: photo.buffer,
        subtitle: `Haftalık skor: ${score.points} / ${score.target}`,
        groupName
      });
      await send(groupConfig.groupId, {
        image,
        mimetype: 'image/jpeg',
        caption: maneviyat.weeklyPenaltyCaption({ level, name: user.name, score })
      });
      await db.collection(NOTICES_COLLECTION).updateOne(
        { _id: id },
        { $set: { status: 'sent', photoSource: photo.source, sentAt: new Date() } }
      );
      sent.push({ userId, name: user.name, level, points: score.points, target: score.target, photoSource: photo.source });
    } catch (error) {
      // Gönderilemeyen bildirim bir sonraki denemede tekrar gönderilebilsin.
      await db.collection(NOTICES_COLLECTION).deleteOne({ _id: id }).catch(() => {});
      sent.push({ userId, name: user.name, level, points: score.points, target: score.target, error: error.message });
    }
  }
  return { success: true, day, weekEnded, sent, scores: scoreList };
}

/**
 * Deneme: bir üye için WANTED ve BUSTED görsellerini gruba DEĞİL, verilen
 * sohbete (botun kendi numarası) gönderir. Kayıt tutmaz, skoru etkilemez.
 * Botun kendi numarasıyla eşleşen üye, yoksa telefonu olan ilk üye kullanılır.
 */
async function sendPenaltyTest({
  db,
  groupConfig,
  toJid,
  ownPhone = '',
  send,
  getWhatsAppPhotoUrl,
  siteBaseUrl = process.env.ROTAKIP_SITE_URL || null
}) {
  const readingGroupId = groupConfig.readingGroupId;
  const users = await db.collection(`users_${readingGroupId}`)
    .find({ visibility: { $ne: 'pasif' } })
    .toArray();
  if (users.length === 0) return { success: false, message: 'Grupta aktif üye yok.' };
  const digits = value => String(value || '').replace(/\D/g, '');
  const own = digits(ownPhone);
  const others = users.filter(u => digits(u.phone) && digits(u.phone) !== own);
  const user = others[0] || users.find(u => digits(u.phone)) || users[0];

  const group = await db.collection('usergroups').findOne({ groupId: readingGroupId });
  const groupName = group?.groupName || 'Ofis Maneviyat';
  const photo = await resolveUserPhoto(user, { getWhatsAppPhotoUrl, siteBaseUrl });
  const samples = [
    { level: 'WANTED', score: { points: 180, target: 210 } },
    { level: 'BUSTED', score: { points: 120, target: 210 } }
  ];
  for (const { level, score } of samples) {
    let image;
    try {
      image = await renderPenaltyImage({
        level,
        name: user.name,
        photo: photo.buffer,
        subtitle: `Haftalık skor: ${score.points} / ${score.target}`,
        groupName
      });
    } catch (error) {
      throw new Error(`Görsel oluşturma (${photo.source}): ${error.message}`);
    }
    try {
      await send(toJid, {
        image,
        mimetype: 'image/jpeg',
        caption: `🧪 DENEME (gruba gönderilmedi)\n\n${maneviyat.weeklyPenaltyCaption({ level, name: user.name, score })}`
      });
    } catch (error) {
      throw new Error(`WhatsApp gönderimi (${toJid.split('@')[1] || toJid}): ${error.message}`);
    }
  }
  return { success: true, name: user.name, photoSource: photo.source };
}

module.exports = {
  NOTICES_COLLECTION,
  noticeId,
  resolveUserPhoto,
  computeWeeklyScores,
  runDailyPenaltyCheck,
  sendPenaltyTest
};
