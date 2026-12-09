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
 * Kapanan gün için bildirim adaylarını hesaplar (gönderim yapmaz).
 * @returns {Promise<Array<{ user, level, misses }>>}
 */
async function findPenaltyCandidates({ db, readingGroupId, day, trackingStartDate, thresholds }) {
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

  const candidates = [];
  for (const user of users) {
    const userId = String(user._id);
    const result = maneviyat.countWeeklyMisses({
      day,
      statusesByDate: byUser.get(userId) || new Map(),
      trackingStartDate,
      userCreatedDay: maneviyat.createdDayFromObjectId(userId)
    });
    const level = maneviyat.penaltyLevelFor(result, thresholds);
    if (level) candidates.push({ user, level, misses: result.misses });
  }
  return candidates;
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
  thresholds = maneviyat.DEFAULT_PENALTY_THRESHOLDS,
  dryRun = false
}) {
  const readingGroupId = groupConfig.readingGroupId;
  const trackingStartDate = groupConfig.penaltyStartDate || null;
  if (trackingStartDate && day < trackingStartDate) {
    return { success: true, day, sent: [], skipped: 'before_start' };
  }

  const candidates = await findPenaltyCandidates({ db, readingGroupId, day, trackingStartDate, thresholds });
  const group = await db.collection('usergroups').findOne({ groupId: readingGroupId });
  const groupName = group?.groupName || 'Ofis Maneviyat';
  const sent = [];

  for (const { user, level, misses } of candidates) {
    const userId = String(user._id);
    const id = noticeId({ configKey, readingGroupId, userId, day });
    if (dryRun) {
      sent.push({ userId, name: user.name, level, misses, dryRun: true });
      continue;
    }
    try {
      await db.collection(NOTICES_COLLECTION).insertOne({
        _id: id, configKey, readingGroupId, groupId: groupConfig.groupId,
        userId, name: user.name || '', day, level, misses, status: 'sending', createdAt: new Date()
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
        subtitle: `Bu hafta ${misses}. kez günlük hedefi kaçırdı`,
        groupName
      });
      await send(groupConfig.groupId, {
        image,
        mimetype: 'image/jpeg',
        caption: maneviyat.penaltyCaption({ level, name: user.name, misses, thresholds })
      });
      await db.collection(NOTICES_COLLECTION).updateOne(
        { _id: id },
        { $set: { status: 'sent', photoSource: photo.source, sentAt: new Date() } }
      );
      sent.push({ userId, name: user.name, level, misses, photoSource: photo.source });
    } catch (error) {
      // Gönderilemeyen bildirim bir sonraki denemede tekrar gönderilebilsin.
      await db.collection(NOTICES_COLLECTION).deleteOne({ _id: id }).catch(() => {});
      sent.push({ userId, name: user.name, level, misses, error: error.message });
    }
  }
  return { success: true, day, sent };
}

module.exports = {
  NOTICES_COLLECTION,
  noticeId,
  resolveUserPhoto,
  findPenaltyCandidates,
  runDailyPenaltyCheck
};
