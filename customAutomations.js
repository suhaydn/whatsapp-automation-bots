'use strict';

/**
 * Ek otomasyonlar (okuma grubu eşleşmesinden bağımsız, istenen WhatsApp gruplarına gönderilir)
 *
 * 1) Yeni video bildirimi: Seçili YouTube kanalına yeni video gelince bağlantısını
 *    seçili WhatsApp gruplarına gönderir.
 * 2) Zamanlanmış sistem mesajları: Her gün belirli saatte sabit bir metni seçili
 *    WhatsApp gruplarına gönderir (örn. "10 Bab Cevşen Hatırlatıcısı").
 *
 * Her şey /api/automations uç noktalarından açılıp kapatılabilir ve panelden yönetilir.
 */

const youtubeNotifier = require('./youtubeNotifier');

const SETTINGS_COLLECTION = 'custom_automations';
const RUNS_COLLECTION = 'custom_automation_runs';
const GROUP_JID_REGEX = /^[0-9-]{5,40}@g\.us$/;
const MAX_GROUPS = 50;
const MAX_MESSAGES = 20;
const MAX_TEXT_LENGTH = 2000;

const DEFAULT_SCHEDULED_MESSAGES = Object.freeze([
  Object.freeze({
    id: 'cevsen',
    title: 'Cevşen Hatırlatıcısı',
    text: '10 Bab Cevşen Hatırlatıcısı (Sistem mesajıdır.)',
    hour: 12,
    minute: 0,
    enabled: true,
    groupIds: Object.freeze([])
  })
]);

function settingsId(configKey) {
  return String(configKey || 'default');
}

function cleanGroupIds(value) {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set(value.map(id => String(id || '').trim()))];
  if (ids.length > MAX_GROUPS || ids.some(id => !GROUP_JID_REGEX.test(id))) return null;
  return ids;
}

function normalizeMessage(input = {}) {
  return {
    id: String(input.id || ''),
    title: String(input.title || '').trim().slice(0, 80),
    text: String(input.text || '').slice(0, MAX_TEXT_LENGTH),
    hour: Number.isInteger(input.hour) ? input.hour : 12,
    minute: Number.isInteger(input.minute) ? input.minute : 0,
    enabled: input.enabled === true,
    groupIds: cleanGroupIds(input.groupIds) || []
  };
}

function normalizeSettings(doc = {}) {
  const video = doc.videoNotifications || {};
  const storedMessages = Array.isArray(doc.scheduledMessages) ? doc.scheduledMessages : null;
  const messages = (storedMessages || DEFAULT_SCHEDULED_MESSAGES).map(normalizeMessage).filter(m => m.id);
  return {
    videoNotifications: {
      enabled: video.enabled === true,
      groupIds: cleanGroupIds(video.groupIds) || [],
      channels: youtubeNotifier.parseChannels().map(channel => channel.name)
    },
    scheduledMessages: messages
  };
}

async function getSettings(db, configKey) {
  const doc = await db.collection(SETTINGS_COLLECTION).findOne({ _id: settingsId(configKey) });
  return normalizeSettings(doc || {});
}

async function saveSettings(db, configKey, settings) {
  await db.collection(SETTINGS_COLLECTION).updateOne(
    { _id: settingsId(configKey) },
    {
      $set: {
        videoNotifications: {
          enabled: settings.videoNotifications.enabled,
          groupIds: settings.videoNotifications.groupIds
        },
        scheduledMessages: settings.scheduledMessages.map(message => ({ ...message })),
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );
  return getSettings(db, configKey);
}

function validationError(message) {
  return { success: false, status: 400, message };
}

/**
 * Gelen değişikliği doğrular ve ayarlara uygular. Grup listesinin botun katıldığı
 * gruplardan oluşup oluşmadığı allowedGroupIds ile kontrol edilir.
 */
function applyVideoChange(settings, body = {}, allowedGroupIds = null) {
  const next = { ...settings.videoNotifications };
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return validationError('enabled true veya false olmalıdır.');
    next.enabled = body.enabled;
  }
  if (body.groupIds !== undefined) {
    const ids = cleanGroupIds(body.groupIds);
    if (!ids) return validationError('groupIds geçerli WhatsApp grup kimliklerinden oluşan bir liste olmalıdır.');
    if (allowedGroupIds && ids.some(id => !allowedGroupIds.has(id))) {
      return { success: false, status: 403, message: 'Botun katılmadığı bir WhatsApp grubu seçilemez.' };
    }
    next.groupIds = ids;
  }
  return { success: true, settings: { ...settings, videoNotifications: next } };
}

function applyMessageChange(settings, messageId, body = {}, allowedGroupIds = null, { create = false } = {}) {
  const messages = settings.scheduledMessages.map(message => ({ ...message, groupIds: [...message.groupIds] }));
  let index = messages.findIndex(message => message.id === messageId);
  if (create) {
    if (index !== -1) return { success: false, status: 409, message: 'Bu kimlikte bir mesaj zaten var.' };
    if (messages.length >= MAX_MESSAGES) return validationError(`En fazla ${MAX_MESSAGES} zamanlanmış mesaj eklenebilir.`);
    if (!/^[a-z0-9-]{2,40}$/.test(messageId)) return validationError('Mesaj kimliği küçük harf, rakam ve tire içermelidir.');
    messages.push(normalizeMessage({ id: messageId, title: messageId, text: '', enabled: false }));
    index = messages.length - 1;
  } else if (index === -1) {
    return { success: false, status: 404, message: 'Zamanlanmış mesaj bulunamadı.' };
  }

  const message = messages[index];
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return validationError('enabled true veya false olmalıdır.');
    message.enabled = body.enabled;
  }
  if (body.title !== undefined) message.title = String(body.title || '').trim().slice(0, 80);
  if (body.text !== undefined) {
    const text = String(body.text || '');
    if (!text.trim() || text.length > MAX_TEXT_LENGTH) return validationError(`Mesaj metni 1-${MAX_TEXT_LENGTH} karakter olmalıdır.`);
    message.text = text;
  }
  if (body.hour !== undefined) {
    if (!Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23) return validationError('Saat 0-23 arasında olmalıdır.');
    message.hour = body.hour;
  }
  if (body.minute !== undefined) {
    if (!Number.isInteger(body.minute) || body.minute < 0 || body.minute > 59) return validationError('Dakika 0-59 arasında olmalıdır.');
    message.minute = body.minute;
  }
  if (body.groupIds !== undefined) {
    const ids = cleanGroupIds(body.groupIds);
    if (!ids) return validationError('groupIds geçerli WhatsApp grup kimliklerinden oluşan bir liste olmalıdır.');
    if (allowedGroupIds && ids.some(id => !allowedGroupIds.has(id))) {
      return { success: false, status: 403, message: 'Botun katılmadığı bir WhatsApp grubu seçilemez.' };
    }
    message.groupIds = ids;
  }
  if (!message.text.trim()) return validationError('Mesaj metni boş olamaz.');
  return { success: true, settings: { ...settings, scheduledMessages: messages }, message };
}

function removeMessage(settings, messageId) {
  const messages = settings.scheduledMessages.filter(message => message.id !== messageId);
  if (messages.length === settings.scheduledMessages.length) {
    return { success: false, status: 404, message: 'Zamanlanmış mesaj bulunamadı.' };
  }
  return { success: true, settings: { ...settings, scheduledMessages: messages } };
}

/** Bir gönderimi yalnızca bir kez yapmak için kayıt açar; daha önce açıldıysa false döner. */
async function claimRun(db, runId, extra = {}) {
  try {
    await db.collection(RUNS_COLLECTION).insertOne({ _id: runId, ...extra, createdAt: new Date() });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

async function releaseRun(db, runId) {
  await db.collection(RUNS_COLLECTION).deleteOne({ _id: runId });
}

/** Zamanı gelen mesajları gönderir. now: { hour, minute, slot } (İstanbul saati). */
async function runScheduledMessages({ db, configKey, now, send }) {
  const settings = await getSettings(db, configKey);
  const results = [];
  for (const message of settings.scheduledMessages) {
    if (!message.enabled || message.hour !== now.hour || message.minute !== now.minute) continue;
    for (const groupId of message.groupIds) {
      const runId = `${settingsId(configKey)}:msg:${message.id}:${groupId}:${now.slot}`;
      if (!(await claimRun(db, runId, { type: 'scheduledMessage', messageId: message.id, groupId }))) continue;
      try {
        await send(groupId, message.text);
        results.push({ messageId: message.id, groupId, success: true });
      } catch (error) {
        await releaseRun(db, runId).catch(() => {});
        results.push({ messageId: message.id, groupId, success: false, error: error.message });
      }
    }
  }
  return results;
}

/** Yeni videoları seçili gruplara gönderir. */
async function runVideoNotifications({ db, configKey, send, getRecentVideos = youtubeNotifier.getRecentVideos }) {
  const settings = await getSettings(db, configKey);
  const { enabled, groupIds } = settings.videoNotifications;
  if (!enabled || groupIds.length === 0) return [];
  const videos = await getRecentVideos();
  if (videos.length === 0) return [];

  const results = [];
  for (const groupId of groupIds) {
    try {
      const sent = await youtubeNotifier.notifyGroupAboutVideos({
        videos,
        groupId,
        reserve: video => claimRun(db, `${settingsId(configKey)}:video:${groupId}:${video.videoId}`, {
          type: 'video', groupId, videoId: video.videoId, title: video.title
        }),
        release: video => releaseRun(db, `${settingsId(configKey)}:video:${groupId}:${video.videoId}`),
        send
      });
      results.push({ groupId, success: true, sent });
    } catch (error) {
      results.push({ groupId, success: false, error: error.message });
    }
  }
  return results;
}

module.exports = {
  SETTINGS_COLLECTION,
  RUNS_COLLECTION,
  DEFAULT_SCHEDULED_MESSAGES,
  normalizeSettings,
  getSettings,
  saveSettings,
  applyVideoChange,
  applyMessageChange,
  removeMessage,
  runScheduledMessages,
  runVideoNotifications
};
