'use strict';

/**
 * YouTube yeni video bildirimi
 *
 * Seçili YouTube kanallarının herkese açık RSS akışını (API anahtarı gerekmez) okur ve
 * yeni yayınlanan videoların bağlantısını, "Yeni Video Bildirimi" özelliği açık olan
 * WhatsApp gruplarına gönderir.
 *
 * - Aynı video aynı gruba bir kez gönderilir (MongoDB'de benzersiz kayıt tutulur).
 * - Sadece son VIDEO_MAX_AGE_HOURS saat içinde yayınlanan videolar gönderilir; böylece
 *   özellik ilk açıldığında eski videolar topluca gönderilmez.
 */

const DEFAULT_CHANNELS = 'UCb2NNTeDSPr2sFHrI2AwHTQ:Hisar Kapısı';
const NOTIFICATION_COLLECTION = 'youtube_video_notifications';
const FEED_TIMEOUT_MS = 10000;

function getVideoMaxAgeMs() {
  const hours = Number(process.env.YOUTUBE_NOTIFY_MAX_AGE_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 12) * 60 * 60 * 1000;
}

function parseChannels(value = process.env.YOUTUBE_NOTIFY_CHANNELS || DEFAULT_CHANNELS) {
  return String(value)
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const separator = item.indexOf(':');
      const id = (separator === -1 ? item : item.slice(0, separator)).trim();
      const name = (separator === -1 ? '' : item.slice(separator + 1)).trim();
      return { id, name: name || id };
    })
    .filter(channel => /^UC[\w-]{22}$/.test(channel.id));
}

function decodeXml(value = '') {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
    .trim();
}

function readTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXml(match[1]) : '';
}

function parseFeed(xml, channel) {
  const entries = String(xml || '').match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries
    .map(entry => {
      const videoId = readTag(entry, 'yt:videoId');
      const linkMatch = entry.match(/<link[^>]*href="([^"]+)"/);
      const link = linkMatch ? decodeXml(linkMatch[1]) : `https://www.youtube.com/watch?v=${videoId}`;
      return {
        videoId,
        title: readTag(entry, 'title'),
        channelId: channel.id,
        channelName: channel.name,
        link,
        isShort: /\/shorts\//.test(link),
        publishedAt: new Date(readTag(entry, 'published'))
      };
    })
    .filter(video => /^[\w-]{11}$/.test(video.videoId) && !Number.isNaN(video.publishedAt.getTime()));
}

async function fetchChannelVideos(channel, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channel.id)}`,
      { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0 (video-notifier)' } }
    );
    if (!response.ok) throw new Error(`YouTube akışı ${response.status} döndü`);
    return parseFeed(await response.text(), channel);
  } finally {
    clearTimeout(timer);
  }
}

async function getRecentVideos({ fetchImpl = globalThis.fetch, now = new Date(), channels = parseChannels() } = {}) {
  const maxAgeMs = getVideoMaxAgeMs();
  const videos = [];
  for (const channel of channels) {
    try {
      const channelVideos = await fetchChannelVideos(channel, fetchImpl);
      videos.push(...channelVideos.filter(video => {
        const age = now.getTime() - video.publishedAt.getTime();
        return age >= 0 && age <= maxAgeMs;
      }));
    } catch (error) {
      console.warn(`⚠️ [Video Bildirimi] ${channel.name} akışı okunamadı:`, error.message);
    }
  }
  // Eskiden yeniye: gruba yayın sırasıyla düşsün
  return videos.sort((a, b) => a.publishedAt - b.publishedAt);
}

async function getLatestVideo({ fetchImpl = globalThis.fetch, channels = parseChannels() } = {}) {
  const channel = channels[0];
  if (!channel) return null;
  const videos = await fetchChannelVideos(channel, fetchImpl);
  return videos.sort((a, b) => b.publishedAt - a.publishedAt)[0] || null;
}

function buildVideoMessage(video) {
  const kind = video.isShort ? 'yeni bir kısa video' : 'yeni bir video';
  return `🎬 *${video.channelName}* ${kind} yayınladı:\n\n*${video.title}*\n${video.link}`;
}

/**
 * Bir WhatsApp grubu için yeni videoları gönderir.
 * reserve: videoyu bu grup için "gönderildi" olarak işaretler; daha önce işaretlendiyse false döner.
 * release: gönderim başarısız olursa işareti kaldırır (sonraki turda tekrar denenir).
 */
async function notifyGroupAboutVideos({ videos, groupId, reserve, release, send }) {
  const sent = [];
  for (const video of videos) {
    const reserved = await reserve(video);
    if (!reserved) continue;
    try {
      await send(groupId, buildVideoMessage(video));
      sent.push(video.videoId);
    } catch (error) {
      await release(video).catch(() => {});
      throw error;
    }
  }
  return sent;
}

function createMongoReservation(db, { configKey, groupId }) {
  const collection = db.collection(NOTIFICATION_COLLECTION);
  const keyOf = video => `${configKey || 'default'}:${groupId}:${video.videoId}`;
  return {
    async reserve(video) {
      try {
        await collection.insertOne({
          _id: keyOf(video),
          configKey: configKey || null,
          groupId,
          videoId: video.videoId,
          title: video.title,
          channelId: video.channelId,
          sentAt: new Date()
        });
        return true;
      } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
      }
    },
    async release(video) {
      await collection.deleteOne({ _id: keyOf(video) });
    }
  };
}

module.exports = {
  DEFAULT_CHANNELS,
  NOTIFICATION_COLLECTION,
  parseChannels,
  parseFeed,
  getRecentVideos,
  getLatestVideo,
  buildVideoMessage,
  notifyGroupAboutVideos,
  createMongoReservation
};
