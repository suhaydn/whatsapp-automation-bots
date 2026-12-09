'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../maneviyat');
const { voteLogicalDay, isVoteDateAllowed } = require('../readingSync');

const full = { status: 'okudum', amount: 15, quranPages: 1, cevsenBab: 10, targetMet: true };
const double = { status: 'okudum', amount: 30, quranPages: 2, cevsenBab: 20, targetMet: true };

function week(entries) {
  return new Map(Object.entries(entries));
}

test('günlük puan: hedefi 1 kez tamamlayan 10, 2 kez tamamlayan 20 puan', () => {
  assert.equal(m.dailyPoints(full), 30);
  assert.equal(m.dailyPoints(double), 60);
  assert.equal(m.dailyPoints({ status: 'okudum', amount: 40, quranPages: 3, cevsenBab: 30, targetMet: true }), 60);
  assert.equal(m.dailyPoints({ status: 'okudum', quranPages: 2, cevsenBab: 10, targetMet: false }), 30);
  assert.equal(m.dailyPoints({ status: 'okudum', amount: 15, quranPages: 0, cevsenBab: 10, targetMet: false }), 20);
  assert.equal(m.dailyPoints({ status: 'okudum', amount: 25, quranPages: 1, cevsenBab: 10, targetMet: true }), 30, '25 sayfa hâlâ 10 puan');
  assert.equal(m.dailyPoints({ status: 'okudum' }), 30, 'elle girilen okudum tam gün sayılır');
  assert.equal(m.dailyPoints(undefined), 0);
});

test('haftalık: 7 gün tam → ceza yok; 1 gün eksik → WANTED; 2 gün eksik → WANTED; 3 gün eksik → BUSTED', () => {
  const days = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'];
  const make = missing => week(Object.fromEntries(days.slice(missing).map(d => [d, full])));
  const level = missing => m.weeklyPenaltyLevel(m.weeklyScore({ day: '2026-12-13', statusesByDate: make(missing) }));
  assert.equal(level(0), null);
  assert.equal(level(1), 'WANTED');
  assert.equal(level(2), 'WANTED');
  assert.equal(level(3), 'BUSTED');
});

test('haftalık: fazla okuma yalnızca bir önceki günü telafi eder', () => {
  const half = { status: 'okudum', amount: 15, quranPages: 0, cevsenBab: 10, targetMet: false }; // 20 puan
  const base = { '2026-12-07': full, '2026-12-08': full, '2026-12-09': full, '2026-12-10': full, '2026-12-11': full, '2026-12-12': full, '2026-12-13': full };
  // Salı 20 puan, Çarşamba 60 puan → Salı'nın 10 puanlık açığı kapanır.
  const nextDay = m.weeklyScore({ day: '2026-12-13', statusesByDate: week({ ...base, '2026-12-08': half, '2026-12-09': double }) });
  assert.equal(nextDay.points, 210);
  // Pazartesi hiç yok, Cuma 60 puan → Pazartesi telafi edilmez (180 → WANTED).
  const farDay = m.weeklyScore({ day: '2026-12-13', statusesByDate: week({ ...base, '2026-12-07': undefined, '2026-12-11': double }) });
  assert.equal(farDay.points, 180);
  assert.equal(m.weeklyPenaltyLevel(farDay), 'WANTED');
  // Pazartesi hiç yok, Salı 60 puan → Pazartesi tamamen kapanır.
  const tuesday = m.weeklyScore({ day: '2026-12-13', statusesByDate: week({ ...base, '2026-12-07': undefined, '2026-12-08': double }) });
  assert.equal(tuesday.points, 210);
  // Fazla puan haftalık hedefi aşmaz.
  const allDouble = m.weeklyScore({ day: '2026-12-13', statusesByDate: week(Object.fromEntries(Object.keys(base).map(d => [d, double]))) });
  assert.equal(allDouble.points, 210);
});

test('haftalık: küçük açık (bir gün Kuran unutuldu) ceza getirmez', () => {
  const days = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'];
  const statuses = week(Object.fromEntries(days.map(d => [d, full])));
  statuses.set('2026-12-09', { ...full, quranPages: 0, targetMet: false });
  assert.equal(m.weeklyPenaltyLevel(m.weeklyScore({ day: '2026-12-13', statusesByDate: statuses })), null);
});

test('haftalık: takip hafta ortasında başladıysa hedef orantılı', () => {
  const score = m.weeklyScore({
    day: '2026-12-13',
    statusesByDate: week({ '2026-12-09': full, '2026-12-10': full, '2026-12-11': full, '2026-12-12': full, '2026-12-13': full }),
    trackingStartDate: '2026-12-09'
  });
  assert.equal(score.target, 150);
  assert.equal(score.points, 150);
  assert.equal(m.weeklyPenaltyLevel(score), null);
});

test('geç oy: yalnızca bugün ve dün işlenir (today_yesterday)', () => {
  assert.equal(isVoteDateAllowed('2026-12-09', 'today_yesterday', '2026-12-09'), true);
  assert.equal(isVoteDateAllowed('2026-12-08', 'today_yesterday', '2026-12-09'), true);
  assert.equal(isVoteDateAllowed('2026-12-04', 'today_yesterday', '2026-12-09'), false);
  assert.equal(isVoteDateAllowed('2026-12-08', 'today', '2026-12-09'), false);
  assert.equal(isVoteDateAllowed('2026-12-01', 'all', '2026-12-09'), true);
  assert.equal(isVoteDateAllowed('2026-12-01', undefined, '2026-12-09'), true);
});

test('oy günü 02:00 sınırına göre belirlenir', () => {
  assert.equal(voteLogicalDay({ updatedAt: '2026-12-10 01:59:00' }), '2026-12-09');
  assert.equal(voteLogicalDay({ updatedAt: '2026-12-10 02:00:00' }), '2026-12-10');
});
