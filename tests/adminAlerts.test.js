'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const alerts = require('../adminAlerts');

function fakeDb() {
  const docs = new Map();
  return {
    collection: () => ({
      async findOne({ _id }) { return docs.get(_id) || null; },
      async updateOne({ _id }, { $set }) { docs.set(_id, { ...(docs.get(_id) || { _id }), ...$set }); }
    }),
    docs
  };
}

function capture() {
  const sent = [];
  alerts._internal.postToNtfy = async (topic, payload) => { sent.push({ topic, ...payload }); return true; };
  alerts._internal.lastSentAt.clear();
  return sent;
}

test('kanal adı olmadan bildirim açılamaz, geçersiz ad reddedilir', async () => {
  const db = fakeDb();
  await assert.rejects(alerts.saveAlertSettings(db, 'k1', { enabled: true }), /kanalı adı/);
  await assert.rejects(alerts.saveAlertSettings(db, 'k1', { topic: 'kısa' }), /8-64/);
  const saved = await alerts.saveAlertSettings(db, 'k1', { enabled: true, topic: 'hisarkapisi-abc12345' });
  assert.equal(saved.enabled, true);
  assert.equal(saved.connection, true);
  assert.equal(saved.unprocessedMessages, true);
});

test('kapalıyken bildirim gitmez; açıkken gider ve tekrarlar bastırılır', async () => {
  const sent = capture();
  const db = fakeDb();
  await alerts.saveAlertSettings(db, 'k2', { topic: 'hisarkapisi-abc12345', enabled: false });
  await alerts.onUnprocessedMessage({ reason: 'x', sender: 'Mehmet', text: 'Dün 20', key: 'm1' });
  assert.equal(sent.length, 0);
  await alerts.saveAlertSettings(db, 'k2', { enabled: true });
  await alerts.onUnprocessedMessage({ reason: 'x', sender: 'Mehmet', text: 'Dün 20', key: 'm1' });
  await alerts.onUnprocessedMessage({ reason: 'x', sender: 'Mehmet', text: 'Dün 20', key: 'm1' });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /Mehmet: "Dün 20"/);
  await alerts.saveAlertSettings(db, 'k2', { unprocessedMessages: false });
  await alerts.onUnprocessedMessage({ reason: 'y', sender: 'Ali', key: 'm2' });
  assert.equal(sent.length, 1);
});

test('çıkış (401) hemen bildirilir, yeniden bağlanınca düzeldi bildirimi gelir', async () => {
  const sent = capture();
  const db = fakeDb();
  await alerts.saveAlertSettings(db, 'k3', { topic: 'hisarkapisi-abc12345', enabled: true });
  alerts.onConnectionClosed(401, 'Intentional Logout', { loggedOut: true });
  await new Promise(r => setImmediate(r));
  alerts.onConnectionOpen();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(sent.map(s => s.title), ['WhatsApp oturumu kapandı, QR gerekiyor', 'WhatsApp bağlantısı düzeldi']);
});

test('kısa kopmalar (3 dk içinde düzelen) bildirim üretmez', async () => {
  const sent = capture();
  const db = fakeDb();
  await alerts.saveAlertSettings(db, 'k4', { topic: 'hisarkapisi-abc12345', enabled: true });
  alerts.onConnectionClosed(500, 'Stream Errored');
  alerts.onConnectionOpen();
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 0);
});
