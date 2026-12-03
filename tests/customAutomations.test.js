'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ca = require('../customAutomations');

function fakeDb() {
  const stores = {};
  const col = name => {
    const docs = (stores[name] ||= new Map());
    return {
      async findOne({ _id }) { return docs.get(_id) || null; },
      async updateOne({ _id }, { $set }, opts) { docs.set(_id, { ...(docs.get(_id) || { _id }), ...$set }); },
      async insertOne(doc) { if (docs.has(doc._id)) { const e = new Error('dup'); e.code = 11000; throw e; } docs.set(doc._id, doc); },
      async deleteOne({ _id }) { docs.delete(_id); }
    };
  };
  return { collection: col };
}

const G1 = '120363000000000001@g.us';
const G2 = '120363000000000002@g.us';

test('varsayılan ayarlar: video kapalı, Cevşen mesajı 12:00 açık ama grubu yok', async () => {
  const s = await ca.getSettings(fakeDb(), 'k');
  assert.equal(s.videoNotifications.enabled, false);
  assert.equal(s.scheduledMessages[0].id, 'cevsen');
  assert.equal(s.scheduledMessages[0].text, '10 Bab Cevşen Hatırlatıcısı (Sistem mesajıdır.)');
  assert.deepEqual([s.scheduledMessages[0].hour, s.scheduledMessages[0].minute, s.scheduledMessages[0].groupIds], [12, 0, []]);
});

test('video ayarı: birden fazla grup seçilir, botun olmadığı grup reddedilir', async () => {
  const s = await ca.getSettings(fakeDb(), 'k');
  const ok = ca.applyVideoChange(s, { enabled: true, groupIds: [G1, G2] }, new Set([G1, G2]));
  assert.equal(ok.success, true);
  assert.deepEqual(ok.settings.videoNotifications.groupIds, [G1, G2]);
  assert.equal(ca.applyVideoChange(s, { groupIds: [G1] }, new Set([G2])).status, 403);
  assert.equal(ca.applyVideoChange(s, { groupIds: ['x'] }, null).success, false);
  assert.equal(ca.applyVideoChange(s, { enabled: 'evet' }).success, false);
});

test('zamanlanmış mesaj saatinde seçili gruplara bir kez gider', async () => {
  const db = fakeDb();
  let s = await ca.getSettings(db, 'k');
  s = ca.applyMessageChange(s, 'cevsen', { groupIds: [G1, G2] }, new Set([G1, G2])).settings;
  await ca.saveSettings(db, 'k', s);
  const sent = [];
  const send = async (g, t) => sent.push([g, t]);
  await ca.runScheduledMessages({ db, configKey: 'k', now: { hour: 11, minute: 59, slot: 'a' }, send });
  assert.equal(sent.length, 0);
  const now = { hour: 12, minute: 0, slot: '2026-12-02T12:00' };
  await ca.runScheduledMessages({ db, configKey: 'k', now, send });
  await ca.runScheduledMessages({ db, configKey: 'k', now, send });
  assert.deepEqual(sent.map(x => x[0]), [G1, G2]);

  s = ca.applyMessageChange(await ca.getSettings(db, 'k'), 'cevsen', { enabled: false }).settings;
  await ca.saveSettings(db, 'k', s);
  await ca.runScheduledMessages({ db, configKey: 'k', now: { ...now, slot: 'ertesi gün' }, send });
  assert.equal(sent.length, 2);
});

test('yeni video her seçili gruba bir kez gider; kapalıyken hiç gitmez', async () => {
  const db = fakeDb();
  const video = { videoId: 'AAAAAAAAAAA', title: 'Video', channelName: 'Hisar Kapısı', link: 'https://youtu.be/AAAAAAAAAAA', isShort: false };
  const getRecentVideos = async () => [video];
  const sent = [];
  const send = async (g, t) => sent.push(g);
  assert.deepEqual(await ca.runVideoNotifications({ db, configKey: 'k', send, getRecentVideos }), []);

  let s = ca.applyVideoChange(await ca.getSettings(db, 'k'), { enabled: true, groupIds: [G1, G2] }).settings;
  await ca.saveSettings(db, 'k', s);
  await ca.runVideoNotifications({ db, configKey: 'k', send, getRecentVideos });
  await ca.runVideoNotifications({ db, configKey: 'k', send, getRecentVideos });
  assert.deepEqual(sent, [G1, G2]);
});

test('mesaj ekleme, düzenleme ve silme doğrulanır', async () => {
  const s = await ca.getSettings(fakeDb(), 'k');
  const created = ca.applyMessageChange(s, 'aksam-hatirlatma', { text: 'Akşam okuması', hour: 21, minute: 30, enabled: true }, null, { create: true });
  assert.equal(created.success, true);
  assert.equal(ca.applyMessageChange(created.settings, 'aksam-hatirlatma', { hour: 25 }).success, false);
  assert.equal(ca.applyMessageChange(created.settings, 'yok', { enabled: true }).status, 404);
  assert.equal(ca.removeMessage(created.settings, 'aksam-hatirlatma').settings.scheduledMessages.length, 1);
});
