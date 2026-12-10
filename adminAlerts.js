'use strict';

/**
 * Yönetici bildirimleri (ntfy.sh üzerinden telefona anlık bildirim).
 *
 * WhatsApp bağlantısı koptuğunda / oturum kapandığında ve bir okuma mesajı
 * işlenemediğinde yöneticinin telefonuna bildirim gönderir. WhatsApp'a
 * bağımlı değildir; bot WhatsApp'tan tamamen düşse bile bildirim gider.
 *
 * Ayarlar custom_automations dokümanında `adminAlerts` alanında tutulur ve
 * /api/automations/alerts uç noktalarından açılıp kapatılır.
 */

const http = require('http');
const https = require('https');

const SETTINGS_COLLECTION = 'custom_automations';
const DEFAULT_SERVER = 'https://ntfy.sh';
const TOPIC_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const DISCONNECT_GRACE_MS = 3 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

const DEFAULT_ALERT_SETTINGS = Object.freeze({
  enabled: false,
  topic: '',
  connection: true,
  unprocessedMessages: true,
  telegramChatId: ''
});

let cachedSettings = { ...DEFAULT_ALERT_SETTINGS };
const lastSentAt = new Map();
let disconnectTimer = null;
let disconnectAlertSent = false;
let lastAlertError = '';

function normalizeAlertSettings(raw = {}) {
  const topic = String(raw.topic || '').trim();
  return {
    enabled: raw.enabled === true && TOPIC_REGEX.test(topic),
    topic: TOPIC_REGEX.test(topic) ? topic : '',
    connection: raw.connection !== false,
    unprocessedMessages: raw.unprocessedMessages !== false,
    telegramChatId: /^-?\d{1,20}$/.test(String(raw.telegramChatId || '')) ? String(raw.telegramChatId) : ''
  };
}

function settingsId(configKey) {
  return String(configKey || 'default');
}

async function loadAlertSettings(db, configKey) {
  if (!db) return cachedSettings;
  const doc = await db.collection(SETTINGS_COLLECTION).findOne(
    { _id: settingsId(configKey) },
    { projection: { adminAlerts: 1 } }
  );
  cachedSettings = normalizeAlertSettings(doc?.adminAlerts || {});
  return cachedSettings;
}

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

async function saveAlertSettings(db, configKey, body = {}) {
  const current = await loadAlertSettings(db, configKey);
  const next = { ...current };
  if (body.topic !== undefined) {
    const topic = String(body.topic || '').trim();
    if (topic && !TOPIC_REGEX.test(topic)) {
      throw validationError('Bildirim kanalı adı 8-64 karakter olmalı ve sadece harf, rakam, - ve _ içermelidir.');
    }
    if (topic !== current.topic) next.telegramChatId = '';
    next.topic = topic;
  }
  for (const key of ['enabled', 'connection', 'unprocessedMessages']) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'boolean') throw validationError(`${key} true/false olmalıdır.`);
      next[key] = body[key];
    }
  }
  if (next.enabled && !next.topic) throw validationError('Bildirimleri açmak için önce bir bildirim kanalı adı girin.');
  await db.collection(SETTINGS_COLLECTION).updateOne(
    { _id: settingsId(configKey) },
    { $set: { adminAlerts: next, updatedAt: new Date() } },
    { upsert: true }
  );
  cachedSettings = normalizeAlertSettings(next);
  return cachedSettings;
}

function postToNtfy(topic, { title, message, priority = 3, tags = [] }) {
  const server = String(process.env.ADMIN_ALERT_NTFY_SERVER || DEFAULT_SERVER).replace(/\/+$/, '');
  const url = new URL(`${server}/${encodeURIComponent(topic)}`);
  const body = Buffer.from(String(message || '').slice(0, 3500), 'utf8');
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    // HTTP başlıkları ASCII olmalı; Türkçe başlık RFC 2047 ile kodlanır.
    Title: `=?UTF-8?B?${Buffer.from(String(title || 'Bot bildirimi'), 'utf8').toString('base64')}?=`,
    Priority: String(priority)
  };
  if (tags.length) headers.Tags = tags.join(',');
  // ntfy.sh, Render gibi paylaşımlı sunucu IP'lerinden gelen anonim istekleri
  // sık sık 429 ile reddeder. Ücretsiz ntfy hesabının erişim anahtarı ile
  // gönderildiğinde limit IP'ye değil hesaba göre uygulanır.
  const token = String(process.env.ADMIN_ALERT_NTFY_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const client = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(url, { method: 'POST', headers, timeout: 10000 }, res => {
      if (res.statusCode < 300) {
        res.resume();
        res.on('end', () => resolve(true));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        if (size < 2048) chunks.push(chunk);
        size += chunk.length;
      });
      res.on('end', () => {
        const err = new Error(describeNtfyError(res.statusCode, Buffer.concat(chunks).toString('utf8'), {
          token,
          retryAfter: res.headers['retry-after']
        }));
        err.statusCode = res.statusCode;
        reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('ntfy zaman aşımı')));
    req.on('error', reject);
    req.end(body);
  });
}

// ntfy hata kodları: https://github.com/binwiederhier/ntfy/blob/main/server/errors.go
const NTFY_CODE_HINTS = {
  40101: 'erişim anahtarı geçersiz veya süresi dolmuş',
  40301: 'bu hesabın bu kanala yazma izni yok (kanal başka hesaba ayrılmış olabilir)',
  42901: 'kısa sürede çok fazla istek; ücretsiz hesapta limit hâlâ paylaşımlı Render IP\'sine göre işliyor olabilir',
  42908: 'günlük mesaj kotası doldu',
  42909: 'bu IP\'den çok fazla hatalı giriş denemesi var; erişim anahtarı yanlış olabilir veya paylaşımlı IP\'deki başkaları yüzünden geçici kilit'
};

/** ntfy hata yanıtını loglanabilir tek satıra çevirir. Erişim anahtarını asla içermez. */
function describeNtfyError(statusCode, rawBody, { token = '', retryAfter } = {}) {
  let code = null;
  let detail = '';
  try {
    const parsed = JSON.parse(rawBody);
    code = Number(parsed.code) || null;
    detail = String(parsed.error || '');
  } catch (_) {
    detail = String(rawBody || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  if (token && detail) detail = detail.split(token).join('***');
  const auth = !token
    ? 'anahtar: yok'
    : `anahtar: var${/^tk_[A-Za-z0-9]+$/.test(token) ? '' : ', biçimi beklenmedik (tk_ ile başlamalı)'}`;
  const parts = [`ntfy HTTP ${statusCode}`, `[${auth}]`];
  if (code) parts.push(`kod ${code}`);
  if (detail) parts.push(`"${detail}"`);
  if (retryAfter) parts.push(`tekrar dene: ${retryAfter} sn`);
  let hint = NTFY_CODE_HINTS[code] || '';
  if (!hint && statusCode === 429 && !token) hint = 'ntfy.sh istek limiti; Render ortamına ADMIN_ALERT_NTFY_TOKEN ekleyin';
  if (!hint && (statusCode === 401 || statusCode === 403)) hint = 'ntfy erişim anahtarı geçersiz veya izin yok';
  return hint ? `${parts.join(' ')} (${hint})` : parts.join(' ');
}


// --- Telegram ---------------------------------------------------------------
// ADMIN_ALERT_TELEGRAM_TOKEN tanımlıysa bildirimler ntfy yerine Telegram botu
// ile gönderilir. Telegram'ın paylaşımlı IP limiti yoktur. Sohbet kimliği elle
// girilmez: yönetici bota kanal adını yazar, bot o sohbeti bulup kaydeder.

function telegramToken() {
  return String(process.env.ADMIN_ALERT_TELEGRAM_TOKEN || '').trim();
}

function telegramRequest(method, payload) {
  const token = telegramToken();
  const base = String(process.env.ADMIN_ALERT_TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');
  const url = new URL(`${base}/bot${token}/${method}`);
  const body = Buffer.from(JSON.stringify(payload || {}), 'utf8');
  const client = url.protocol === 'http:' ? http : https;
  const scrub = text => (token ? String(text).split(token).join('***') : String(text));
  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      timeout: 10000
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { /* yok */ }
        if (res.statusCode < 300 && data?.ok) return resolve(data.result);
        const desc = scrub(data?.description || `HTTP ${res.statusCode}`);
        const hint = res.statusCode === 401 || res.statusCode === 404
          ? ' (ADMIN_ALERT_TELEGRAM_TOKEN hatalı)'
          : /chat not found|bot was blocked/i.test(desc) ? ' (bota tekrar kanal adını yazın)' : '';
        const err = new Error(`Telegram ${method}: ${desc}${hint}`);
        err.statusCode = res.statusCode;
        reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Telegram zaman aşımı')));
    req.on('error', err => reject(new Error(scrub(err.message))));
    req.end(body);
  });
}

function postToTelegram(chatId, { title, message }) {
  const text = `${title || 'Bot bildirimi'}\n\n${String(message || '')}`.slice(0, 4000);
  return telegramRequest('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true }).then(() => true);
}

/** Bota kanal adını yazan özel sohbeti bulur (en yenisi). Bulamazsa ''. */
async function findTelegramChat(topic, stats = {}) {
  if (!topic) return '';
  const updates = await module.exports._internal.telegramRequest('getUpdates', { allowed_updates: ['message'] });
  stats.updates = (updates || []).length;
  for (const update of [...(updates || [])].reverse()) {
    const msg = update.message;
    if (msg?.chat?.type === 'private' && String(msg.text || '').includes(topic)) return String(msg.chat.id);
  }
  return '';
}

async function telegramDiagnostics(stats) {
  const parts = [`bot ${stats.updates ?? 0} mesaj gördü`];
  try {
    const me = await module.exports._internal.telegramRequest('getMe', {});
    if (me?.username) parts.unshift(`Render'daki anahtar @${me.username} botuna ait`);
  } catch (_) { /* tanılama isteğe bağlı */ }
  try {
    const hook = await module.exports._internal.telegramRequest('getWebhookInfo', {});
    if (hook?.url) parts.push('botta webhook tanımlı, mesajlar başka yere gidiyor');
  } catch (_) { /* tanılama isteğe bağlı */ }
  return parts.join(', ');
}

/**
 * Telegram açıksa ve sohbet henüz kayıtlı değilse bulmaya çalışır ve kaydeder.
 * Dönüş: { ok, settings, error }
 */
async function ensureTelegramChat(db, configKey) {
  const settings = await loadAlertSettings(db, configKey);
  if (!telegramToken() || settings.telegramChatId) return { ok: true, settings };
  const stats = {};
  const chatId = await findTelegramChat(settings.topic, stats);
  if (!chatId) {
    const diag = await telegramDiagnostics(stats);
    return {
      ok: false,
      settings,
      error: `Telegram sohbeti bulunamadı (${diag}). Telegram'da botunuzu açın, Başlat'a basın ve bildirim kanalı adını (Kopyala ile) bota mesaj olarak gönderin, sonra tekrar deneyin.`
    };
  }
  await db.collection(SETTINGS_COLLECTION).updateOne(
    { _id: settingsId(configKey) },
    { $set: { 'adminAlerts.telegramChatId': chatId, updatedAt: new Date() } },
    { upsert: true }
  );
  cachedSettings = normalizeAlertSettings({ ...settings, telegramChatId: chatId });
  return { ok: true, settings: cachedSettings };
}

function alertChannel() {
  return telegramToken() ? 'telegram' : 'ntfy';
}

/**
 * Bildirim gönderir. Aynı anahtar için bekleme süresi dolmadan tekrar göndermez.
 * Hata fırlatmaz; bildirim hatası botun çalışmasını etkilememelidir.
 */
async function sendAlert(kind, { key, title, message, priority, tags, cooldownMs = DEFAULT_COOLDOWN_MS, settings = cachedSettings, force = false } = {}) {
  if (!force) {
    if (!settings.enabled || !settings.topic) return false;
    if (kind === 'connection' && !settings.connection) return false;
    if (kind === 'unprocessed' && !settings.unprocessedMessages) return false;
  }
  if (!settings.topic) return false;
  const dedupeKey = `${kind}:${key || title}`;
  const now = Date.now();
  if (!force && cooldownMs > 0 && now - (lastSentAt.get(dedupeKey) || 0) < cooldownMs) return false;
  lastSentAt.set(dedupeKey, now);
  try {
    if (telegramToken()) {
      if (!settings.telegramChatId) throw new Error('Telegram sohbeti henüz bağlanmadı (panelden deneme bildirimi gönderin)');
      await module.exports._internal.postToTelegram(settings.telegramChatId, { title, message });
    } else {
      await module.exports._internal.postToNtfy(settings.topic, { title, message, priority, tags });
    }
    lastAlertError = '';
    return true;
  } catch (err) {
    lastAlertError = err.message;
    console.warn(`⚠️ Yönetici bildirimi gönderilemedi (${kind}): ${err.message}`);
    return false;
  }
}

/** Bağlantı kapandığında çağrılır. 401 (çıkış) hemen, diğerleri 3 dk içinde düzelmezse bildirilir. */
function onConnectionClosed(statusCode, detail, { loggedOut = false } = {}) {
  if (loggedOut) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
    disconnectAlertSent = true;
    sendAlert('connection', {
      key: 'logged-out',
      title: 'WhatsApp oturumu kapandı, QR gerekiyor',
      message: `Bot WhatsApp'tan çıkış yaptı (kod ${statusCode}). Okuma mesajları işlenmiyor. Panelden QR okutun.\nAyrıntı: ${detail || '-'}`,
      priority: 5,
      tags: ['rotating_light'],
      cooldownMs: 60 * 1000
    });
    return;
  }
  if (disconnectTimer) return;
  disconnectTimer = setTimeout(() => {
    disconnectTimer = null;
    disconnectAlertSent = true;
    sendAlert('connection', {
      key: 'disconnected',
      title: 'WhatsApp bağlantısı koptu',
      message: `Bot 3 dakikadır WhatsApp'a bağlanamıyor (son kod ${statusCode}). Okuma mesajları işlenmiyor.\nAyrıntı: ${detail || '-'}`,
      priority: 4,
      tags: ['warning'],
      cooldownMs: 30 * 60 * 1000
    });
  }, DISCONNECT_GRACE_MS);
  if (typeof disconnectTimer.unref === 'function') disconnectTimer.unref();
}

/** Bağlantı açıldığında çağrılır; daha önce kopma bildirildiyse "düzeldi" bildirimi gönderir. */
function onConnectionOpen() {
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (disconnectAlertSent) {
    disconnectAlertSent = false;
    sendAlert('connection', {
      key: 'reconnected',
      title: 'WhatsApp bağlantısı düzeldi',
      message: 'Bot yeniden WhatsApp\'a bağlandı. Okuma mesajları tekrar işleniyor.',
      priority: 3,
      tags: ['white_check_mark'],
      cooldownMs: 0
    });
  }
}

/** Bir okuma mesajı işlenemediğinde çağrılır. */
function onUnprocessedMessage({ reason, sender, text, key }) {
  const who = sender || 'bilinmeyen üye';
  return sendAlert('unprocessed', {
    key: `${key || who}:${reason}`,
    title: 'Okuma mesajı işlenmedi',
    message: `${who}${text ? `: "${String(text).slice(0, 80)}"` : ''}\nNeden: ${reason}`,
    priority: 4,
    tags: ['warning']
  });
}

const POLL_VOTE_REASON_TEXT = Object.freeze({
  user_not_found: 'Oy veren kişi sitedeki bir üyeyle eşleşmedi (numarası sitede kayıtlı olmayabilir)',
  ambiguous_phone: 'Aynı telefon numarası sitede birden fazla üyede kayıtlı',
  ambiguous_voter_lid: 'WhatsApp kimliği sitede birden fazla üyeyle eşleşti',
  ambiguous_identity: 'Oy veren kişi birden fazla üyeyle eşleşti',
  ambiguous_push_name: 'Aynı isimde birden fazla üye var',
  missing_identity: 'Oy verenin numarası/kimliği okunamadı',
  user_create_failed: 'Otomatik üye ekleme başarısız oldu',
  invalid_date: 'Anketin tarihi anlaşılamadı',
  late_vote: 'Eski bir ankete oy verildi; sitedeki ayara göre yalnızca bugün ve dün işleniyor'
});

/** Bir anket oyu siteye işlenemediğinde çağrılır. */
function onPollVoteNotProcessed({ sender, reason, groupName }) {
  const who = sender || 'bilinmeyen üye';
  const rawReason = String(reason || 'bilinmeyen');
  const reasonText = POLL_VOTE_REASON_TEXT[rawReason] ||
    (rawReason.startsWith('sync_failed') ? `Birkaç denemeden sonra siteye yazılamadı (${rawReason.slice(13) || 'hata'})` : rawReason);
  return sendAlert('unprocessed', {
    key: `vote:${who}:${rawReason}`,
    title: 'Anket oyu siteye işlenmedi',
    message: `${who}${groupName ? ` (${groupName})` : ''}\nNeden: ${reasonText}`,
    priority: 4,
    tags: ['warning']
  });
}

/** Zamanlanmış bir gönderim (anket, ceza görseli vb.) başarısız olduğunda çağrılır. */
function onAutomationFailure({ label, groupName, reason }) {
  return sendAlert('automation', {
    key: `${label}:${groupName || ''}:${reason || ''}`,
    title: `${label || 'Otomatik gönderim'} başarısız`,
    message: `${groupName ? `Grup: ${groupName}\n` : ''}Neden: ${reason || 'bilinmeyen hata'}`,
    priority: 4,
    tags: ['warning']
  });
}

function sendTestAlert(settings = cachedSettings) {
  return sendAlert('test', {
    key: `test:${Date.now()}`,
    title: 'Deneme bildirimi',
    message: 'Hisar Kapısı okuma botu bildirimleri bu telefona gelecek.',
    priority: 3,
    tags: ['bell'],
    settings,
    force: true
  });
}

/**
 * Bot bağlı görünürken uzun süre hiçbir grup mesajı gelmemesi ("sessiz kopma")
 * durumunu tespit eder. Bu durumda WhatsApp bağlantıyı kapatmadığı için başka
 * hiçbir uyarı tetiklenmez; mesajlar sessizce kaybolur.
 */
function isInboundSilent({ lastInboundAt, now = Date.now(), thresholdMs, isConnected, trHour, activeFromHour = 8, activeToHour = 23 }) {
  if (!isConnected || !lastInboundAt || !(thresholdMs > 0)) return false;
  if (typeof trHour === 'number' && (trHour < activeFromHour || trHour >= activeToHour)) return false;
  return now - lastInboundAt >= thresholdMs;
}

function onInboundSilence(silentMinutes) {
  const hours = Math.floor(silentMinutes / 60);
  const minutes = silentMinutes % 60;
  const duration = hours > 0 ? `${hours} saat${minutes ? ` ${minutes} dk` : ''}` : `${minutes} dk`;
  return sendAlert('connection', {
    key: 'inbound-silence',
    title: 'Bot mesaj almıyor olabilir',
    message: `Bot WhatsApp'a bağlı görünüyor ama ${duration}dir gruplardan hiç mesaj gelmedi. ` +
      'Okuma mesajları işlenmiyor olabilir. Gruba bir deneme mesajı atıp tepki gelip gelmediğine bakın; ' +
      'gelmiyorsa Render loglarını kontrol edin, gerekirse panelden yeniden QR okutun.',
    priority: 4,
    tags: ['warning'],
    cooldownMs: 6 * 60 * 60 * 1000
  });
}

module.exports = {
  DEFAULT_ALERT_SETTINGS,
  TOPIC_REGEX,
  normalizeAlertSettings,
  loadAlertSettings,
  saveAlertSettings,
  sendAlert,
  sendTestAlert,
  onConnectionClosed,
  onConnectionOpen,
  onUnprocessedMessage,
  isInboundSilent,
  onInboundSilence,
  onPollVoteNotProcessed,
  onAutomationFailure,
  getLastAlertError: () => lastAlertError,
  ensureTelegramChat,
  alertChannel,
  _internal: { lastSentAt, postToNtfy, describeNtfyError, postToTelegram, telegramRequest, findTelegramChat }
};
