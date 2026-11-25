// audio-sticker.js
// Fitur WhatsApp Audio Sticker — menggabungkan stiker WebP (dengan deskripsi/EXIF ALDY)
// dan audio/voice note (diubah ke OGG/Opus via FFmpeg) ke dalam protobuf field 134.

const fs = require('fs');
const path = require('path');
const { readFile } = require('fs/promises');
const { randomBytes, createCipheriv, createHmac, createHash, hkdfSync } = require('crypto');
const { spawn } = require('child_process');
const {
  proto,
  downloadContentFromMessage,
  normalizeMessageContent,
  getContentType,
} = require('@whiskeysockets/baileys');

const DB_DIR = path.join(__dirname, 'database');
const ASTC_CONFIG_PATH = path.join(DB_DIR, 'audiostc-config.json');
const ASTC_COVER_PATH = path.join(DB_DIR, 'audiostc-cover.webp');
const DEFAULT_STICKER_IMAGE = path.join(__dirname, 'assets', 'banner.jpg');
const DEFAULT_STICKER_NAME = 'ALDY';
const COVER_TTL_MS = 5 * 60 * 60 * 1000; // 5 jam

const HKDF_INFO = {
  audio: 'WhatsApp Audio Keys',
  sticker: 'WhatsApp Image Keys',
};

const RAW_FIELDS_SYMBOL = Symbol('rawFields');
let activeRawEncodes = 0;
let baseProtoEncode = null;
let coverCleanupTimer = null;

/**
 * Memastikan direktori database tersedia.
 */
function ensureDbDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

/**
 * Memastikan path yang akan dihapus benar-benar file cover terkelola di dalam direktori database
 * (tidak pernah menghapus aset permanen seperti assets/banner.jpg).
 */
function isManagedCoverPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedDbDir = path.resolve(DB_DIR);
  const resolvedDefault = path.resolve(DEFAULT_STICKER_IMAGE);
  if (resolvedTarget === resolvedDefault) return false;
  return (
    resolvedTarget === path.resolve(ASTC_COVER_PATH) ||
    resolvedTarget.startsWith(`${resolvedDbDir}${path.sep}`)
  );
}

/**
 * Menghapus file dari penyimpanan secara aman (idempoten).
 */
function safeUnlink(filePath) {
  if (!isManagedCoverPath(filePath)) return false;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (err) {
    console.error('[AUDIO-STC] Gagal menghapus file cover:', err.message || err);
  }
  return false;
}

/**
 * Membatalkan timer penghapusan otomatis cover yang sedang aktif.
 */
function stopCoverCleanupTimer() {
  if (coverCleanupTimer) {
    clearTimeout(coverCleanupTimer);
    coverCleanupTimer = null;
  }
}

/**
 * Memformat sisa waktu kadaluwarsa cover ke bentuk mudah dibaca (contoh: "4 jam 59 menit").
 */
function formatRemainingDuration(ms) {
  const totalSec = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours} jam ${minutes} menit` : `${hours} jam`;
  }
  if (minutes > 0) {
    return `${minutes} menit`;
  }
  return `${seconds} detik`;
}

/**
 * Membaca konfigurasi gambar/nama deskripsi untuk Audio Sticker.
 */
function loadAudioStickerConfig() {
  const defaults = {
    packName: DEFAULT_STICKER_NAME,
    publisher: DEFAULT_STICKER_NAME,
    customCoverPath: null,
    customCoverId: null,
    customCoverSavedAt: null,
    customCoverExpiresAt: null,
  };
  try {
    ensureDbDir();
    if (!fs.existsSync(ASTC_CONFIG_PATH)) {
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(ASTC_CONFIG_PATH, 'utf8'));
    return { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (err) {
    return defaults;
  }
}

/**
 * Menyimpan konfigurasi Audio Sticker.
 */
function saveAudioStickerConfig(cfg) {
  ensureDbDir();
  fs.writeFileSync(ASTC_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/**
 * Menentukan waktu simpan & batas kadaluwarsa cover (mendukung file lama berbasis mtime).
 */
function resolveCoverTimestamps(cfg, coverPath, ttlMs = COVER_TTL_MS) {
  let savedAt = Number(cfg?.customCoverSavedAt);
  if (!Number.isFinite(savedAt) || savedAt <= 0) {
    try {
      if (coverPath && fs.existsSync(coverPath)) {
        savedAt = fs.statSync(coverPath).mtimeMs;
      }
    } catch (_err) {
      savedAt = 0;
    }
  }
  let expiresAt = Number(cfg?.customCoverExpiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    expiresAt = savedAt > 0 ? savedAt + ttlMs : 0;
  }
  return { savedAt, expiresAt };
}

/**
 * Menghapus gambar cover tersimpan dari disk & membersihkan metadata cover di config.
 * Mendukung expectedCoverId agar tidak salah menghapus gambar baru jika .setastc dijalankan bersamaan.
 */
function removeStoredCover({ expectedCoverId = null, expectedCoverPath = null, reason = 'manual' } = {}) {
  const cfg = loadAudioStickerConfig();

  if (expectedCoverId && cfg.customCoverId && cfg.customCoverId !== expectedCoverId) {
    return { removed: false, skipped: true, reason: 'replaced' };
  }
  if (!expectedCoverId && expectedCoverPath && cfg.customCoverPath && path.resolve(cfg.customCoverPath) !== path.resolve(expectedCoverPath)) {
    return { removed: false, skipped: true, reason: 'replaced' };
  }

  stopCoverCleanupTimer();

  const targets = new Set();
  if (cfg.customCoverPath && isManagedCoverPath(cfg.customCoverPath)) {
    targets.add(path.resolve(cfg.customCoverPath));
  }
  if (expectedCoverPath && isManagedCoverPath(expectedCoverPath)) {
    targets.add(path.resolve(expectedCoverPath));
  }
  targets.add(path.resolve(ASTC_COVER_PATH));

  let fileDeleted = false;
  for (const target of targets) {
    if (safeUnlink(target)) {
      fileDeleted = true;
    }
  }

  const hadConfigCover = Boolean(
    cfg.customCoverPath || cfg.customCoverId || cfg.customCoverSavedAt || cfg.customCoverExpiresAt
  );
  if (hadConfigCover) {
    cfg.customCoverPath = null;
    cfg.customCoverId = null;
    cfg.customCoverSavedAt = null;
    cfg.customCoverExpiresAt = null;
    saveAudioStickerConfig(cfg);
  }

  if (fileDeleted || hadConfigCover) {
    if (reason === 'used') {
      console.log('[AUDIO-STC] Gambar cover sudah dijadikan stiker dan langsung dihapus dari penyimpanan.');
    } else if (reason === 'expired') {
      console.log('[AUDIO-STC] Gambar cover belum dijadikan stiker selama 5 jam dan otomatis dihapus dari penyimpanan.');
    }
  }

  return { removed: fileDeleted || hadConfigCover, fileDeleted, reason };
}

/**
 * Mengecek apakah gambar cover tersimpan sudah melewati batas 5 jam.
 * Jika sudah kadaluwarsa -> langsung dihapus. Jika belum -> jadwalkan timer sisa waktunya.
 */
function purgeExpiredCoverIfNeeded({ now = Date.now(), ttlMs = COVER_TTL_MS, reschedule = true } = {}) {
  const cfg = loadAudioStickerConfig();
  const configuredPath = cfg.customCoverPath && isManagedCoverPath(cfg.customCoverPath)
    ? cfg.customCoverPath
    : null;
  const diskPath = configuredPath && fs.existsSync(configuredPath)
    ? configuredPath
    : (fs.existsSync(ASTC_COVER_PATH) ? ASTC_COVER_PATH : null);

  if (!diskPath) {
    stopCoverCleanupTimer();
    if (cfg.customCoverPath || cfg.customCoverId || cfg.customCoverSavedAt || cfg.customCoverExpiresAt) {
      cfg.customCoverPath = null;
      cfg.customCoverId = null;
      cfg.customCoverSavedAt = null;
      cfg.customCoverExpiresAt = null;
      saveAudioStickerConfig(cfg);
    }
    return { active: false, expired: false, removed: false, remainingMs: 0 };
  }

  const { savedAt, expiresAt } = resolveCoverTimestamps(cfg, diskPath, ttlMs);
  const remainingMs = expiresAt - now;

  if (remainingMs <= 0) {
    const res = removeStoredCover({
      expectedCoverId: cfg.customCoverId || null,
      expectedCoverPath: diskPath,
      reason: 'expired',
    });
    return { active: false, expired: true, removed: res.removed, remainingMs: 0 };
  }

  // Pastikan metadata waktu tersimpan untuk cover legacy agar persisten lintas restart
  if (cfg.customCoverPath !== diskPath || !cfg.customCoverSavedAt || !cfg.customCoverExpiresAt) {
    cfg.customCoverPath = diskPath;
    cfg.customCoverId = cfg.customCoverId || randomBytes(8).toString('hex');
    cfg.customCoverSavedAt = savedAt || now;
    cfg.customCoverExpiresAt = expiresAt;
    saveAudioStickerConfig(cfg);
  }

  if (reschedule) {
    scheduleCoverCleanup(remainingMs, cfg.customCoverId || null);
  }

  return {
    active: true,
    expired: false,
    removed: false,
    remainingMs,
    coverPath: diskPath,
    coverId: cfg.customCoverId || null,
    expiresAt,
  };
}

/**
 * Menjadwalkan penghapusan otomatis cover setelah batas waktu TTL habis.
 * Menggunakan .unref() agar timer tidak menahan proses Node saat shutdown/testing.
 */
function scheduleCoverCleanup(delayMs = COVER_TTL_MS, expectedCoverId = null) {
  stopCoverCleanupTimer();
  const safeDelay = Math.max(0, Math.floor(Number(delayMs) || 0));
  coverCleanupTimer = setTimeout(() => {
    coverCleanupTimer = null;
    try {
      const cfg = loadAudioStickerConfig();
      if (expectedCoverId && cfg.customCoverId && cfg.customCoverId !== expectedCoverId) {
        return;
      }
      removeStoredCover({ expectedCoverId, reason: 'expired' });
    } catch (err) {
      console.error('[AUDIO-STC] Error auto-hapus cover:', err.message || err);
    }
  }, safeDelay);

  if (typeof coverCleanupTimer.unref === 'function') {
    coverCleanupTimer.unref();
  }
  return coverCleanupTimer;
}

/**
 * Inisialisasi pengecekan & penjadwalan ulang pembersihan cover saat modul dimuat.
 */
function initAudioStickerCleanup(options = {}) {
  return purgeExpiredCoverIfNeeded({ reschedule: true, ...options });
}

/**
 * Meng-encode unsigned integer menjadi format varint protobuf.
 */
function varint(n) {
  const out = [];
  let val = Number(n);
  while (val > 127) {
    out.push((val % 128) | 128);
    val = Math.floor(val / 128);
  }
  out.push(val);
  return Buffer.from(out);
}

/**
 * Membungkus field protobuf wire-type 2 (length-delimited).
 */
function ld(fieldNumber, body) {
  return Buffer.concat([varint(fieldNumber * 8 + 2), varint(body.length), body]);
}

/**
 * Menjalankan FFmpeg dengan input Buffer melalui stdin dan output Buffer melalui stdout.
 */
function runFFmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    const out = [];
    let errLog = '';

    proc.stdout.on('data', (chunk) => out.push(chunk));
    proc.stderr.on('data', (chunk) => {
      errLog += chunk.toString();
    });
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        return reject(new Error('FFmpeg tidak ditemukan di sistem. Pastikan ffmpeg sudah terpasang.'));
      }
      reject(err);
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(errLog.slice(-500) || `FFmpeg gagal dengan kode ${code}`));
      }
      resolve(Buffer.concat(out));
    });

    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
  });
}

/**
 * Mengonversi audio apa pun ke format OGG/Opus yang kompatibel dengan WhatsApp.
 */
async function toOpus(inputBuffer) {
  const buf = await runFFmpeg([
    '-v', 'error',
    '-i', 'pipe:0',
    '-vn',
    '-map_metadata', '-1',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-ar', '48000',
    '-ac', '1',
    '-f', 'ogg',
    'pipe:1',
  ], inputBuffer);

  return {
    buf,
    mimetype: 'audio/ogg; codecs=opus',
  };
}

/**
 * Mengonversi gambar (JPG/PNG/WebP) menjadi stiker WebP berukuran 512x512 dengan padding transparan.
 */
function toWebp(inputBuffer) {
  return runFFmpeg([
    '-v', 'error',
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    '-c:v', 'libwebp',
    '-f', 'webp',
    'pipe:1',
  ], inputBuffer);
}

/**
 * Membaca dimensi dan status animasi dari header kontainer RIFF/WEBP.
 */
function parseWebp(buf) {
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('Buffer bukan format WebP yang valid');
  }

  const chunk = buf.toString('ascii', 12, 16);

  if (chunk === 'VP8 ') {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
      isAnimated: false,
    };
  }

  if (chunk === 'VP8L') {
    return {
      width: 1 + (buf[21] | ((buf[22] & 0x3f) << 8)),
      height: 1 + ((buf[22] >> 6) | (buf[23] << 2) | ((buf[24] & 0x0f) << 10)),
      isAnimated: false,
    };
  }

  if (chunk === 'VP8X') {
    return {
      width: 1 + buf.readUIntLE(24, 3),
      height: 1 + buf.readUIntLE(27, 3),
      isAnimated: (buf[20] & 2) !== 0,
    };
  }

  throw new Error(`Chunk WebP tidak didukung: ${chunk}`);
}

/**
 * Membentuk payload EXIF metadata stiker WhatsApp (pack name, publisher/author, emojis).
 */
function buildWhatsAppExifPayload({ packId, packName, publisher, emojis }) {
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': packId || 'aldy-audio-sticker-pack',
    'sticker-pack-name': packName || DEFAULT_STICKER_NAME,
    'sticker-pack-publisher': publisher || DEFAULT_STICKER_NAME,
    emojis: Array.isArray(emojis) && emojis.length ? emojis : ['🎵'],
  }), 'utf8');

  const tiffHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF ('II*')
    0x08, 0x00, 0x00, 0x00, // Offset IFD0
    0x01, 0x00,             // Jumlah entry (1)
    0x41, 0x57,             // Tag WhatsApp 0x5741 ('AW')
    0x07, 0x00,             // Tipe UNDEFINED
    0x00, 0x00, 0x00, 0x00, // Panjang payload JSON (diisi di bawah)
    0x16, 0x00, 0x00, 0x00, // Offset data (22 byte setelah awal header)
  ]);
  tiffHeader.writeUInt32LE(json.length, 14);
  return Buffer.concat([tiffHeader, json]);
}

/**
 * Menyematkan chunk EXIF metadata WhatsApp ke dalam buffer WebP (VP8 / VP8L / VP8X)
 * tanpa memerlukan dependensi native tambahan.
 */
function injectWebpExif(webpBuffer, metadata = {}) {
  const info = parseWebp(webpBuffer);
  const chunks = [];
  let offset = 12;

  while (offset + 8 <= webpBuffer.length) {
    const tag = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, webpBuffer.length);
    const payload = webpBuffer.subarray(dataStart, dataEnd);
    chunks.push({ tag, payload });
    offset = dataStart + size + (size % 2);
  }

  const formatChunk = (tag, payload) => {
    const head = Buffer.alloc(8);
    head.write(tag, 0, 4, 'ascii');
    head.writeUInt32LE(payload.length, 4);
    const pad = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
    return Buffer.concat([head, payload, pad]);
  };

  const exifPayload = buildWhatsAppExifPayload(metadata);
  const nonExifChunks = chunks.filter((c) => c.tag !== 'EXIF');
  const encodedChunks = [];

  if (nonExifChunks[0]?.tag === 'VP8X') {
    const vp8xPayload = Buffer.from(nonExifChunks[0].payload);
    vp8xPayload[0] = vp8xPayload[0] | 0x08; // Aktifkan flag EXIF
    encodedChunks.push(formatChunk('VP8X', vp8xPayload));
    for (const c of nonExifChunks.slice(1)) {
      encodedChunks.push(formatChunk(c.tag, c.payload));
    }
  } else {
    const hasAlpha = nonExifChunks.some((c) => c.tag === 'VP8L' || c.tag === 'ALPH');
    const vp8xPayload = Buffer.alloc(10, 0);
    vp8xPayload[0] = 0x08 | (hasAlpha ? 0x10 : 0x00) | (info.isAnimated ? 0x02 : 0x00);
    vp8xPayload.writeUIntLE(info.width - 1, 4, 3);
    vp8xPayload.writeUIntLE(info.height - 1, 7, 3);
    encodedChunks.push(formatChunk('VP8X', vp8xPayload));
    for (const c of nonExifChunks) {
      encodedChunks.push(formatChunk(c.tag, c.payload));
    }
  }

  encodedChunks.push(formatChunk('EXIF', exifPayload));

  const body = Buffer.concat(encodedChunks);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([riffHeader, body]);
}

/**
 * Mengenkripsi buffer media (audio atau sticker) dan mengunggahnya ke server WhatsApp
 * menggunakan sock.waUploadToServer milik Custom Baileys (menerima Buffer langsung).
 */
async function encryptAndUploadMedia(sock, plainBuffer, kind) {
  const mediaKey = randomBytes(32);
  const expanded = Buffer.from(
    hkdfSync('sha256', mediaKey, Buffer.alloc(32), HKDF_INFO[kind], 112)
  );

  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);

  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);

  const mac = createHmac('sha256', macKey)
    .update(iv)
    .update(enc)
    .digest()
    .subarray(0, 10);

  const encryptedFile = Buffer.concat([enc, mac]);
  const fileEncSha256 = createHash('sha256').update(encryptedFile).digest();
  const fileSha256 = createHash('sha256').update(plainBuffer).digest();

  const uploadRes = await sock.waUploadToServer(encryptedFile, {
    fileEncSha256B64: fileEncSha256.toString('base64'),
    mediaType: kind,
  });

  if (!uploadRes?.directPath) {
    throw new Error(`Upload ${kind} gagal: server tidak mengembalikan directPath`);
  }

  return {
    url: uploadRes.mediaUrl || `https://mmg.whatsapp.net${uploadRes.directPath}`,
    directPath: uploadRes.directPath,
    mediaKey,
    fileEncSha256,
    fileSha256,
    fileLength: plainBuffer.length,
    mediaKeyTimestamp: Math.floor(Date.now() / 1000),
  };
}

/**
 * Membangun payload protobuf Message dengan field kustom 134 (Audio Sticker).
 */
function buildAudioStickerPayload({ audioUpload, audioMimetype, stickerUpload, webpInfo, stickerDesc }) {
  const mediaDomainInfo = (key) =>
    ld(74, Buffer.concat([
      Buffer.from([0x08, 0x01]),
      ld(2, key),
    ]));

  const audioBytes = Buffer.concat([
    Buffer.from(
      proto.Message.AudioMessage.encode(
        proto.Message.AudioMessage.create({
          url: audioUpload.url,
          mimetype: audioMimetype,
          fileSha256: audioUpload.fileSha256,
          fileEncSha256: audioUpload.fileEncSha256,
          fileLength: audioUpload.fileLength,
          mediaKey: audioUpload.mediaKey,
          directPath: audioUpload.directPath,
          mediaKeyTimestamp: audioUpload.mediaKeyTimestamp,
        })
      ).finish()
    ),
    ld(17, mediaDomainInfo(audioUpload.mediaKey)),
  ]);

  const stickerBase = Buffer.concat([
    Buffer.from(
      proto.Message.StickerMessage.encode(
        proto.Message.StickerMessage.create({
          url: stickerUpload.url,
          fileSha256: stickerUpload.fileSha256,
          fileEncSha256: stickerUpload.fileEncSha256,
          mediaKey: stickerUpload.mediaKey,
          mimetype: 'image/webp',
          height: webpInfo.height,
          width: webpInfo.width,
          directPath: stickerUpload.directPath,
          fileLength: stickerUpload.fileLength,
          mediaKeyTimestamp: stickerUpload.mediaKeyTimestamp,
          isAnimated: webpInfo.isAnimated,
          stickerSentTs: Date.now(),
          accessibilityLabel: stickerDesc || DEFAULT_STICKER_NAME,
          emojis: '🎵',
        })
      ).finish()
    ),
    ld(
      17,
      Buffer.concat([
        mediaDomainInfo(stickerUpload.mediaKey),
        ld(82, varint(13001)),
      ])
    ),
  ]);

  const futureProofBody = ld(
    1,
    ld(26, Buffer.concat([stickerBase, ld(26, audioBytes)]))
  );

  const payload = proto.Message.create({
    messageContextInfo: {
      messageSecret: randomBytes(32),
    },
  });
  payload[RAW_FIELDS_SYMBOL] = [[134, futureProofBody]];
  return payload;
}

/**
 * Mengirim payload yang membawa field raw protobuf (134) secara aman terhadap konkurensi.
 */
async function relayWithRawFields(sock, jid, payload) {
  if (activeRawEncodes === 0) {
    baseProtoEncode = proto.Message.encode;
    proto.Message.encode = function (msg, w) {
      const out = baseProtoEncode.call(this, msg, w);
      if (msg && msg[RAW_FIELDS_SYMBOL]) {
        for (const [fieldNum, body] of msg[RAW_FIELDS_SYMBOL]) {
          out.uint32(fieldNum * 8 + 2).bytes(body);
        }
      }
      return out;
    };
  }
  activeRawEncodes += 1;

  try {
    return await sock.relayMessage(jid, payload, {});
  } finally {
    activeRawEncodes -= 1;
    if (activeRawEncodes === 0 && baseProtoEncode) {
      proto.Message.encode = baseProtoEncode;
      baseProtoEncode = null;
    }
  }
}

/**
 * Mengambil pesan quoted ter-normalisasi atau pesan media langsung.
 */
function getQuotedAndOwnMessage(msg) {
  const normalized = normalizeMessageContent(msg?.message);
  if (!normalized) return { normalized: null, quoted: null };
  const type = getContentType(normalized);
  const ctx = (type && normalized[type]?.contextInfo) || msg?.message?.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : null;
  return { normalized, quoted };
}

/**
 * Mengunduh buffer audio dari quoted audioMessage atau dokumen audio.
 */
async function downloadQuotedAudio(msg) {
  const { quoted } = getQuotedAndOwnMessage(msg);
  if (!quoted) return null;

  let mediaObj = null;
  let mediaType = null;

  if (quoted.audioMessage) {
    mediaObj = quoted.audioMessage;
    mediaType = 'audio';
  } else if (quoted.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('audio/')) {
    mediaObj = quoted.documentMessage;
    mediaType = 'document';
  } else {
    return null;
  }

  const stream = await downloadContentFromMessage(mediaObj, mediaType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Mengambil buffer WebP stiker cover (custom dari setastc jika belum kadaluwarsa, atau default assets/banner.jpg),
 * lalu menyematkan metadata EXIF deskripsi stiker.
 */
async function prepareStickerBuffer(cfg, customDesc) {
  const activeState = purgeExpiredCoverIfNeeded({ reschedule: true });
  const freshCfg = loadAudioStickerConfig();
  const effectiveCfg = { ...freshCfg, ...(cfg && typeof cfg === 'object' ? {
    packName: cfg.packName || freshCfg.packName,
    publisher: cfg.publisher || freshCfg.publisher,
  } : {}) };
  const packName = (customDesc || effectiveCfg.packName || DEFAULT_STICKER_NAME).trim();
  let rawWebp;
  let usedCustomCover = false;
  let usedCoverId = null;
  let usedCoverPath = null;

  if (activeState.active && activeState.coverPath && fs.existsSync(activeState.coverPath)) {
    rawWebp = await readFile(activeState.coverPath);
    usedCustomCover = true;
    usedCoverId = activeState.coverId || freshCfg.customCoverId || null;
    usedCoverPath = activeState.coverPath;
  } else {
    if (!fs.existsSync(DEFAULT_STICKER_IMAGE)) {
      throw new Error(`Gambar stiker default tidak ditemukan: ${DEFAULT_STICKER_IMAGE}`);
    }
    const imgBuf = await readFile(DEFAULT_STICKER_IMAGE);
    rawWebp = await toWebp(imgBuf);
  }

  const stickerWithExif = injectWebpExif(rawWebp, {
    packId: 'aldy-audio-sticker-pack',
    packName,
    publisher: packName,
    emojis: ['🎵'],
  });

  const webpInfo = parseWebp(stickerWithExif);
  return {
    stickerBuf: stickerWithExif,
    webpInfo,
    packName,
    usedCustomCover,
    usedCoverId,
    usedCoverPath,
  };
}

/**
 * .setastc [reset|desc <nama>] — Mengatur gambar/stiker cover atau nama deskripsi Audio Sticker.
 */
async function handleSetAudioSticker(sock, msg, text) {
  const jid = msg.key.remoteJid;
  const coverStatus = purgeExpiredCoverIfNeeded({ reschedule: true });
  const cfg = loadAudioStickerConfig();
  const trimmed = (text || '').trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'reset') {
    removeStoredCover({ reason: 'reset' });
    const resetCfg = loadAudioStickerConfig();
    resetCfg.packName = DEFAULT_STICKER_NAME;
    resetCfg.publisher = DEFAULT_STICKER_NAME;
    saveAudioStickerConfig(resetCfg);
    return sock.sendMessage(jid, {
      text: `✅ Pengaturan Audio Sticker direset ke default (gambar banner & deskripsi *${DEFAULT_STICKER_NAME}*).`,
    }, { quoted: msg });
  }

  if (lower.startsWith('desc ')) {
    const newName = trimmed.slice(5).trim();
    if (!newName) {
      return sock.sendMessage(jid, { text: '❌ Contoh: *.setastc desc ALDY*' }, { quoted: msg });
    }
    cfg.packName = newName;
    cfg.publisher = newName;
    saveAudioStickerConfig(cfg);
    return sock.sendMessage(jid, {
      text: `✅ Nama deskripsi Audio Sticker diubah menjadi: *${newName}*`,
    }, { quoted: msg });
  }

  const { normalized, quoted } = getQuotedAndOwnMessage(msg);
  const target = quoted || normalized;

  let mediaObj = null;
  let mediaKind = null;
  if (target?.stickerMessage) {
    mediaObj = target.stickerMessage;
    mediaKind = 'sticker';
  } else if (target?.imageMessage) {
    mediaObj = target.imageMessage;
    mediaKind = 'image';
  }

  if (!mediaObj) {
    const coverInfoLine = coverStatus.active
      ? `🖼️ Cover kustom tersimpan (otomatis terhapus dalam *${formatRemainingDuration(coverStatus.remainingMs)}* atau segera setelah dipakai *.astc*).`
      : '🖼️ Cover saat ini: *default banner* (belum ada gambar kustom tersimpan).';
    return sock.sendMessage(jid, {
      text: [
        '❌ Kirim atau reply *gambar / stiker* dengan *.setastc* untuk menjadikannya gambar Audio Sticker.',
        `ℹ️ Deskripsi stiker saat ini: *${cfg.packName}*`,
        coverInfoLine,
        '• *.setastc desc <nama>* — ubah nama deskripsi stiker',
        '• *.setastc reset* — kembalikan ke default',
      ].join('\n'),
    }, { quoted: msg });
  }

  try {
    const stream = await downloadContentFromMessage(mediaObj, mediaKind);
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    const mediaBuf = Buffer.concat(chunks);
    const webpBuf = mediaKind === 'sticker' ? mediaBuf : await toWebp(mediaBuf);
    parseWebp(webpBuf); // Validasi format WebP

    ensureDbDir();
    fs.writeFileSync(ASTC_COVER_PATH, webpBuf);

    const savedAt = Date.now();
    const coverId = randomBytes(8).toString('hex');
    cfg.customCoverPath = ASTC_COVER_PATH;
    cfg.customCoverId = coverId;
    cfg.customCoverSavedAt = savedAt;
    cfg.customCoverExpiresAt = savedAt + COVER_TTL_MS;
    saveAudioStickerConfig(cfg);
    scheduleCoverCleanup(COVER_TTL_MS, coverId);

    return sock.sendMessage(jid, {
      text: [
        `✅ Gambar cover Audio Sticker berhasil disimpan! (Deskripsi: *${cfg.packName}*)`,
        '📌 Sekarang cukup reply audio/VN lalu ketik *.astc*.',
        '🗑️ Gambar akan langsung dihapus dari penyimpanan setelah dijadikan stiker, atau otomatis terhapus dalam *5 jam* jika belum dipakai.',
      ].join('\n'),
    }, { quoted: msg });
  } catch (err) {
    console.error('[AUDIO-STC] Error setastc:', err);
    return sock.sendMessage(jid, { text: `❌ Gagal mengatur gambar Audio Sticker: ${err.message}` }, { quoted: msg });
  }
}

/**
 * .astc / .audiostc [deskripsi] — Membuat & mengirim WhatsApp Audio Sticker dari audio/VN yang di-reply.
 */
async function handleAudioSticker(sock, msg, text) {
  const jid = msg.key.remoteJid;

  try {
    const rawAudio = await downloadQuotedAudio(msg);
    if (!rawAudio || rawAudio.length === 0) {
      return sock.sendMessage(jid, {
        text: '❌ Reply pesan *audio* atau *Voice Note* terlebih dahulu dengan perintah *.astc* (atau *.audiostc*)!',
      }, { quoted: msg });
    }

    await sock.sendMessage(jid, { text: '⏳ Membuat Audio Sticker...' }, { quoted: msg });

    const opus = rawAudio.subarray(0, 4).toString('ascii') === 'OggS'
      ? { buf: rawAudio, mimetype: 'audio/ogg; codecs=opus' }
      : await toOpus(rawAudio);

    const cfg = loadAudioStickerConfig();
    const customDesc = (text || '').trim();
    const {
      stickerBuf,
      webpInfo,
      packName,
      usedCustomCover,
      usedCoverId,
      usedCoverPath,
    } = await prepareStickerBuffer(cfg, customDesc);

    const [audioUpload, stickerUpload] = await Promise.all([
      encryptAndUploadMedia(sock, opus.buf, 'audio'),
      encryptAndUploadMedia(sock, stickerBuf, 'sticker'),
    ]);

    const payload = buildAudioStickerPayload({
      audioUpload,
      audioMimetype: opus.mimetype,
      stickerUpload,
      webpInfo,
      stickerDesc: packName,
    });

    await relayWithRawFields(sock, jid, payload);

    // Jika memakai gambar cover kustom dari penyimpanan, langsung hapus setelah stiker terkirim
    if (usedCustomCover) {
      removeStoredCover({
        expectedCoverId: usedCoverId,
        expectedCoverPath: usedCoverPath,
        reason: 'used',
      });
    }
  } catch (err) {
    console.error('[AUDIO-STC] Error:', err);
    await sock.sendMessage(jid, {
      text: `❌ Gagal membuat Audio Sticker: ${err.message}`,
    }, { quoted: msg });
  }
}

// Jalankan pembersihan/penjadwalan cover tersimpan segera saat modul dimuat
initAudioStickerCleanup();

module.exports = {
  RAW_FIELDS_SYMBOL,
  DEFAULT_STICKER_NAME,
  COVER_TTL_MS,
  ASTC_CONFIG_PATH,
  ASTC_COVER_PATH,
  varint,
  ld,
  toOpus,
  toWebp,
  parseWebp,
  buildWhatsAppExifPayload,
  injectWebpExif,
  encryptAndUploadMedia,
  buildAudioStickerPayload,
  relayWithRawFields,
  loadAudioStickerConfig,
  saveAudioStickerConfig,
  isManagedCoverPath,
  removeStoredCover,
  purgeExpiredCoverIfNeeded,
  scheduleCoverCleanup,
  stopCoverCleanupTimer,
  initAudioStickerCleanup,
  prepareStickerBuffer,
  handleSetAudioSticker,
  handleAudioSticker,
};
