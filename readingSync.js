// WhatsApp oylarından okuma durumuna dönüşüm; RoTaKip sunucusundan bağımsızdır.
const bcrypt = require('bcryptjs');
const { randomUUID } = require('crypto');
const { ObjectId, Int32 } = require('mongodb');
const {
  validateTextVoteSelectedOptions,
  isValidIsoDate
} = require('./readingVoteValidation');
const { normalizeVoterLid, voterLidVariants } = require('./whatsappIdentity');
const maneviyat = require('./maneviyat');

function trDate(value = new Date()) {
  return new Date(new Date(value).getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Oyun verildiği okuma günü (TR saatiyle, gün 02:00'de kapanır).
 * voteDoc.updatedAt "YYYY-MM-DD HH:mm:ss" (TR) biçimindedir; yoksa şimdiki zaman kullanılır.
 */
function voteLogicalDay(voteDoc, now = new Date()) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2})/.exec(String(voteDoc?.updatedAt || ''));
  if (match) {
    const hour = Number(match[2]);
    if (hour >= 2) return match[1];
    const d = new Date(`${match[1]}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return trDate(new Date(new Date(now).getTime() - 2 * 60 * 60 * 1000));
}

/** Sitedeki düzenleme politikasına göre oyun işlenebileceği günler. */
function isVoteDateAllowed(dateStr, policy, todayKey) {
  if (policy !== 'today' && policy !== 'today_yesterday') return true;
  if (!dateStr || !todayKey) return true;
  if (dateStr >= todayKey) return true; // gelecek tarihli başlıklar mevcut davranışla işlenir
  if (policy === 'today') return false;
  const d = new Date(`${todayKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return dateStr === d.toISOString().slice(0, 10);
}

function createReadingSync({
  db,
  onPromotion = () => {},
  getScope = async () => ({}),
  getGroupConfig = async () => null,
  clearUnresolvedVoterLid = async () => {},
  onPollVoteIssue = () => {}
}) {
  // Siteye işlenemeyen anket oylarını yöneticiye bildirmek için (Telegram/ntfy).
  function reportPollVoteIssue(vote, reason) {
    try {
      const selected = Array.isArray(vote?.selectedOptions) ? vote.selectedOptions : [];
      if (selected.length === 0) return; // geri çekilen oy için bildirim gerekmez
      void Promise.resolve(onPollVoteIssue({ vote, reason })).catch(() => {});
    } catch (_) { /* bildirim hatası senkronizasyonu etkilemez */ }
  }
  const MAX_SYNC_ATTEMPTS = 6;
  function getGroupCollections(groupId) {
    return {
      users: db.collection(`users_${groupId}`),
      readingStatuses: db.collection(`readingstatuses_${groupId}`)
    };
  }
  const LEAGUES = [
    { name: 'Bronz', min: 0, max: 5 },
    { name: 'Gümüş', min: 5, max: 10 },
    { name: 'Altın', min: 10, max: 20 },
    { name: 'İnci', min: 20, max: 40 },
    { name: 'Safir', min: 40, max: 60 },
    { name: 'Zümrüt', min: 60, max: 100 },
    { name: 'Elmas', min: 100, max: 150 },
    { name: 'Yakut', min: 150, max: 200 },
    { name: 'Mercan', min: 200, max: 365 },
    { name: 'Pırlanta', min: 365, max: 9999 }
  ];

  /**
   * Verilen okudum sayısına göre ligin adını ve min değerini döndürür.
   * @param {number} okudumCount
   * @returns {{ name: string, min: number, max: number }}
   */
  function calculateUserLeague(okudumCount) {
    return LEAGUES.find(l => okudumCount >= l.min && okudumCount < l.max) || LEAGUES[LEAGUES.length - 1];
  }

  function formatPhoneNumber(phoneStr) {
    if (!phoneStr) return '';
    let digits = String(phoneStr).replace(/\D/g, '');
    if (!digits) return '';

    if (digits.startsWith('0090')) {
      digits = digits.substring(2);
    } else if (digits.startsWith('0') && digits.length === 11) {
      digits = '90' + digits.substring(1);
    } else if (digits.length === 10 && digits.startsWith('5')) {
      digits = '90' + digits;
    }
    return digits;
  }

  async function checkAndQueueLeaguePromotion(user, groupId, groupName, dateStr) {
    try {
      const { readingStatuses } = getGroupCollections(groupId);
      const userId = String(user._id);

      // Kullanıcının toplam okudum sayısını hesapla
      const okudumCount = await readingStatuses.countDocuments({ userId, status: 'okudum' });

      // Mevcut liği bul
      const currentLeague = calculateUserLeague(okudumCount);

      // Bronz (min=0) başlangıç ligi — kutlanmaz
      if (currentLeague.min === 0) return;

      // lastCongratulatedLeague alanını oku (yoksa 'Bronz' varsay)
      const lastC = (user.lastCongratulatedLeague != null && String(user.lastCongratulatedLeague).trim() !== '')
        ? String(user.lastCongratulatedLeague).trim()
        : 'Bronz';

      // Zaten bu lig kutlandıysa çık
      if (currentLeague.name === lastC) return;

      // Lig sıralaması kontrolü (gerileme durumunda kutlama yapma)
      const rCur = LEAGUES.findIndex(l => l.name === currentLeague.name);
      const rLast = LEAGUES.findIndex(l => l.name === lastC);
      if (rCur < rLast) return;

      // Lig atlama tarihi: okumanın tarihi
      const promotionDate = dateStr || trDate();

      // Kuyruğa ekle (upsert: aynı userId+groupId+league kombinasyonu varsa güncelle, yoksa ekle)
      await db.collection("pending_league_congratulations").findOneAndUpdate(
        { userId, groupId, league: currentLeague.name },
        {
          $set: {
            name: user.name || '',
            phone: user.phone || '',
            groupName: groupName || groupId,
            leagueMin: currentLeague.min,
            promotionDate,
            status: 'pending'
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        { upsert: true, returnDocument: 'after' }
      );

      onPromotion(groupId);
      console.log(`🏆 Lig Atlama Kuyruğu: ${user.name} (${user.phone}) → ${currentLeague.name} ligi. (Grup: ${groupId}, Tarih: ${promotionDate})`);
    } catch (err) {
      // Aynı lig zaten kuyruktaysa devam et; diğer hatalarda oy yeniden denensin.
      if (err.code !== 11000) {
        throw err;
      }
    }
  }

  // Anket başlığından (title) tarih çıkarma fonksiyonu (Örn: "4 Ağustos", "04.08.2026", "2026-08-04")
  function extractDateFromPollTitle(title, referenceYear) {
    if (!title || typeof title !== 'string') return null;
    const cleanedTitle = title.trim();
    const year = referenceYear || Number(trDate().slice(0, 4));

    // Pattern 1: ISO Format "YYYY-MM-DD"
    const isoMatch = cleanedTitle.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (isoMatch) {
      const y = isoMatch[1];
      const m = String(isoMatch[2]).padStart(2, '0');
      const d = String(isoMatch[3]).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }

    // Pattern 2: Sayısal "DD.MM.YYYY" veya "DD.MM"
    const numMatch = cleanedTitle.match(/(\d{1,2})[-/.](\d{1,2})(?:[-/.](20\d{2}))?/);
    if (numMatch) {
      const d = String(numMatch[1]).padStart(2, '0');
      const m = String(numMatch[2]).padStart(2, '0');
      const y = numMatch[3] || String(year);
      if (parseInt(m, 10) >= 1 && parseInt(m, 10) <= 12 && parseInt(d, 10) >= 1 && parseInt(d, 10) <= 31) {
        return `${y}-${m}-${d}`;
      }
    }

    // Pattern 3: Türkçe Ay İsimli Format ("4 Ağustos", "04 Ağustos 2026")
    const monthMap = {
      'ocak': '01', 'subat': '02', 'şubat': '02', 'mart': '03', 'nisan': '04',
      'mayis': '05', 'mayıs': '05', 'haziran': '06', 'temmuz': '07', 'agustos': '08',
      'ağustos': '08', 'eylul': '09', 'eylül': '09', 'ekim': '10', 'kasim': '11',
      'kasım': '11', 'aralik': '12', 'aralık': '12'
    };

    const trMatch = cleanedTitle.match(/(\d{1,2})\s+([a-zA-ZçğıöşüÇĞİÖŞÜ]+)(?:\s+(20\d{2}))?/i);
    if (trMatch) {
      const dayStr = String(trMatch[1]).padStart(2, '0');
      const monthName = trMatch[2].toLocaleLowerCase('tr-TR');
      const yStr = trMatch[3] || String(year);

      if (monthMap[monthName]) {
        return `${yStr}-${monthMap[monthName]}-${dayStr}`;
      }
    }

    return null;
  }

  /** polls.createdAt (Date veya eski string) → TR günü "YYYY-MM-DD" */
  function pollCreatedAtToDateStr(createdAt) {
    if (!createdAt) return null;

    if (createdAt instanceof Date) {
      if (Number.isNaN(createdAt.getTime())) return null;
      return trDate(createdAt);
    }

    const raw = String(createdAt).trim();
    if (!raw) return null;

    // Eski string biçim: "2026-08-04 12:43:07"
    const spaceDate = raw.split(' ')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(spaceDate) && !raw.includes('T')) {
      return spaceDate;
    }

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    return trDate(parsed);
  }

  /** selectedOptions[0] → finite sayı; değilse null */
  function parseAmountFromSelectedOptions(selectedOptions) {
    if (!Array.isArray(selectedOptions) || !selectedOptions.length) return null;
    const n = Number(String(selectedOptions[0]).trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  /** Log için: miktar varsa sayı, yoksa 'okudum' */
  function waSyncAmountLabel(selectedOptions) {
    const amount = parseAmountFromSelectedOptions(selectedOptions);
    return amount != null ? String(amount) : 'okudum';
  }

  /** readingstatuses upsert: status + opsiyonel amount */
  async function upsertReadingStatusWithAmount(readingStatuses, userId, dateStr, selectedOptions) {
    const amount = parseAmountFromSelectedOptions(selectedOptions);
    const update = {
      $set: { userId, date: dateStr, status: 'okudum', updatedAt: new Date() }
    };
    if (amount != null) {
      update.$set.amount = amount;
    } else {
      update.$unset = { amount: 1 };
    }
    await readingStatuses.findOneAndUpdate(
      { userId, date: dateStr },
      update,
      { upsert: true, returnDocument: 'after' }
    );
    return amount;
  }

  /** Ofis Maneviyat anketi: Risale (amount), Kuran ve Cevşen ayrı alanlara yazılır. */
  // Maneviyat günlük iki ankete bölünmüştür (Risale / Kuran-Cevşen-Tesbihat). Bir anketin
  // oyu yalnızca o anketin kapsadığı alanları değiştirir; diğer anketin değerleri korunur.
  function maneviyatPollCategories(poll) {
    const categories = maneviyat.categoriesInOptions(poll?.options);
    return categories.length > 0 ? categories : maneviyat.CATEGORIES.map(category => category.key);
  }

  function amountsFromRecord(record) {
    const amounts = {};
    for (const category of maneviyat.CATEGORIES) {
      const value = record ? record[category.field] : null;
      amounts[category.key] = value == null ? null : Number(value) || 0;
    }
    return amounts;
  }

  function maneviyatRecordHasValues(amounts) {
    return maneviyat.CATEGORIES.some(category => Number(amounts[category.key]) > 0);
  }

  async function writeManeviyatRecord(readingStatuses, userId, dateStr, amounts, user) {
    const targetMet = maneviyat.isTargetMet(amounts, dateStr, user);
    const set = { userId, date: dateStr, status: 'okudum', targetMet, updatedAt: new Date() };
    const unset = {};
    for (const category of maneviyat.CATEGORIES) {
      const value = amounts[category.key];
      // Risale 0 ise amount alanı hiç yazılmaz; diğer bölümlerde null = alan yok.
      const empty = value == null || (category.field === 'amount' && !(Number(value) > 0));
      if (empty) {
        unset[category.field] = 1;
      } else {
        set[category.field] = Number(value) || 0;
      }
    }
    const update = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;
    await readingStatuses.findOneAndUpdate(
      { userId, date: dateStr },
      update,
      { upsert: true, returnDocument: 'after' }
    );
    return { ...amounts, targetMet };
  }

  async function upsertManeviyatReadingStatus(readingStatuses, userId, dateStr, selectedOptions, user = null, poll = null) {
    const parsed = maneviyat.parseSelection(selectedOptions, dateStr, user);
    const categories = maneviyatPollCategories(poll);
    const existing = await readingStatuses.findOne({ userId, date: dateStr });
    const amounts = amountsFromRecord(existing);
    for (const key of categories) {
      amounts[key] = parsed[key];
    }
    // Tesbihat ankete eklendiği günden itibaren her zaman yazılır (işaretlenmediyse 0);
    // önceki günlerde yalnızca işaretlendiyse yazılır.
    if (categories.includes('tesbihat') && !(parsed.tesbihat > 0) && dateStr < maneviyat.TESBIHAT_START_DATE) {
      amounts.tesbihat = null;
    }
    // Risale anketinde oy verilmeyen bölümler (Kuran/Cevşen) henüz yoksa 0 yazılır ki
    // kayıt anket kaydı olarak tanınsın.
    if (amounts.kuran == null) amounts.kuran = 0;
    if (amounts.cevsen == null) amounts.cevsen = 0;
    return writeManeviyatRecord(readingStatuses, userId, dateStr, amounts, user);
  }

  /** Oy geri çekildi: yalnızca o anketin alanları silinir; hiçbir değer kalmazsa kayıt silinir. */
  async function removeManeviyatPollPart(readingStatuses, userId, dateStr, user, poll) {
    const existing = await readingStatuses.findOne({ userId, date: dateStr });
    if (!existing) return 'kayıt yok';
    const categories = maneviyatPollCategories(poll);
    const amounts = amountsFromRecord(existing);
    for (const key of categories) amounts[key] = key === 'kuran' || key === 'cevsen' ? 0 : null;
    if (!maneviyatRecordHasValues(amounts)) {
      await readingStatuses.findOneAndDelete({ userId, date: dateStr });
      return 'silindi';
    }
    const result = await writeManeviyatRecord(readingStatuses, userId, dateStr, amounts, user);
    return `${categories.join('/')} kaldırıldı → ${maneviyat.formatAmounts(result)}`;
  }

  /** Oy geri çekildiğinde anket türüne göre kaydı günceller/siler; log etiketi döner. */
  async function removePollReading(poll, readingStatuses, userId, dateStr, user = null) {
    if (isManeviyatPoll(poll)) {
      return removeManeviyatPollPart(readingStatuses, userId, dateStr, user, poll);
    }
    await readingStatuses.findOneAndDelete({ userId, date: dateStr });
    return 'silindi';
  }

  const MANEVIYAT_OPTION_SET = new Set(maneviyat.ALL_OPTIONS);
  function isManeviyatPoll(poll) {
    if (poll?.pollMode === maneviyat.POLL_MODE) return true;
    // Telefondan elle aynı seçeneklerle açılan anketler de tanınsın.
    const options = Array.isArray(poll?.options) ? poll.options : [];
    return options.length > 0 && options.every(option => MANEVIYAT_OPTION_SET.has(String(option).trim()));
  }

  /** Anket türüne göre doğru kayıt biçimini seçer; log etiketi döner. */
  async function upsertPollReading(poll, readingStatuses, userId, dateStr, selectedOptions, user = null) {
    if (isManeviyatPoll(poll)) {
      const parsed = await upsertManeviyatReadingStatus(readingStatuses, userId, dateStr, selectedOptions, user, poll);
      return `${maneviyat.formatAmounts(parsed)}${parsed.targetMet ? ' ✅' : ' (eksik)'}`;
    }
    await upsertReadingStatusWithAmount(readingStatuses, userId, dateStr, selectedOptions);
    return waSyncAmountLabel(selectedOptions);
  }

  function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  async function findLimited(usersCollection, filter, limit = 2) {
    return usersCollection.find(filter).limit(limit).toArray();
  }

  async function findUserByPhoneOrVoterLid(usersCollection, phone, voterLid) {
    const phoneMatches = phone
      ? await findLimited(usersCollection, { phone }, 2)
      : [];
    if (phoneMatches.length > 1) return { user: null, reason: 'ambiguous_phone' };

    const lidVariants = voterLidVariants(voterLid);
    const lidMatches = lidVariants.length > 0
      ? await findLimited(usersCollection, { voterLid: { $in: lidVariants } }, 2)
      : [];
    if (lidMatches.length > 1) return { user: null, reason: 'ambiguous_voter_lid' };

    if (phoneMatches.length === 1 && lidMatches.length === 1 &&
        String(phoneMatches[0]._id) !== String(lidMatches[0]._id)) {
      return { user: null, reason: 'ambiguous_identity' };
    }
    if (phoneMatches.length === 1) return { user: phoneMatches[0], matchedBy: 'phone' };
    if (lidMatches.length === 1) return { user: lidMatches[0], matchedBy: 'voterLid' };
    return { user: null, reason: 'user_not_found' };
  }

  async function findUniqueUserByPushName(usersCollection, pushName) {
    const nameHint = pushName != null ? String(pushName).trim() : '';
    if (!nameHint) return { user: null, reason: 'user_not_found' };
    const byName = await findLimited(usersCollection, {
      name: { $regex: `^${escapeRegex(nameHint)}$`, $options: 'i' }
    }, 2);
    if (byName.length === 1) return { user: byName[0], matchedBy: 'unique_push_name' };
    if (byName.length > 1) return { user: null, reason: 'ambiguous_push_name' };
    return { user: null, reason: 'user_not_found' };
  }

  async function isAutoUserProvisioningEnabled(voteDoc, source) {
    if (!voteDoc?.groupId || !voteDoc?.readingGroupId || !voteDoc?.configKey) return false;
    const config = await getGroupConfig({
      groupId: voteDoc.groupId,
      readingGroupId: voteDoc.readingGroupId,
      configKey: voteDoc.configKey
    });
    const featureKey = source === 'poll'
      ? 'pollAutoUserProvisioningEnabled'
      : 'messageAutoUserProvisioningEnabled';
    const detectorKey = source === 'poll'
      ? 'voteTrackingEnabled'
      : 'messageReadingEnabled';
    return config?.features?.[detectorKey] === true && config.features[featureKey] === true;
  }

  async function usernameExists(usersCollection, username) {
    const matches = await findLimited(usersCollection, {
      username: { $regex: `^${escapeRegex(username)}$`, $options: 'i' }
    }, 1);
    return matches.length > 0;
  }

  async function nextAvailableUsername(usersCollection, baseUsername) {
    const base = String(baseUsername || '').trim();
    for (let suffix = 1; suffix <= 10000; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base}-${suffix}`;
      if (!(await usernameExists(usersCollection, candidate))) return candidate;
    }
    throw new Error('Benzersiz otomatik kullanıcı adı üretilemedi.');
  }

  async function createAutomaticUser(usersCollection, { phone, voterLid, pushName }) {
    const identity = phone || voterLid;
    if (!identity) return { user: null, reason: 'missing_identity' };

    const displayName = String(pushName || identity).trim() || identity;
    const passwordHash = await bcrypt.hash(identity, 12);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const identityMatch = await findUserByPhoneOrVoterLid(usersCollection, phone, voterLid);
      if (identityMatch.user || identityMatch.reason !== 'user_not_found') return identityMatch;

      const username = await nextAvailableUsername(usersCollection, displayName);
      const user = {
        _id: new ObjectId(),
        name: displayName,
        profileImage: '/images/default.png',
        username,
        userpassword: passwordHash,
        authority: 'member',
        visibility: 'aktif',
        loginStreak: new Int32(0),
        lastLoginDate: null,
        lastCongratulatedLeague: 'Bronz',
        phone: phone || null
      };
      if (voterLid) user.voterLid = voterLid;

      try {
        await usersCollection.insertOne(user);
        return { user, matchedBy: 'auto_created', created: true };
      } catch (error) {
        if (error?.code !== 11000 || attempt === 4) throw error;
      }
    }
    return { user: null, reason: 'user_create_failed' };
  }

  async function resolveReadingUser(usersCollection, {
    phone,
    voterLid,
    pushName,
    positiveReading,
    autoProvisioning,
    allowLegacyPushName
  }) {
    let match = await findUserByPhoneOrVoterLid(usersCollection, phone, voterLid);
    if (!match.user && match.reason !== 'user_not_found') return match;

    // Otomasyon kapalıyken metin mesajlarının mevcut tekil pushName davranışını koru.
    if (!match.user && !autoProvisioning && allowLegacyPushName) {
      match = await findUniqueUserByPushName(usersCollection, pushName);
    }

    if (!match.user && autoProvisioning && positiveReading) {
      match = await createAutomaticUser(usersCollection, { phone, voterLid, pushName });
    }

    if (match.user && autoProvisioning && positiveReading && match.user.visibility !== 'aktif') {
      await usersCollection.updateOne(
        { _id: match.user._id },
        { $set: { visibility: 'aktif' } }
      );
      match.user.visibility = 'aktif';
      match.activated = true;
    }

    return match;
  }

  async function clearResolvedVoterLid(voteDoc, voterLid, phone) {
    if (!voterLid) return;
    await clearUnresolvedVoterLid({
      configKey: voteDoc.configKey,
      readingGroupId: voteDoc.readingGroupId,
      groupId: voteDoc.groupId,
      voterLid,
      // Yalnızca LID ile otomatik oluşturulan üye, gerçek kişi doğrulanana
      // kadar yönetici inceleme listesinde kalmalıdır.
      preserveAutoProvisionedLidOnly: !phone
    });
  }

  function resolvePollDate(poll, voteDoc) {
    // Tarih tespiti öncelik sırası:
    // 1. Anket Başlığı (poll.title) -> Örn: "4 Ağustos" -> "2026-08-04"
    // 2. Anket Oluşturulma Tarihi (poll.createdAt, Date) -> TR günü "2026-08-04"
    // 3. Oy Güncellenme Tarihi (voteDoc.updatedAt) -> Örn: "2026-08-04 12:25:30" -> "2026-08-04"
    // 4. Bugünün Tarihi
    const createdAtDateStr = pollCreatedAtToDateStr(poll && poll.createdAt);
    let referenceYear = Number(trDate().slice(0, 4));
    if (createdAtDateStr) {
      const yearFromCreatedAt = parseInt(createdAtDateStr.slice(0, 4), 10);
      if (Number.isFinite(yearFromCreatedAt)) referenceYear = yearFromCreatedAt;
    }

    let dateStr = null;
    if (poll && poll.title) {
      dateStr = extractDateFromPollTitle(poll.title, referenceYear);
    }

    if (!dateStr && createdAtDateStr) {
      dateStr = createdAtDateStr;
    }

    if (!dateStr && voteDoc && voteDoc.updatedAt) {
      dateStr = voteDoc.updatedAt.split(' ')[0];
    }

    if (!dateStr) {
      dateStr = trDate();
    }
    return dateStr;
  }

  // Oy değişikliğini okuma durumuna (readingstatuses_<groupId>) senkronize eden fonksiyon
  // selectedOptions dizisine bakarak karar verir:
  //   - selectedOptions.length > 0  → "okudum" ekle
  //   - selectedOptions.length === 0 → "okudum" sil (oy geri çekilmiş)
  async function syncPollVoteToReadingStatus(voteDoc) {
    if (!voteDoc || !voteDoc.pollId) return { success: false, reason: 'invalid_vote' };

    // Telefon varsa önce onu, yoksa WhatsApp LID kimliğini kullan.
    const rawPhone = voteDoc.voterPhone || '';
    const phone = formatPhoneNumber(rawPhone);
    const voterLid = normalizeVoterLid(voteDoc.voterLid);
    if (!phone && !voterLid) return { success: false, reason: 'missing_identity' };

    // İlgili anketi aynı bot, okuma grubu ve WhatsApp grubu kapsamında bul.
    const pollFilter = { pollId: voteDoc.pollId };
    if (voteDoc.configKey) pollFilter.configKey = voteDoc.configKey;
    if (voteDoc.readingGroupId) pollFilter.readingGroupId = voteDoc.readingGroupId;
    if (voteDoc.groupId) pollFilter.groupId = voteDoc.groupId;
    const poll = await db.collection("polls").findOne(pollFilter);

    const dateStr = resolvePollDate(poll, voteDoc);

    // Sitedeki "Üyelerin Düzenleyebileceği Günler" ayarı anket oylarına da uygulanır.
    const policyGroupId = voteDoc.readingGroupId || poll?.readingGroupId;
    if (policyGroupId) {
      const policyGroup = await db.collection("usergroups").findOne(
        { groupId: policyGroupId },
        { projection: { readingEditPolicy: 1 } }
      );
      if (!isVoteDateAllowed(dateStr, policyGroup?.readingEditPolicy, voteLogicalDay(voteDoc))) {
        console.warn(`⏰ WA anket: geç oy işlenmedi (${dateStr}, politika: ${policyGroup?.readingEditPolicy}) ${policyGroupId}`);
        return { success: false, reason: 'late_vote' };
      }
    }

    // Oy verilmiş mi kontrol et (selectedOptions dizisi dolu mu?)
    // Maneviyat anketinde tanınan en az bir seçenek olmalı.
    const hasVoted = Array.isArray(voteDoc.selectedOptions) && voteDoc.selectedOptions.length > 0 &&
      (!isManeviyatPoll(poll) || maneviyat.parseSelection(voteDoc.selectedOptions).recognized > 0);

    // Hedef okuma grubu tespiti. poll.groupId WhatsApp grup JID'sidir;
    // readingstatuses koleksiyonu için yalnızca readingGroupId kullanılabilir.
    const targetGroupId = voteDoc.readingGroupId || poll?.readingGroupId;
    const scopedVote = {
      ...voteDoc,
      readingGroupId: targetGroupId,
      groupId: voteDoc.groupId || poll?.groupId,
      configKey: voteDoc.configKey || poll?.configKey
    };
    const autoProvisioning = await isAutoUserProvisioningEnabled(scopedVote, 'poll');

    if (targetGroupId) {
      // Doğrudan ilgili gruptan işlem yap
      const { users, readingStatuses } = getGroupCollections(targetGroupId);
      const userMatch = await resolveReadingUser(users, {
        phone,
        voterLid,
        pushName: voteDoc.pushName,
        positiveReading: hasVoted,
        autoProvisioning,
        allowLegacyPushName: false
      });
      const user = userMatch.user;

      if (user) {
        const userId = user._id.toString();

        if (hasVoted) {
          // Kullanıcı oy vermiş -> readingstatuses_<groupId> koleksiyonuna "okudum" kaydı ekle/güncelle
          const label = await upsertPollReading(poll, readingStatuses, userId, dateStr, voteDoc.selectedOptions, user);
          console.log(`✅ WA anket: ${user.name} ${dateStr} ${label} ${targetGroupId}`);

          // Lig atlama kontrolü: okuma kaydı eklendikten sonra yeni ligi kontrol et
          const group = await db.collection("usergroups").findOne({ groupId: targetGroupId });
          await checkAndQueueLeaguePromotion(user, targetGroupId, group?.groupName || targetGroupId, dateStr);
          await clearResolvedVoterLid(scopedVote, voterLid, phone);
        } else {
          // Kullanıcı oyunu geri çekmiş (selectedOptions boş) -> okuma bilgisini sil
          const removed = await removePollReading(poll, readingStatuses, userId, dateStr, user);
          console.log(`🗑️ WA anket: ${user.name} ${dateStr} ${removed} ${targetGroupId}`);
        }
      } else {
        console.warn(`⚠️ WA anket: ${userMatch.reason} ${phone || voterLid} ${targetGroupId}`);
        return { success: false, reason: userMatch.reason };
      }
      return { success: true, matchedBy: userMatch.matchedBy };
    } else {
      // Fallback: readingGroupId bilgisi yoksa veritabanındaki tüm grupları tara
      const groups = await db.collection("usergroups").find({}).toArray();

      let matched = false;
      for (const group of groups) {
        const { users, readingStatuses } = getGroupCollections(group.groupId);
        const userMatch = await resolveReadingUser(users, {
          phone,
          voterLid,
          pushName: voteDoc.pushName,
          positiveReading: hasVoted,
          autoProvisioning: false,
          allowLegacyPushName: false
        });
        const user = userMatch.user;

        if (user) {
          matched = true;
          const userId = user._id.toString();

          if (hasVoted) {
            const label = await upsertPollReading(poll, readingStatuses, userId, dateStr, voteDoc.selectedOptions, user);
            console.log(`✅ WA anket: ${user.name} ${dateStr} ${label} ${group.groupId}`);

            // Lig atlama kontrolü: okuma kaydı eklendikten sonra yeni ligi kontrol et
            await checkAndQueueLeaguePromotion(user, group.groupId, group.groupName || group.groupId, dateStr);
          } else {
            const removed = await removePollReading(poll, readingStatuses, userId, dateStr, user);
            console.log(`🗑️ WA anket: ${user.name} ${dateStr} ${removed} ${group.groupId}`);
          }
        }
      }
      return matched
        ? { success: true }
        : { success: false, reason: 'user_not_found' };
    }
  }

  function resolveTextVoteDate(voteDoc) {
    if (voteDoc && isValidIsoDate(voteDoc.date)) {
      return String(voteDoc.date).trim();
    }
    if (voteDoc && voteDoc.updatedAt) {
      const part = String(voteDoc.updatedAt).split(' ')[0];
      if (isValidIsoDate(part)) return part;
    }
    return null;
  }

  // text_votes dokümanını readingstatuses_<groupId> ile senkronize et
  async function syncTextVoteToReadingStatus(voteDoc) {
    if (!voteDoc) return { success: false, reason: 'vote_not_found' };

    const rawPhone = voteDoc.voterPhone || '';
    const phone = formatPhoneNumber(rawPhone);
    const voterLid = normalizeVoterLid(voteDoc.voterLid);
    const pushName = voteDoc.pushName || '';
    const dateStr = resolveTextVoteDate(voteDoc);
    if (!dateStr) return { success: false, reason: 'invalid_date' };

    const selection = validateTextVoteSelectedOptions(voteDoc.selectedOptions);
    if (!selection.valid) {
      return { success: false, reason: selection.reason };
    }
    const normalizedSelectedOptions = selection.selectedOptions;
    const hasVoted = !selection.clear;
    const targetGroupId = voteDoc.readingGroupId != null
      ? String(voteDoc.readingGroupId).trim()
      : '';
    const autoProvisioning = await isAutoUserProvisioningEnabled(voteDoc, 'message');

    async function applyToGroup(groupId, groupName) {
      const { users, readingStatuses } = getGroupCollections(groupId);
      const userMatch = await resolveReadingUser(users, {
        phone,
        voterLid,
        pushName,
        positiveReading: hasVoted,
        autoProvisioning,
        allowLegacyPushName: true
      });
      const user = userMatch.user;

      if (!user) {
        console.warn(`⚠️ WA mesaj: ${userMatch.reason} ${phone || voterLid || pushName || '—'} ${groupId}`);
        return { success: false, reason: userMatch.reason };
      }

      const userId = user._id.toString();
      if (hasVoted) {
        await upsertReadingStatusWithAmount(
          readingStatuses,
          userId,
          dateStr,
          normalizedSelectedOptions
        );
        console.log(`✅ WA mesaj: ${user.name} ${dateStr} ${waSyncAmountLabel(normalizedSelectedOptions)} ${groupId}`);
        await checkAndQueueLeaguePromotion(
          user,
          groupId,
          groupName || groupId,
          dateStr
        );
        await clearResolvedVoterLid(voteDoc, voterLid, phone);
      } else {
        const today = trDate();
        // selectedOptions [] : bugün → kaydı sil (➖); geçmiş gün → okumadım (✖)
        if (dateStr < today) {
          await readingStatuses.findOneAndUpdate(
            { userId, date: dateStr },
            {
              $set: { userId, date: dateStr, status: 'okumadım', updatedAt: new Date() },
              $unset: { amount: 1 }
            },
            { upsert: true, returnDocument: 'after' }
          );
          console.log(`✖ WA mesaj: ${user.name} ${dateStr} okumadım ${groupId}`);
        } else {
          await readingStatuses.findOneAndDelete({ userId, date: dateStr });
          console.log(`🗑️ WA mesaj: ${user.name} ${dateStr} silindi ${groupId}`);
        }
      }
      return { success: true, matchedBy: userMatch.matchedBy };
    }

    if (targetGroupId) {
      const group = await db.collection("usergroups").findOne({ groupId: targetGroupId });
      return applyToGroup(targetGroupId, group?.groupName);
    } else {
      const groups = await db.collection("usergroups").find({}).toArray();
      let matched = false;
      let unmatchedReason = 'user_not_found';
      for (const group of groups) {
        const outcome = await applyToGroup(group.groupId, group.groupName);
        if (outcome.success) matched = true;
        else if (outcome.reason === 'ambiguous_push_name' || outcome.reason === 'ambiguous_voter_lid') {
          unmatchedReason = outcome.reason;
        }
      }
      return matched
        ? { success: true }
        : { success: false, reason: unmatchedReason };
    }
  }


  // Tek süreç içinde oy güncellemelerini sırala. Sürüm koşulu, işlem sırasında
  // gelen daha yeni bir oyun yanlışlıkla işlendi sayılmasını engeller.
  let tail = Promise.resolve();
  function serialize(work) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }

  async function consume(collectionName, filter) {
    const collection = db.collection(collectionName);
    const vote = await collection.findOne(filter);
    if (!vote) return { status: 'not_found' };
    let outcome;
    if (collectionName === 'poll_votes') {
      outcome = await syncPollVoteToReadingStatus(vote);
    } else {
      outcome = await syncTextVoteToReadingStatus(vote);
    }
    const version = vote.syncVersion == null
      ? { syncVersion: { $exists: false }, updatedAt: vote.updatedAt, selectedOptions: vote.selectedOptions }
      : { syncVersion: vote.syncVersion };

    if (!outcome.success) {
      const syncedVersion = vote.syncVersion || `legacy:${vote._id}`;
      await collection.updateOne(
        { _id: vote._id, ...version },
        {
          $set: {
            syncVersion: syncedVersion,
            syncedVersion,
            syncedAt: new Date(),
            syncStatus: 'ignored',
            syncReason: outcome.reason
          }
        }
      );
      if (collectionName === 'poll_votes') reportPollVoteIssue(vote, outcome.reason);
      return { status: 'ignored', reason: outcome.reason };
    }

    if (collectionName === 'poll_votes') {
      const syncedVersion = vote.syncVersion || `legacy:${vote._id}`;
      await collection.updateOne(
        { _id: vote._id, ...version },
        {
          $set: {
            syncVersion: syncedVersion,
            syncedVersion,
            syncedAt: new Date(),
            syncStatus: 'synced',
            syncAttempts: 0
          },
          $unset: { syncReason: 1, lastSyncError: 1, failedAt: 1 }
        }
      );
      return { status: 'synced' };
    }

    await collection.updateOne(
      { _id: vote._id, ...version },
      {
        $set: {
          syncedVersion: vote.syncVersion || `legacy:${vote._id}`,
          syncedAt: new Date(),
          syncStatus: 'synced',
          syncAttempts: 0
        },
        $unset: { syncReason: 1, lastSyncError: 1, failedAt: 1 }
      }
    );
    return { status: 'synced' };
  }

  async function recordSyncFailure(collectionName, filter, error) {
    const collection = db.collection(collectionName);
    const vote = await collection.findOne(filter);
    if (!vote) return;

    const syncAttempts = (Number(vote.syncAttempts) || 0) + 1;
    const exhausted = syncAttempts >= MAX_SYNC_ATTEMPTS;
    const syncedVersion = vote.syncVersion || `legacy:${vote._id}`;
    const version = vote.syncVersion == null
      ? { syncVersion: { $exists: false }, updatedAt: vote.updatedAt, selectedOptions: vote.selectedOptions }
      : { syncVersion: vote.syncVersion };
    const setFields = {
      syncAttempts,
      syncStatus: exhausted ? 'failed' : 'retrying',
      lastSyncError: error?.message || String(error),
      lastSyncAttemptAt: new Date()
    };

    if (exhausted) {
      setFields.syncVersion = syncedVersion;
      setFields.syncedVersion = syncedVersion;
      setFields.failedAt = new Date();
    }

    await collection.updateOne({ _id: vote._id, ...version }, { $set: setFields });
    if (exhausted && collectionName === 'poll_votes') {
      reportPollVoteIssue(vote, `sync_failed: ${setFields.lastSyncError}`);
    }
  }

  function processVote(collectionName, filter) {
    return serialize(async () => {
      try {
        return await consume(collectionName, filter);
      } catch (error) {
        try {
          await recordSyncFailure(collectionName, filter, error);
        } catch (statusError) {
          console.error('WA senkronizasyon hata durumu kaydedilemedi:', statusError.message);
        }
        throw error;
      }
    });
  }

  let scanning = false;
  async function retryPending() {
    if (scanning) return;
    scanning = true;
    try {
      const scope = await getScope();
      if (!scope) return;
      for (const name of ['poll_votes', 'text_votes']) {
        const pending = { $or: [
          { syncedVersion: { $exists: false } },
          { $expr: { $ne: ['$syncedVersion', '$syncVersion'] } }
        ] };
        const votes = await db.collection(name).find({ $and: [scope, pending] }).toArray();
        for (const vote of votes) {
          try { await processVote(name, { _id: vote._id }); }
          catch (error) { console.error(`WA tekrar deneme (${name}):`, error.message); }
        }
      }
    } catch (error) {
      console.error('WA kuyruk tarama hatası:', error.message);
    } finally { scanning = false; }
  }

  // Üye sitede bulunamadığı için atlanan oylar, üyenin telefonu/LID'si sonradan
  // kaydedildiğinde kendiliğinden yeniden denenmez (senkron sürümü "işlendi" olarak
  // işaretlenir). Bu fonksiyon, artık bir üyeyle eşleşen bu oyları yeniden kuyruğa alır.
  const REQUEUE_REASONS = ['user_not_found', 'missing_identity'];
  async function requeueUnmatchedVotes({ sinceDays = 14, phone = null } = {}) {
    let requeued = 0;
    try {
      const scope = await getScope();
      if (!scope) return 0;
      const cutoff = trDate(new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000));
      const onlyPhone = phone ? formatPhoneNumber(phone) : null;
      for (const name of ['poll_votes', 'text_votes']) {
        const votes = await db.collection(name).find({
          $and: [scope, { syncStatus: 'ignored', syncReason: { $in: REQUEUE_REASONS } }]
        }).toArray();
        for (const vote of votes) {
          if (!vote.readingGroupId) continue;
          if (voteLogicalDay(vote) < cutoff) continue;
          const votePhone = formatPhoneNumber(vote.voterPhone || '');
          if (onlyPhone && votePhone !== onlyPhone) continue;
          const voterLid = normalizeVoterLid(vote.voterLid);
          const { users } = getGroupCollections(vote.readingGroupId);
          const match = await findUserByPhoneOrVoterLid(users, votePhone, voterLid);
          if (!match.user) continue;
          const result = await db.collection(name).updateOne(
            { _id: vote._id, syncStatus: 'ignored' },
            {
              $set: { syncVersion: randomUUID(), syncStatus: 'pending', syncAttempts: 0 },
              $unset: { syncReason: 1 }
            }
          );
          if (result.modifiedCount) requeued += 1;
        }
      }
      if (requeued > 0) {
        console.log(`🔁 Üye eşleşmediği için atlanan ${requeued} oy, artık eşleştiği için yeniden işleniyor.`);
        void retryPending();
      }
    } catch (error) {
      console.error('Atlanan oyları yeniden kuyruğa alma hatası:', error.message);
    }
    return requeued;
  }

  // Sitede yanlışlıkla silinen Maneviyat kayıtlarını, botun sakladığı WhatsApp anket
  // oylarından yeniden oluşturur. Yalnızca o gün için hiç kaydı OLMAYAN üyelere kayıt
  // ekler; var olan (elle düzeltilmiş olanlar dahil) hiçbir kayda dokunmaz.
  // dryRun (varsayılan) hiçbir şey yazmaz, yalnızca eklenecekleri listeler.
  async function restoreMissingManeviyatReadings({
    readingGroupId, groupId = null, configKey = null, fromDate = null, toDate = null, dryRun = true
  } = {}) {
    if (!readingGroupId) return { success: false, message: 'Okuma grubu yok.' };
    const pollFilter = { readingGroupId };
    if (groupId) pollFilter.groupId = groupId;
    if (configKey) pollFilter.configKey = configKey;
    const polls = (await db.collection('polls').find(pollFilter).toArray()).filter(isManeviyatPoll);
    const pollById = new Map(polls.map(poll => [poll.pollId, poll]));
    if (pollById.size === 0) return { success: true, dryRun, restored: [], skippedExisting: 0, unmatched: [], unreadable: 0, lateVotes: 0 };

    const voteFilter = { pollId: { $in: [...pollById.keys()] } };
    if (configKey) voteFilter.configKey = configKey;
    const votes = await db.collection('poll_votes').find(voteFilter).toArray();
    votes.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));

    const group = await db.collection('usergroups').findOne({ groupId: readingGroupId }, { projection: { readingEditPolicy: 1 } });
    const { users, readingStatuses } = getGroupCollections(readingGroupId);
    const userCache = new Map();
    const perDay = new Map();
    const unmatched = new Map();
    let unreadable = 0;
    let lateVotes = 0;

    for (const vote of votes) {
      const poll = pollById.get(vote.pollId);
      const dateStr = resolvePollDate(poll, vote);
      if (fromDate && dateStr < fromDate) continue;
      if (toDate && dateStr > toDate) continue;
      if (!isVoteDateAllowed(dateStr, group?.readingEditPolicy, voteLogicalDay(vote))) { lateVotes += 1; continue; }

      const phone = formatPhoneNumber(vote.voterPhone || '');
      const voterLid = normalizeVoterLid(vote.voterLid);
      const identityKey = `${phone}|${voterLid || ''}`;
      if (!userCache.has(identityKey)) {
        userCache.set(identityKey, (phone || voterLid) ? (await findUserByPhoneOrVoterLid(users, phone, voterLid)).user : null);
      }
      const user = userCache.get(identityKey);
      if (!user) {
        unmatched.set(identityKey, vote.pushName || phone || voterLid || '?');
        continue;
      }

      const selected = Array.isArray(vote.selectedOptions) ? vote.selectedOptions : [];
      const parsed = maneviyat.parseSelection(selected, dateStr, user);
      if (selected.length > 0 && parsed.recognized === 0) unreadable += 1;
      const key = `${user._id}|${dateStr}`;
      if (!perDay.has(key)) perDay.set(key, { user, dateStr, amounts: {} });
      const entry = perDay.get(key);
      for (const category of maneviyatPollCategories(poll)) {
        entry.amounts[category] = parsed.recognized > 0 ? parsed[category] : null;
      }
    }

    const restored = [];
    let skippedExisting = 0;
    for (const { user, dateStr, amounts: raw } of perDay.values()) {
      const amounts = {};
      for (const category of maneviyat.CATEGORIES) amounts[category.key] = raw[category.key] ?? null;
      if (!maneviyatRecordHasValues(amounts)) continue;
      if (!(amounts.tesbihat > 0) && dateStr < maneviyat.TESBIHAT_START_DATE) amounts.tesbihat = null;
      if (amounts.kuran == null) amounts.kuran = 0;
      if (amounts.cevsen == null) amounts.cevsen = 0;
      const userId = user._id.toString();
      const existing = await readingStatuses.findOne({ userId, date: dateStr }, { projection: { _id: 1 } });
      if (existing) { skippedExisting += 1; continue; }

      const targetMet = maneviyat.isTargetMet(amounts, dateStr, user);
      const doc = { userId, date: dateStr, status: 'okudum', targetMet, updatedAt: new Date(), restoredFromPollAt: new Date() };
      for (const category of maneviyat.CATEGORIES) {
        const value = amounts[category.key];
        const empty = value == null || (category.field === 'amount' && !(Number(value) > 0));
        if (!empty) doc[category.field] = Number(value) || 0;
      }
      let written = false;
      if (!dryRun) {
        // $setOnInsert: bu arada biri kayıt eklediyse ona dokunulmaz.
        const result = await readingStatuses.updateOne({ userId, date: dateStr }, { $setOnInsert: doc }, { upsert: true });
        written = Boolean(result.upsertedCount);
        if (!written) { skippedExisting += 1; continue; }
      }
      restored.push({ name: user.name, userId, date: dateStr, label: maneviyat.formatAmounts({ ...amounts, targetMet }), written });
    }
    restored.sort((a, b) => a.date.localeCompare(b.date) || String(a.name).localeCompare(String(b.name), 'tr'));
    if (!dryRun) console.log(`♻️ Maneviyat geri yükleme: ${restored.length} kayıt eklendi, ${skippedExisting} mevcut kayda dokunulmadı (${readingGroupId})`);
    return { success: true, dryRun, restored, skippedExisting, unmatched: [...unmatched.values()], unreadable, lateVotes };
  }

  function start() {
    void retryPending().then(() => requeueUnmatchedVotes());
    const timer = setInterval(retryPending, 10000);
    timer.unref();
    return () => clearInterval(timer);
  }
  return { processVote, retryPending, requeueUnmatchedVotes, restoreMissingManeviyatReadings, start, _internal: { upsertPollReading, removePollReading } };
}

module.exports = { createReadingSync, trDate, voteLogicalDay, isVoteDateAllowed };
