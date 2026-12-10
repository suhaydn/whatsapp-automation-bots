'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../maneviyat');
const { voteLogicalDay, isVoteDateAllowed } = require('../readingSync');

// 11 Aralık'tan itibaren tam gün: Risale 15, Kuran 1, Cevşen 10, Tesbihat 5.
const full = { status: 'okudum', amount: 15, quranPages: 1, cevsenBab: 10, tesbihatVakit: 5, targetMet: true };
const days = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'];

function week(entries) {
  return new Map(Object.entries(entries));
}

test('günlük puan: 4 bölüm eşit ağırlık, hedefe oranla, hedefin üstü sayılmaz', () => {
  assert.equal(m.dailyPoints(full, '2026-12-14'), 30);
  assert.equal(m.dailyPoints({ ...full, amount: 40, cevsenBab: 30 }, '2026-12-14'), 30, 'hedef üstü 30\'u geçmez');
  // Risale 10/15, Kuran 1/1, Cevşen 5/10, Tesbihat 1/5 → (0,667 + 1 + 0,5 + 0,2) / 4 × 30
  assert.equal(m.dailyPoints({ status: 'okudum', amount: 10, quranPages: 1, cevsenBab: 5, tesbihatVakit: 1, targetMet: false }, '2026-12-14'), 17.75);
  assert.equal(m.dailyPoints({ status: 'okudum' }, '2026-12-14'), 30, 'elle girilen okudum tam gün sayılır');
  assert.equal(m.dailyPoints(undefined, '2026-12-14'), 0);
});

test('günlük puan: Tesbihat 11 Aralık öncesinde (kayıtta yoksa) hesaba katılmaz', () => {
  const old = { status: 'okudum', amount: 15, quranPages: 1, cevsenBab: 10, targetMet: true };
  assert.equal(m.dailyPoints(old, '2026-12-09'), 30);
  assert.equal(m.dailyPoints(old, '2026-12-11'), 22.5, '11 Aralık\'tan itibaren Tesbihat yoksa 0 sayılır');
});

test('günlük puan: quranExempt üyede Kuran puandan çıkar, kalan 3 bölüm eşit', () => {
  const noQuran = { status: 'okudum', amount: 15, quranPages: 0, cevsenBab: 10, tesbihatVakit: 5, targetMet: false };
  assert.equal(m.dailyPoints(noQuran, '2026-12-14'), 22.5);
  assert.equal(m.dailyPoints(noQuran, '2026-12-14', { quranExempt: true }), 30);
});

test('haftalık: 7 gün tam → ceza yok; 1 gün eksik → WANTED; 2 gün eksik → WANTED; 3 gün eksik → BUSTED', () => {
  const make = missing => week(Object.fromEntries(days.slice(missing).map(d => [d, full])));
  const level = missing => m.weeklyPenaltyLevel(m.weeklyScore({ day: '2026-12-20', statusesByDate: make(missing) }));
  assert.equal(level(0), null);
  assert.equal(level(1), 'WANTED');
  assert.equal(level(2), 'WANTED');
  assert.equal(level(3), 'BUSTED');
});

test('haftalık: fazla okuma başka güne aktarılmaz', () => {
  const statuses = week(Object.fromEntries(days.map(d => [d, full])));
  statuses.delete('2026-12-14');
  statuses.set('2026-12-15', { ...full, amount: 45, cevsenBab: 30 });
  const score = m.weeklyScore({ day: '2026-12-20', statusesByDate: statuses });
  assert.equal(score.points, 180);
  assert.equal(m.weeklyPenaltyLevel(score), 'WANTED');
});

test('haftalık: küçük açık (bir gün 1 vakit tesbihat eksik) ceza getirmez', () => {
  const statuses = week(Object.fromEntries(days.map(d => [d, full])));
  statuses.set('2026-12-16', { ...full, tesbihatVakit: 4, targetMet: false });
  assert.equal(m.weeklyPenaltyLevel(m.weeklyScore({ day: '2026-12-20', statusesByDate: statuses })), null);
});

test('haftalık: takip hafta ortasında başladıysa hedef orantılı', () => {
  const score = m.weeklyScore({
    day: '2026-12-20',
    statusesByDate: week(Object.fromEntries(days.slice(2).map(d => [d, full]))),
    trackingStartDate: '2026-12-16'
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
