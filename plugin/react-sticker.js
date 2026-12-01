// react-sticker.js
// Handler fitur Sticker Reaction (Sticker Annotation) berbasis Custom Baileys.
// Mendukung penyimpanan stiker persisten (addstc/delstc/clearstc/liststc),
// pemakaian berulang otomatis oleh reactstc, serta mode opsional autoaddstc & autoreactstc.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { baileys, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  normalizeMessageContent,
  getContentType,
  toNumber,
} = baileys;

const ROOT_DIR = path.resolve(__dirname, '..');
const DB_DIR = path.join(ROOT_DIR, 'database');
const STC_PATH = path.join(DB_DIR, 'reactstc.json');
const CONFIG_PATH = path.join(DB_DIR, 'reactstc-config.json');

const STICKER_KEYS = [
  'url',
  'fileSha256',
  'fileEncSha256',
  'mediaKey',
  'mimetype',
  'directPath',
  'fileLength',
  'mediaKeyTimestamp',
  'isAnimated',
  'isAvatar',
  'isLottie',
  'width',
  'height',
  'stickerSentTs',
];

const BYTES_KEYS = new Set(['fileSha256', 'fileEncSha256', 'mediaKey']);
const LONG_KEYS = new Set(['fileLength', 'mediaKeyTimestamp', 'stickerSentTs']);
const STICKER_ANNOTATION_TYPE = 11; // proto.MessageAssociation.AssociationType.STICKER_ANNOTATION
const REACT_DELAY_MS = 500;
const MAX_VISIBLE_LISTSTC = 5;
const MAX_REACT_COUNT = 20;
const OVERFLOW_NOTICE_COOLDOWN_MS = 60000;

// Penanda pembatalan paksa untuk burst reactstc per chat dan pelacak ID pesan keluar bot
const activeBursts = new Map();
const botOutboundIds = new Set();
const lastOverflowNoticeAt = new Map();
let autoHookQueue = Promise.resolve();

/**
 * Mencatat ID pesan yang dibuat/dikirim langsung oleh bot agar autoreactstc tidak memicu balasan bot sendiri.
 */
function markBotOutboundId(msgId) {
  if (!msgId || typeof msgId !== 'string') return;
  botOutboundIds.add(msgId);
  if (botOutboundIds.size > 2000) {
    const oldest = botOutboundIds.values().next().value;
    botOutboundIds.delete(oldest);
  }
}

/**
 * Memastikan direktori database tersedia sebelum operasi baca/tulis.
 */
function ensureDbDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

/**
 * Mengonversi nilai bytes (Buffer, Uint8Array, serialized Buffer JSON, atau string base64)
 * menjadi string base64 agar aman disimpan di JSON.
 */
function toBase64String(value) {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data).toString('base64');
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((k, idx) => k === String(idx))) {
      return Buffer.from(keys.map((k) => value[k])).toString('base64');
    }
  }
  return undefined;
}

/**
 * Mengonversi nilai angka / Protobuf Long menjadi angka JS standar.
 */
function toSafeNumber(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  if (typeof value === 'object') {
    const num = toNumber(value);
    return typeof num === 'number' && !Number.isNaN(num) ? num : undefined;
  }
  return undefined;
}

/**
 * Membaca daftar stiker tersimpan dari database JSON.
 */
function loadStc() {
  try {
    ensureDbDir();
    if (!fs.existsSync(STC_PATH)) {
      fs.writeFileSync(STC_PATH, '[]', 'utf8');
    }
    const data = JSON.parse(fs.readFileSync(STC_PATH, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.error('[REACT-STC] Gagal membaca database stiker:', err.message);
    return [];
  }
}

/**
 * Menyimpan daftar stiker ke database JSON secara atomik.
 */
function saveStc(list) {
  ensureDbDir();
  fs.writeFileSync(STC_PATH, JSON.stringify(list, null, 2), 'utf8');
}

/**
 * Membaca konfigurasi mode otomatis Sticker Reaction.
 */
function loadStcConfig() {
  const defaults = {
    autoAddStc: false,
    autoReactStc: false,
    autoReactSelf: true,
    autoReactCount: null,
    rotationIndex: 0,
  };
  try {
    ensureDbDir();
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2), 'utf8');
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (err) {
    return defaults;
  }
}

/**
 * Menyimpan konfigurasi mode otomatis Sticker Reaction.
 */
function saveStcConfig(cfg) {
  ensureDbDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/**
 * Mengambil contextInfo dari pesan yang mungkin terbungkus ephemeral/viewOnce.
 */
function extractContextInfo(msg) {
  const normalized = normalizeMessageContent(msg?.message);
  if (!normalized) return {};
  const type = getContentType(normalized);
  return (type && normalized[type]?.contextInfo) || msg?.message?.extendedTextMessage?.contextInfo || {};
}

/**
 * Mengekstrak stickerMessage mentah dari pesan yang di-reply, atau dari pesan itu sendiri.
 */
function extractStickerFromMessage(msg, allowDirectSticker = true) {
  const ctx = extractContextInfo(msg);
  if (ctx?.quotedMessage) {
    const quotedNormalized = normalizeMessageContent(ctx.quotedMessage);
    if (quotedNormalized?.stickerMessage) {
      return { stickerRaw: quotedNormalized.stickerMessage, source: 'quoted' };
    }
    return { stickerRaw: null, source: 'quoted_not_sticker' };
  }

  if (allowDirectSticker) {
    const ownNormalized = normalizeMessageContent(msg?.message);
    if (ownNormalized?.stickerMessage) {
      return { stickerRaw: ownNormalized.stickerMessage, source: 'direct' };
    }
  }

  return { stickerRaw: null, source: 'none' };
}

/**
 * Menormalisasi objek stickerMessage menjadi JSON aman untuk penyimpanan persisten.
 */
function normalizeStickerForStorage(rawSticker) {
  if (!rawSticker || typeof rawSticker !== 'object') return null;

  const sticker = {};
  for (const key of STICKER_KEYS) {
    const val = rawSticker[key];
    if (val === undefined || val === null) continue;

    if (BYTES_KEYS.has(key)) {
      const b64 = toBase64String(val);
      if (b64) sticker[key] = b64;
    } else if (LONG_KEYS.has(key)) {
      const num = toSafeNumber(val);
      if (num !== undefined) sticker[key] = num;
    } else {
      sticker[key] = val;
    }
  }

  if (typeof sticker.mediaKey !== 'string' || !sticker.mediaKey || !sticker.directPath) {
    return null;
  }

  return sticker;
}

/**
 * Menghidrasi objek stiker dari JSON kembali ke bentuk siap pakai WAProto relayMessage.
 */
function hydrateStickerForRelay(storedSticker) {
  const hydrated = {};
  for (const key of STICKER_KEYS) {
    const val = storedSticker[key];
    if (val === undefined || val === null) continue;

    if (BYTES_KEYS.has(key)) {
      hydrated[key] = typeof val === 'string' ? Buffer.from(val, 'base64') : val;
    } else {
      hydrated[key] = val;
    }
  }
  return hydrated;
}

/**
 * Menambahkan stiker ke database jika belum ada (deduplikasi via fileSha256 / mediaKey).
 */
function addStickerToDatabase(rawSticker) {
  const sticker = normalizeStickerForStorage(rawSticker);
  if (!sticker) {
    return { ok: false, reason: 'incomplete' };
  }

  const list = loadStc();
  const isDuplicate = list.some((s) =>
    (sticker.fileSha256 && s.fileSha256 === sticker.fileSha256) ||
    (!sticker.fileSha256 && s.mediaKey === sticker.mediaKey && s.directPath === sticker.directPath)
  );
  if (isDuplicate) {
    return { ok: false, reason: 'duplicate', total: list.length };
  }

  list.push(sticker);
  saveStc(list);
  return { ok: true, sticker, total: list.length };
}

/**
 * Membangun messageKey target untuk STICKER_ANNOTATION dari pesan yang di-reply.
 */
function buildQuotedTargetKey(sock, msg) {
  const jid = msg.key.remoteJid;
  const ctx = extractContextInfo(msg);
  if (!ctx?.stanzaId) return null;

  const num = (j) => String(j || '').split('@')[0].split(':')[0];
  const myIds = [sock.user?.id, sock.user?.lid].map(num).filter(Boolean);
  const targetChat = ctx.remoteJid || jid;
  const rawParticipant = ctx.participantLid || ctx.participant;
  const isSelfChat = myIds.includes(num(targetChat));
  const isMine = rawParticipant ? myIds.includes(num(rawParticipant)) : isSelfChat;
  const isGroup = targetChat?.endsWith('@g.us');

  return {
    remoteJid: targetChat,
    fromMe: isMine,
    id: ctx.stanzaId,
    ...(isGroup && !isMine && rawParticipant ? { participant: rawParticipant } : {}),
  };
}

/**
 * Menentukan jumlah stiker per pesan yang diterapkan (default memakai semua koleksi hingga batas 5).
 */
function resolveAutoReactCount(cfg, stickersLength) {
  const cappedTotal = Math.min(Math.max(Number(stickersLength) || 0, 0), MAX_VISIBLE_LISTSTC);
  if (cappedTotal === 0) return 0;
  const raw = cfg?.autoReactCount;
  if (raw === null || raw === undefined || raw === 0 || raw === 'all') {
    return cappedTotal;
  }
  const parsed = Number(raw);
  if (Number.isNaN(parsed) || parsed < 1) {
    return cappedTotal;
  }
  return Math.min(parsed, MAX_REACT_COUNT);
}

/**
 * Mengurai dan menyimpan pengaturan jumlah stiker yang diterapkan (1..20 atau "all").
 */
function applyReactCountSetting(cfg, rawValue) {
  const token = String(rawValue || '').trim().toLowerCase();
  if (token === 'all' || token === 'semua' || token === 'auto' || token === 'reset') {
    cfg.autoReactCount = null;
    saveStcConfig(cfg);
    return { ok: true, value: null };
  }
  const parsed = parseInt(token, 10);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > MAX_REACT_COUNT) {
    return { ok: false };
  }
  cfg.autoReactCount = parsed;
  saveStcConfig(cfg);
  return { ok: true, value: parsed };
}

/**
 * Menghasilkan label ringkas jumlah stiker yang sedang aktif diterapkan.
 */
function describeReactCount(cfg, stickersLength) {
  const activeCount = resolveAutoReactCount(cfg, stickersLength);
  if (cfg.autoReactCount == null) {
    return stickersLength > 0 ? `${activeCount}x / semua` : 'semua koleksi';
  }
  return `${activeCount}x`;
}

/**
 * Mengirim satu reaksi stiker ke target messageKey.
 */
async function sendStickerAnnotation(sock, chatJid, targetKey, storedSticker) {
  const stickerMessage = hydrateStickerForRelay(storedSticker);
  stickerMessage.stickerSentTs = Date.now();
  const msgId = await sock.relayMessage(chatJid, {
    messageContextInfo: {
      messageSecret: crypto.randomBytes(32),
      messageAssociation: {
        associationType: STICKER_ANNOTATION_TYPE,
        parentMessageKey: targetKey,
      },
    },
    stickerMessage,
  }, {});
  markBotOutboundId(msgId);
  return msgId;
}

/**
 * Mengirim satu reaksi stiker dengan retry ringan apabila terkena rate-overlimit.
 */
async function sendStickerAnnotationWithRetry(sock, chatJid, targetKey, storedSticker) {
  try {
    return await sendStickerAnnotation(sock, chatJid, targetKey, storedSticker);
  } catch (err) {
    const errMsg = String(err?.message || err || '');
    if (!/rate-overlimit|429/i.test(errMsg)) {
      throw err;
    }
    await new Promise((r) => setTimeout(r, 2000));
    return sendStickerAnnotation(sock, chatJid, targetKey, storedSticker);
  }
}

/**
 * Pesan peringatan ketika total koleksi melebihi batas tampilan .liststc.
 */
function buildListOverflowWarning(total) {
  const excess = total - MAX_VISIBLE_LISTSTC;
  const lines = [
    `⚠️ *Daftar stiker tidak ditampilkan* karena jumlah koleksi melebihi batas maksimal ${MAX_VISIBLE_LISTSTC} stiker (total saat ini: *${total}* stiker).`,
    ``,
    `💡 *Saran:* Hapus salah satu stiker (minimal *${excess}* stiker) terlebih dahulu:`,
    `├ *.delstc 1* — hapus 1 stiker paling lama`,
  ];
  if (excess > 1) {
    lines.push(`├ *.delstc ${excess}* — hapus ${excess} stiker teratas sekaligus`);
  }
  lines.push(
    `├ *.delstc #${total}* — hapus stiker ke-${total}`,
    `└ *.clearstc* — hapus seluruh koleksi`,
  );
  return lines.join('\n');
}

/**
 * .addstc — Reply stiker (atau kirim stiker dengan caption .addstc) untuk disimpan permanen.
 * Stiker yang tersimpan otomatis dipakai terus-menerus oleh .reactstc.
 */
async function handleAddStc(sock, msg) {
  assertAldyBaileysSocket(sock, 'addstc');
  const jid = msg.key.remoteJid;
  const { stickerRaw, source } = extractStickerFromMessage(msg, true);

  if (source === 'none') {
    return sock.sendMessage(jid, {
      text: '❌ Reply sebuah *stiker* dengan *.addstc* (atau kirim stiker dengan caption *.addstc*).',
    }, { quoted: msg });
  }

  if (source === 'quoted_not_sticker' || !stickerRaw) {
    return sock.sendMessage(jid, {
      text: '❌ Pesan yang kamu reply bukan stiker!',
    }, { quoted: msg });
  }

  const res = addStickerToDatabase(stickerRaw);
  if (!res.ok) {
    if (res.reason === 'duplicate') {
      return sock.sendMessage(jid, {
        text: `⚠️ Stiker ini sudah ada di database (Total tersimpan: ${res.total}).`,
      }, { quoted: msg });
    }
    return sock.sendMessage(jid, {
      text: '❌ Data stiker tidak lengkap (mediaKey / directPath kosong), coba stiker lain.',
    }, { quoted: msg });
  }

  const overflowNote = res.total > MAX_VISIBLE_LISTSTC
    ? `\n⚠️ Koleksi melebihi batas tampil (${res.total}/${MAX_VISIBLE_LISTSTC}). Hapus salah satu (*.delstc*) jika ingin daftar tampil di *.liststc*.`
    : '';

  return sock.sendMessage(jid, {
    text: `✅ Stiker berhasil ditambahkan! Total koleksi stiker: *${res.total}*\n♻️ Koleksi ini akan otomatis dipakai terus-menerus saat *.reactstc* dijalankan.${overflowNote}`,
  }, { quoted: msg });
}

/**
 * .delstc <jumlah> — Menghapus N stiker pertama, atau .delstc #<nomor> untuk indeks tertentu.
 */
async function handleDelStc(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'delstc');
  const jid = msg.key.remoteJid;
  const list = loadStc();
  if (!list.length) {
    return sock.sendMessage(jid, { text: '⚠️ Database stiker masih kosong.' }, { quoted: msg });
  }

  const prevTotal = list.length;
  const arg = (text || '').trim();
  if (!arg) {
    return sock.sendMessage(jid, {
      text: `❌ Contoh penggunaan: *.delstc 1* (hapus 1 teratas) atau *.delstc #2* (hapus nomor 2).\nTotal saat ini: ${list.length} stiker.`,
    }, { quoted: msg });
  }

  if (arg.startsWith('#')) {
    const index = parseInt(arg.slice(1), 10);
    if (Number.isNaN(index) || index < 1 || index > list.length) {
      return sock.sendMessage(jid, {
        text: `❌ Nomor urut harus antara 1 sampai ${list.length}.`,
      }, { quoted: msg });
    }
    list.splice(index - 1, 1);
    saveStc(list);
    const note = prevTotal > MAX_VISIBLE_LISTSTC
      ? (list.length <= MAX_VISIBLE_LISTSTC
        ? `\n📋 Daftar *.liststc* kini sudah bisa ditampilkan kembali.`
        : `\n⚠️ Sisa masih ${list.length}/${MAX_VISIBLE_LISTSTC} stiker, hapus ${list.length - MAX_VISIBLE_LISTSTC} lagi agar *.liststc* tampil.`)
      : '';
    return sock.sendMessage(jid, {
      text: `✅ Stiker #${index} dihapus. Sisa stiker: *${list.length}*${note}`,
    }, { quoted: msg });
  }

  const jumlah = parseInt(arg, 10);
  if (Number.isNaN(jumlah) || jumlah < 1) {
    return sock.sendMessage(jid, { text: '❌ Contoh: *.delstc 1*' }, { quoted: msg });
  }
  if (jumlah > list.length) {
    return sock.sendMessage(jid, {
      text: `⚠️ Total stiker di database cuma ${list.length}.`,
    }, { quoted: msg });
  }

  list.splice(0, jumlah);
  saveStc(list);
  const note = prevTotal > MAX_VISIBLE_LISTSTC
    ? (list.length <= MAX_VISIBLE_LISTSTC
      ? `\n📋 Daftar *.liststc* kini sudah bisa ditampilkan kembali.`
      : `\n⚠️ Sisa masih ${list.length}/${MAX_VISIBLE_LISTSTC} stiker, hapus ${list.length - MAX_VISIBLE_LISTSTC} lagi agar *.liststc* tampil.`)
    : '';
  return sock.sendMessage(jid, {
    text: `✅ Berhasil menghapus ${jumlah} stiker. Sisa stiker: *${list.length}*${note}`,
  }, { quoted: msg });
}

/**
 * .clearstc — Menghapus seluruh stiker di database.
 */
async function handleClearStc(sock, msg) {
  assertAldyBaileysSocket(sock, 'clearstc');
  const jid = msg.key.remoteJid;
  const total = loadStc().length;
  if (!total) {
    return sock.sendMessage(jid, { text: '⚠️ Database stiker sudah kosong.' }, { quoted: msg });
  }

  saveStc([]);
  return sock.sendMessage(jid, {
    text: `🗑️ Berhasil menghapus semua stiker (${total} stiker).`,
  }, { quoted: msg });
}

/**
 * .liststc — Melihat daftar koleksi stiker (maksimal 5 stiker ditampilkan;
 * jika lebih dari 5, daftar disembunyikan dan disarankan menghapus salah satu).
 */
async function handleListStc(sock, msg) {
  assertAldyBaileysSocket(sock, 'liststc');
  const jid = msg.key.remoteJid;
  const list = loadStc();
  const cfg = loadStcConfig();

  if (!list.length) {
    return sock.sendMessage(jid, {
      text: '📭 Database stiker masih kosong.\nReply stiker dengan *.addstc* untuk menyimpannya.',
    }, { quoted: msg });
  }

  const autoReactSummary = cfg.autoReactStc
    ? `AKTIF ✅ (${describeReactCount(cfg, list.length)})`
    : `NONAKTIF ❌ (setelan: ${describeReactCount(cfg, list.length)})`;

  const lines = [
    `🎭 *Koleksi React Sticker (${list.length} stiker)*`,
    `⚙️ Auto-Add: ${cfg.autoAddStc ? 'AKTIF ✅' : 'NONAKTIF ❌'} | Auto-React (Khusus Sendiri): ${autoReactSummary}`,
    '',
  ];

  if (list.length > MAX_VISIBLE_LISTSTC) {
    lines.push(buildListOverflowWarning(list.length));
    return sock.sendMessage(jid, { text: lines.join('\n') }, { quoted: msg });
  }

  list.forEach((s, idx) => {
    const kind = s.isAnimated ? 'Animasi' : 'Statis';
    const sizeKb = s.fileLength ? `${(Number(s.fileLength) / 1024).toFixed(1)} KB` : '? KB';
    lines.push(`${idx + 1}. [${kind}] ${s.mimetype || 'image/webp'} (${sizeKb})`);
  });

  return sock.sendMessage(jid, { text: lines.join('\n') }, { quoted: msg });
}

/**
 * Mengatur jumlah stiker yang diterapkan untuk reactstc & autoreactstc (1..20 atau "all").
 */
async function handleSetReactStc(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'setreactstc');
  const jid = msg.key.remoteJid;
  const cfg = loadStcConfig();
  const stickers = loadStc();
  const token = (text || '').trim().split(/\s+/)[0]?.toLowerCase() || '';

  if (!token || token === 'status' || token === 'info') {
    const autoState = cfg.autoReactStc ? 'AKTIF ✅' : 'NONAKTIF ❌';
    return sock.sendMessage(jid, {
      text: [
        `🎛️ *Pengaturan Jumlah React Stiker*`,
        `• Stiker diterapkan: *${describeReactCount(cfg, stickers.length)}*`,
        `• Koleksi tersimpan: *${stickers.length}* stiker`,
        `• Auto-React (Sendiri): ${autoState}`,
        ``,
        `💡 *Cara Mengatur:*`,
        `├ *.reactstc 2* _(tanpa reply)_ — terapkan 2 stiker per pesan`,
        `├ *.reactstc all* _(tanpa reply)_ — terapkan semua stiker di liststc`,
        `├ *.reactstc set <1-20|all>* — atur jumlah bawaan`,
        `└ Reply chat dengan *.reactstc [jumlah]* untuk langsung bom react`,
      ].join('\n'),
    }, { quoted: msg });
  }

  const res = applyReactCountSetting(cfg, token);
  if (!res.ok) {
    return sock.sendMessage(jid, {
      text: `❌ Jumlah tidak valid! Pilih angka *1* sampai *${MAX_REACT_COUNT}*, atau *all*.\nContoh: *.reactstc 2* atau *.reactstc all*`,
    }, { quoted: msg });
  }

  const activeCount = resolveAutoReactCount(cfg, stickers.length);
  const label = res.value === null
    ? `SEMUA koleksi (*${activeCount} stiker* dari .liststc)`
    : `*${res.value} stiker* per pesan`;
  const repeatHint = res.value && stickers.length > 0 && res.value > stickers.length
    ? `\n♻️ Koleksi saat ini ${stickers.length} stiker, sisanya otomatis diputar bergiliran hingga ${res.value}x.`
    : '';
  const stateHint = cfg.autoReactStc
    ? `\n✅ Auto-React sedang aktif — langsung berlaku pada pesan berikutnya.`
    : `\nℹ️ Nyalakan otomatis kapan saja dengan *.autoreactstc on*.`;

  return sock.sendMessage(jid, {
    text: `✅ Jumlah stiker yang diterapkan diatur ke: ${label}.${repeatHint}${stateHint}`,
  }, { quoted: msg });
}

/**
 * .reactstc [jumlah|set <jumlah|all>] — Jika me-reply pesan: kirim reaksi stiker.
 * Jika tanpa reply (atau memakai sub-perintah "set"): atur berapa stiker yang diterapkan.
 */
async function handleReactStc(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'reactstc');
  const jid = msg.key.remoteJid;
  const parts = (text || '').trim().split(/\s+/).filter(Boolean);
  const firstArg = (parts[0] || '').toLowerCase();

  if (firstArg === 'set' || firstArg === 'limit' || firstArg === 'jumlah') {
    return handleSetReactStc(sock, msg, parts.slice(1).join(' '));
  }

  const targetKey = buildQuotedTargetKey(sock, msg);
  if (!targetKey) {
    return handleSetReactStc(sock, msg, text);
  }

  const stickers = loadStc();
  if (!stickers.length) {
    return sock.sendMessage(jid, {
      text: '❌ Database stiker masih kosong! Tambahkan dulu stiker dengan reply stiker lalu ketik *.addstc*.',
    }, { quoted: msg });
  }

  if (stickers.length > MAX_VISIBLE_LISTSTC) {
    return sock.sendMessage(jid, {
      text: buildListOverflowWarning(stickers.length),
    }, { quoted: msg });
  }

  const cfg = loadStcConfig();
  let jumlah;
  if (!parts[0]) {
    jumlah = resolveAutoReactCount(cfg, stickers.length);
  } else if (firstArg === 'all' || firstArg === 'semua') {
    jumlah = stickers.length;
  } else {
    jumlah = parseInt(parts[0], 10);
  }

  if (Number.isNaN(jumlah) || jumlah < 1) {
    return sock.sendMessage(jid, {
      text: '❌ Format jumlah tidak valid!\nContoh: reply pesan dengan *.reactstc 5* atau *.reactstc*, atau tanpa reply ketik *.reactstc 2* untuk mengatur jumlah.',
    }, { quoted: msg });
  }

  const burstToken = `${Date.now()}_${Math.random()}`;
  activeBursts.set(jid, burstToken);

  let startIdx = parts[0] || cfg.autoReactCount != null ? (Number(cfg.rotationIndex) || 0) : 0;
  let sentCount = 0;
  let lastError = null;

  console.log(`[REACT-STC] Mengirim ${jumlah}x sticker reaction ke ${targetKey.remoteJid} (parent=${targetKey.id}, fromMe=${targetKey.fromMe}, participant=${targetKey.participant || '-'})`);

  try {
    for (let i = 0; i < jumlah; i++) {
      if (activeBursts.get(jid) !== burstToken) {
        break;
      }

      const stcIdx = (startIdx + i) % stickers.length;
      const sticker = stickers[stcIdx];

      try {
        await sendStickerAnnotationWithRetry(sock, targetKey.remoteJid, targetKey, sticker);
        sentCount += 1;
      } catch (relayErr) {
        lastError = relayErr;
        console.error(`[REACT-STC] Gagal mengirim stiker ke-${i + 1}:`, relayErr.message);
      }

      if (i + 1 < jumlah && activeBursts.get(jid) === burstToken) {
        await new Promise((r) => setTimeout(r, REACT_DELAY_MS));
      }
    }

    console.log(`[REACT-STC] Selesai mengirim: ${sentCount}/${jumlah} stiker${lastError ? ` (error terakhir: ${lastError.message})` : ''}.`);
    cfg.rotationIndex = (startIdx + Math.max(sentCount, 0)) % stickers.length;
    saveStcConfig(cfg);

    if (sentCount === 0 && lastError) {
      await sock.sendMessage(jid, {
        text: `❌ Gagal mengirim sticker reaction: ${lastError.message}`,
      }, { quoted: msg });
    }
  } finally {
    if (activeBursts.get(jid) === burstToken) {
      activeBursts.delete(jid);
    }
  }

  return sentCount;
}

/**
 * .stopreact — Menghentikan burst reactstc yang sedang berjalan di chat ini.
 */
async function handleStopReactStc(sock, msg) {
  assertAldyBaileysSocket(sock, 'stopreact');
  const jid = msg.key.remoteJid;
  if (!activeBursts.has(jid)) {
    return sock.sendMessage(jid, { text: 'ℹ️ Tidak ada proses react stiker yang sedang berjalan di chat ini.' }, { quoted: msg });
  }
  activeBursts.delete(jid);
  return sock.sendMessage(jid, { text: '🛑 Proses *reactstc* di chat ini dihentikan.' }, { quoted: msg });
}

/**
 * .autoaddstc <on|off> — Jika aktif, setiap stiker yang dikirim owner otomatis disimpan ke database addstc.
 */
async function handleAutoAddStcToggle(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'autoaddstc');
  const jid = msg.key.remoteJid;
  const cfg = loadStcConfig();
  const arg = (text || '').trim().toLowerCase();

  if (arg === 'on' || arg === 'aktif' || arg === '1') {
    cfg.autoAddStc = true;
    saveStcConfig(cfg);
    return sock.sendMessage(jid, {
      text: '✅ *Auto-Add Sticker AKTIF!*\nSetiap stiker yang kamu kirim sekarang otomatis tersimpan ke database *addstc* untuk dipakai terus-menerus.',
    }, { quoted: msg });
  }
  if (arg === 'off' || arg === 'mati' || arg === '0') {
    cfg.autoAddStc = false;
    saveStcConfig(cfg);
    return sock.sendMessage(jid, {
      text: '❌ *Auto-Add Sticker NONAKTIF.*',
    }, { quoted: msg });
  }

  return sock.sendMessage(jid, {
    text: `ℹ️ Status *Auto-Add Sticker*: ${cfg.autoAddStc ? 'AKTIF ✅' : 'NONAKTIF ❌'}\nGunakan: *.autoaddstc on* atau *.autoaddstc off*`,
  }, { quoted: msg });
}

/**
 * .autoreactstc <on|off> [jumlah] — Jika aktif, bot otomatis mereaksikan KHUSUS pesan
 * non-command milik Baginda sendiri (tanpa mengenai orang lain) memakai koleksi stiker addstc.
 */
async function handleAutoReactStcToggle(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'autoreactstc');
  const jid = msg.key.remoteJid;
  const cfg = loadStcConfig();
  const parts = (text || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const mode = parts[0];

  if (mode === 'set' || mode === 'limit' || mode === 'jumlah') {
    return handleSetReactStc(sock, msg, parts.slice(1).join(' '));
  }

  const isDirectCount = Boolean(
    mode && (mode === 'all' || mode === 'semua' || mode === 'auto' || /^\d+$/.test(mode))
  );

  if (mode === 'on' || mode === 'aktif' || isDirectCount) {
    const stickers = loadStc();
    if (!stickers.length) {
      return sock.sendMessage(jid, {
        text: '❌ Database stiker masih kosong! Tambahkan stiker dulu lewat *.addstc* sebelum menyalakan Auto-React.',
      }, { quoted: msg });
    }

    const argCount = isDirectCount ? mode : parts[1];
    if (!argCount) {
      cfg.autoReactCount = null;
    } else {
      const parsed = applyReactCountSetting(cfg, argCount);
      if (!parsed.ok) {
        return sock.sendMessage(jid, {
          text: `❌ Format jumlah tidak valid! Gunakan *1* sampai *${MAX_REACT_COUNT}* atau *all*.\nContoh: *.autoreactstc on*, *.autoreactstc on 2*, atau *.autoreactstc 3*`,
        }, { quoted: msg });
      }
    }

    cfg.autoReactStc = true;
    cfg.autoReactSelf = true;
    saveStcConfig(cfg);

    if (stickers.length > MAX_VISIBLE_LISTSTC) {
      return sock.sendMessage(jid, {
        text: `✅ *Auto-React Sticker AKTIF (Khusus Pesanmu Sendiri)!*\n\n${buildListOverflowWarning(stickers.length)}`,
      }, { quoted: msg });
    }

    const activeCount = resolveAutoReactCount(cfg, stickers.length);
    const modeDesc = cfg.autoReactCount == null
      ? `seluruh *${activeCount} stiker* di .liststc sekaligus`
      : `*${activeCount} stiker* per pesan dari koleksi *addstc* (${stickers.length} stiker)`;
    return sock.sendMessage(jid, {
      text: `✅ *Auto-React Sticker AKTIF — Khusus Pesanmu Sendiri!*\n🛡️ Pesan orang lain tidak akan terkena.\n🎯 Bot otomatis menempelkan ${modeDesc} di setiap pesan obrolan milikmu.`,
    }, { quoted: msg });
  }

  if (mode === 'off' || mode === 'mati' || mode === '0') {
    cfg.autoReactStc = false;
    saveStcConfig(cfg);
    return sock.sendMessage(jid, {
      text: '❌ *Auto-React Sticker NONAKTIF.*',
    }, { quoted: msg });
  }

  const stickers = loadStc();
  return sock.sendMessage(jid, {
    text: `ℹ️ Status *Auto-React Sticker (Khusus Sendiri)*: ${cfg.autoReactStc ? `AKTIF ✅ (${describeReactCount(cfg, stickers.length)})` : `NONAKTIF ❌ (setelan: ${describeReactCount(cfg, stickers.length)})`}\n🛡️ Hanya mereact pesan milikmu sendiri (orang lain tidak kena).\nGunakan: *.autoreactstc on*, *.autoreactstc on <1-${MAX_REACT_COUNT}|all>*, *.reactstc <1-${MAX_REACT_COUNT}|all>*, atau *.autoreactstc off*`,
  }, { quoted: msg });
}

/**
 * Hook latar belakang yang dijalankan di messages.upsert untuk menangani
 * auto-add stiker (ketika owner mengirim stiker) dan auto-react stiker khusus pesan owner.
 */
function processAutoStickerHooks(sock, msg, senderIsOwner, options = {}) {
  assertAldyBaileysSocket(sock, 'auto-sticker-hook');
  if (!msg?.message || botOutboundIds.has(msg.key?.id)) return Promise.resolve();

  // Abaikan pesan association (sticker annotation) dan protocolMessage agar tidak terjadi loop
  const isAssociation = Boolean(msg.message?.messageContextInfo?.messageAssociation);
  if (isAssociation) return Promise.resolve();

  const normalized = normalizeMessageContent(msg.message);
  if (!normalized || normalized.protocolMessage || normalized.reactionMessage) return Promise.resolve();

  const task = autoHookQueue.then(async () => {
    const cfg = loadStcConfig();

    // 1. Auto-collect stiker yang dikirim oleh owner sendiri
    if (cfg.autoAddStc && senderIsOwner && normalized.stickerMessage) {
      const res = addStickerToDatabase(normalized.stickerMessage);
      if (res.ok) {
        console.log(`[AUTO-ADDSTC] Stiker baru otomatis tersimpan (Total: ${res.total})`);
      }
    }

    // 2. Auto-react stiker otomatis KHUSUS untuk pesan non-command milik akun sesi aktif (tanpa mengenai orang lain)
    const chatJid = msg.key?.remoteJid;
    const ownUsers = [sock.user?.id, sock.user?.lid]
      .filter(Boolean)
      .map((j) => String(j).split('@')[0].split(':')[0]);
    const isGroupChat = Boolean(chatJid && chatJid.endsWith('@g.us'));
    const rawSender = isGroupChat
      ? (msg.key?.participantLid || msg.key?.participant)
      : (msg.key?.fromMe ? sock.user?.id : '');
    const senderUser = rawSender ? String(rawSender).split('@')[0].split(':')[0] : '';
    const isFromSelf = Boolean(msg.key?.fromMe || (isGroupChat && senderUser && ownUsers.includes(senderUser)));
    const shouldReact = Boolean(
      cfg.autoReactStc &&
      isFromSelf &&
      !options.isCommand &&
      chatJid &&
      chatJid !== 'status@broadcast'
    );

    if (shouldReact) {
      const stickers = loadStc();
      if (!stickers.length) return;

      if (stickers.length > MAX_VISIBLE_LISTSTC) {
        console.log(`[AUTO-REACTSTC] Dilewati: koleksi ${stickers.length} stiker melebihi batas maksimal ${MAX_VISIBLE_LISTSTC}.`);
        const now = Date.now();
        const lastWarn = lastOverflowNoticeAt.get(chatJid) || 0;
        if (now - lastWarn >= OVERFLOW_NOTICE_COOLDOWN_MS) {
          lastOverflowNoticeAt.set(chatJid, now);
          await sock.sendMessage(chatJid, {
            text: buildListOverflowWarning(stickers.length),
          }, { quoted: msg }).catch(() => {});
        }
        return;
      }

      const count = resolveAutoReactCount(cfg, stickers.length);
      const useAllCollection = cfg.autoReactCount === null || cfg.autoReactCount === undefined;
      const startIdx = useAllCollection ? 0 : (Number(cfg.rotationIndex) || 0);
      const targetKey = {
        remoteJid: chatJid,
        fromMe: true,
        id: msg.key.id,
      };

      let sent = 0;
      for (let i = 0; i < count; i++) {
        const sticker = stickers[(startIdx + i) % stickers.length];
        try {
          await sendStickerAnnotationWithRetry(sock, chatJid, targetKey, sticker);
          sent += 1;
        } catch (err) {
          console.error('[AUTO-REACTSTC] Gagal kirim auto-react stiker:', err.message);
        }
        if (i + 1 < count) {
          await new Promise((r) => setTimeout(r, REACT_DELAY_MS));
        }
      }

      if (sent > 0) {
        console.log(`[AUTO-REACTSTC] Terkirim ${sent}/${count}x ke ${chatJid} (parent=${msg.key.id}, fromMe=${targetKey.fromMe})`);
      }
      cfg.rotationIndex = useAllCollection ? 0 : ((startIdx + Math.max(sent, 0)) % stickers.length);
      saveStcConfig(cfg);
    }
  });

  autoHookQueue = task.catch(() => {});
  return task;
}

const plugin = {
  name: 'react-sticker',
  category: 'React Sticker',
  description: 'Koleksi stiker persisten, bom reactstc & auto-react stiker',
  commands: [
    'addstc',
    'delstc',
    'clearstc',
    'liststc',
    'reactstc',
    'setreactstc',
    'stopreact',
    'autoaddstc',
    'autoreactstc',
  ],
  async execute({ sock, msg, cmd, text }) {
    switch (cmd) {
      case 'addstc':
        return handleAddStc(sock, msg);
      case 'delstc':
        return handleDelStc(sock, msg, text);
      case 'clearstc':
        return handleClearStc(sock, msg);
      case 'liststc':
        return handleListStc(sock, msg);
      case 'reactstc':
        return handleReactStc(sock, msg, text);
      case 'setreactstc':
        return handleSetReactStc(sock, msg, text);
      case 'stopreact':
        return handleStopReactStc(sock, msg);
      case 'autoaddstc':
        return handleAutoAddStcToggle(sock, msg, text);
      case 'autoreactstc':
        return handleAutoReactStcToggle(sock, msg, text);
      default:
        return undefined;
    }
  },
  onOutboundMessage(msgId) {
    markBotOutboundId(msgId);
  },
  onMessage({ sock, msg, senderIsOwner, isCommand }) {
    return processAutoStickerHooks(sock, msg, senderIsOwner, { isCommand });
  },
};

module.exports = {
  plugin,
  STC_PATH,
  loadStc,
  saveStc,
  loadStcConfig,
  saveStcConfig,
  normalizeStickerForStorage,
  hydrateStickerForRelay,
  addStickerToDatabase,
  buildQuotedTargetKey,
  resolveAutoReactCount,
  applyReactCountSetting,
  describeReactCount,
  markBotOutboundId,
  handleAddStc,
  handleDelStc,
  handleClearStc,
  handleListStc,
  handleReactStc,
  handleSetReactStc,
  handleStopReactStc,
  handleAutoAddStcToggle,
  handleAutoReactStcToggle,
  processAutoStickerHooks,
};
