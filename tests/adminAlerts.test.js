'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const alerts = require('../adminAlerts');
const realPostToNtfy = alerts._internal.postToNtfy;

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

function withNtfyServer(status, body, fn) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization || '' });
      req.resume();
      req.on('end', () => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '30' });
        res.end(body);
      });
    });
    server.listen(0, '127.0.0.1', async () => {
      const prevServer = process.env.ADMIN_ALERT_NTFY_SERVER;
      process.env.ADMIN_ALERT_NTFY_SERVER = `http://127.0.0.1:${server.address().port}`;
      try { resolve(await fn(seen)); } catch (e) { reject(e); } finally {
        if (prevServer === undefined) delete process.env.ADMIN_ALERT_NTFY_SERVER; else process.env.ADMIN_ALERT_NTFY_SERVER = prevServer;
        server.close();
      }
    });
  });
}

test('ntfy hatası: anahtar kullanıldığı ve ntfy hata kodu loglanır, anahtar sızmaz', async () => {
  const prevToken = process.env.ADMIN_ALERT_NTFY_TOKEN;
  process.env.ADMIN_ALERT_NTFY_TOKEN = 'tk_testtoken123';
  try {
    await withNtfyServer(429, JSON.stringify({ code: 42909, http: 429, error: 'limit reached: too many auth failures' }), async seen => {
      const err = await realPostToNtfy('hisarkapisi-abc12345', { title: 'T', message: 'M' }).then(() => null, e => e);
      assert.ok(err);
      assert.equal(seen[0].auth, 'Bearer tk_testtoken123');
      assert.equal(seen[0].url, '/hisarkapisi-abc12345');
      assert.match(err.message, /ntfy HTTP 429 \[anahtar: var\] kod 42909/);
      assert.match(err.message, /too many auth failures/);
      assert.match(err.message, /tekrar dene: 30 sn/);
      assert.doesNotMatch(err.message, /tk_testtoken123/);
    });
  } finally {
    if (prevToken === undefined) delete process.env.ADMIN_ALERT_NTFY_TOKEN; else process.env.ADMIN_ALERT_NTFY_TOKEN = prevToken;
  }
});

test('ntfy hatası: anahtar yoksa öyle belirtilir ve test hatası panele aktarılır', async () => {
  const prevToken = process.env.ADMIN_ALERT_NTFY_TOKEN;
  delete process.env.ADMIN_ALERT_NTFY_TOKEN;
  alerts._internal.postToNtfy = realPostToNtfy;
  alerts._internal.lastSentAt.clear();
  try {
    await withNtfyServer(429, JSON.stringify({ code: 42901, http: 429, error: 'limit reached: too many requests' }), async seen => {
      const ok = await alerts.sendTestAlert({ ...alerts.DEFAULT_ALERT_SETTINGS, topic: 'hisarkapisi-abc12345' });
      assert.equal(ok, false);
      assert.equal(seen[0].auth, '');
      assert.match(alerts.getLastAlertError(), /\[anahtar: yok\] kod 42901/);
    });
  } finally {
    if (prevToken !== undefined) process.env.ADMIN_ALERT_NTFY_TOKEN = prevToken;
  }
});

test('beklenmedik anahtar biçimi uyarılır', () => {
  const msg = alerts._internal.describeNtfyError(401, '{"code":40101,"error":"unauthorized"}', { token: 'abc' });
  assert.match(msg, /tk_ ile başlamalı/);
  assert.match(msg, /kod 40101/);
});
