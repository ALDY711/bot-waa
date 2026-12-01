// audio-sticker.js
// Fitur WhatsApp Audio Sticker — menggabungkan stiker WebP (statis/animasi, EXIF ALDY)
// dan audio/voice note/video/TTS (diubah ke OGG/Opus via FFmpeg) ke dalam protobuf field 134.
// Mendukung konversi langsung stiker biasa menjadi stiker bersuara (audio tersimpan, 2-langkah stiker->audio, maupun TTS 1-langkah).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFile } = require('fs/promises');
const { randomBytes, createCipheriv, createHmac, createHash, hkdfSync } = require('crypto');
const { spawn } = require('child_process');
const axios = require('axios');
const { baileys, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  proto,
  downloadContentFromMessage,
  normalizeMessageContent,
  getContentType,
} = baileys;

const ROOT_DIR = path.resolve(__dirname, '..');
const DB_DIR = path.join(ROOT_DIR, 'database');
const ASTC_CONFIG_PATH = path.join(DB_DIR, 'audiostc-config.json');
const ASTC_COVER_PATH = path.join(DB_DIR, 'audiostc-cover.webp');
const ASTC_AUDIO_PATH = path.join(DB_DIR, 'audiostc-audio.ogg');
const DEFAULT_STICKER_IMAGE = path.join(ROOT_DIR, 'assets', 'banner.jpg');
const DEFAULT_STICKER_NAME = 'ALDY';
const COVER_TTL_MS = 5 * 60 * 60 * 1000; // 5 jam
const AUDIO_TTL_MS = COVER_TTL_MS; // 5 jam
const TTS_MAX_TEXT_LENGTH = 500;
const TTS_CHUNK_MAX_LENGTH = 180;
const TTS_DEFAULT_LANG = 'id';

const HKDF_INFO = {
  audio: 'WhatsApp Audio Keys',
  sticker: 'WhatsApp Image Keys',
};

const RAW_FIELDS_SYMBOL = Symbol('rawFields');
let activeRawEncodes = 0;
let baseProtoEncode = null;
let coverCleanupTimer = null;
let audioCleanupTimer = null;

/**
 * Memastikan direktori database tersedia.
 */
function ensureDbDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

/**
 * Memastikan path berada di dalam direktori database terkelola dan bukan aset permanen.
 */
function isManagedStoragePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedDbDir = path.resolve(DB_DIR);
  const resolvedDefault = path.resolve(DEFAULT_STICKER_IMAGE);
  const resolvedConfig = path.resolve(ASTC_CONFIG_PATH);
  if (resolvedTarget === resolvedDefault || resolvedTarget === resolvedConfig) return false;
  return (
    resolvedTarget === path.resolve(ASTC_COVER_PATH) ||
    resolvedTarget === path.resolve(ASTC_AUDIO_PATH) ||
    resolvedTarget.startsWith(`${resolvedDbDir}${path.sep}`)
  );
}

/**
 * Memastikan path yang akan dihapus benar-benar file cover terkelola di dalam direktori database
 * (tidak pernah menghapus aset permanen seperti assets/banner.jpg maupun file audio terkelola).
 */
function isManagedCoverPath(targetPath) {
  if (!isManagedStoragePath(targetPath)) return false;
  return path.resolve(targetPath) !== path.resolve(ASTC_AUDIO_PATH);
}

/**
 * Memastikan path yang akan dihapus benar-benar file audio sementara terkelola di dalam direktori database.
 */
function isManagedAudioPath(targetPath) {
  if (!isManagedStoragePath(targetPath)) return false;
  return path.resolve(targetPath) !== path.resolve(ASTC_COVER_PATH);
}

/**
 * Menghapus file dari penyimpanan terkelola secara aman (idempoten).
 */
function safeUnlink(filePath, validator = isManagedStoragePath, label = 'file sementara') {
  if (!validator(filePath)) return false;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (err) {
    console.error(`[AUDIO-STC] Gagal menghapus ${label}:`, err.message || err);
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
 * Membatalkan timer penghapusan otomatis audio sementara yang sedang aktif.
 */
function stopAudioCleanupTimer() {
  if (audioCleanupTimer) {
    clearTimeout(audioCleanupTimer);
    audioCleanupTimer = null;
  }
}

/**
 * Memformat sisa waktu kadaluwarsa ke bentuk mudah dibaca (contoh: "4 jam 59 menit").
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
 * Membaca konfigurasi gambar/audio sementara & nama deskripsi untuk Audio Sticker.
 */
function loadAudioStickerConfig() {
  const defaults = {
    packName: DEFAULT_STICKER_NAME,
    publisher: DEFAULT_STICKER_NAME,
    customCoverPath: null,
    customCoverId: null,
    customCoverSavedAt: null,
    customCoverExpiresAt: null,
    customCoverDesc: null,
    customAudioPath: null,
    customAudioId: null,
    customAudioSavedAt: null,
    customAudioExpiresAt: null,
  };
  try {
    ensureDbDir();
    if (!fs.existsSync(ASTC_CONFIG_PATH)) {
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(ASTC_CONFIG_PATH, 'utf8'));
    return { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_err) {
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
 * Menentukan waktu simpan & batas kadaluwarsa item sementara (mendukung file legacy berbasis mtime).
 */
function resolveManagedTimestamps(savedAtRaw, expiresAtRaw, filePath, ttlMs) {
  let savedAt = Number(savedAtRaw);
  if (!Number.isFinite(savedAt) || savedAt <= 0) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        savedAt = fs.statSync(filePath).mtimeMs;
      }
    } catch (_err) {
      savedAt = 0;
    }
  }
  let expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    expiresAt = savedAt > 0 ? savedAt + ttlMs : 0;
  }
  return { savedAt, expiresAt };
}

/**
 * Menentukan waktu simpan & batas kadaluwarsa cover.
 */
function resolveCoverTimestamps(cfg, coverPath, ttlMs = COVER_TTL_MS) {
  return resolveManagedTimestamps(
    cfg?.customCoverSavedAt,
    cfg?.customCoverExpiresAt,
    coverPath,
    ttlMs
  );
}

/**
 * Menentukan waktu simpan & batas kadaluwarsa audio sementara.
 */
function resolveAudioTimestamps(cfg, audioPath, ttlMs = AUDIO_TTL_MS) {
  return resolveManagedTimestamps(
    cfg?.customAudioSavedAt,
    cfg?.customAudioExpiresAt,
    audioPath,
    ttlMs
  );
}

/**
 * Menyimpan buffer WebP stiker/gambar sebagai cover sementara (dengan TTL 5 jam & auto-hapus).
 */
function saveStoredCover(webpBuf, { desc = null, ttlMs = COVER_TTL_MS } = {}) {
  const webpInfo = parseWebp(webpBuf);
  ensureDbDir();
  fs.writeFileSync(ASTC_COVER_PATH, webpBuf);

  const cfg = loadAudioStickerConfig();
  const savedAt = Date.now();
  const coverId = randomBytes(8).toString('hex');
  const trimmedDesc = typeof desc === 'string' && desc.trim() ? desc.trim() : null;

  cfg.customCoverPath = ASTC_COVER_PATH;
  cfg.customCoverId = coverId;
  cfg.customCoverSavedAt = savedAt;
  cfg.customCoverExpiresAt = savedAt + ttlMs;
  cfg.customCoverDesc = trimmedDesc;
  saveAudioStickerConfig(cfg);
  scheduleCoverCleanup(ttlMs, coverId);

  return {
    coverPath: ASTC_COVER_PATH,
    coverId,
    savedAt,
    expiresAt: cfg.customCoverExpiresAt,
    customCoverDesc: trimmedDesc,
    webpInfo,
    cfg,
  };
}

/**
 * Menyimpan buffer audio OGG/Opus sementara (dengan TTL 5 jam & auto-hapus) untuk dipasangkan ke stiker biasa.
 */
function saveStoredAudio(opusBuf, { ttlMs = AUDIO_TTL_MS } = {}) {
  if (!Buffer.isBuffer(opusBuf) || opusBuf.length === 0) {
    throw new Error('Buffer audio kosong tidak dapat disimpan.');
  }
  ensureDbDir();
  fs.writeFileSync(ASTC_AUDIO_PATH, opusBuf);

  const cfg = loadAudioStickerConfig();
  const savedAt = Date.now();
  const audioId = randomBytes(8).toString('hex');

  cfg.customAudioPath = ASTC_AUDIO_PATH;
  cfg.customAudioId = audioId;
  cfg.customAudioSavedAt = savedAt;
  cfg.customAudioExpiresAt = savedAt + ttlMs;
  saveAudioStickerConfig(cfg);
  scheduleAudioCleanup(ttlMs, audioId);

  return {
    audioPath: ASTC_AUDIO_PATH,
    audioId,
    savedAt,
    expiresAt: cfg.customAudioExpiresAt,
    cfg,
  };
}

/**
 * Menghapus gambar/stiker cover tersimpan dari disk & membersihkan metadata cover di config.
 * Mendukung expectedCoverId agar tidak salah menghapus gambar baru jika .setastc dijalankan bersamaan.
 */
function removeStoredCover({ expectedCoverId = null, expectedCoverPath = null, reason = 'manual' } = {}) {
  const cfg = loadAudioStickerConfig();

  if (expectedCoverId && cfg.customCoverId && cfg.customCoverId !== expectedCoverId) {
    return { removed: false, skipped: true, reason: 'replaced' };
  }
  if (
    !expectedCoverId &&
    expectedCoverPath &&
    cfg.customCoverPath &&
    path.resolve(cfg.customCoverPath) !== path.resolve(expectedCoverPath)
  ) {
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
    if (safeUnlink(target, isManagedCoverPath, 'file cover')) {
      fileDeleted = true;
    }
  }

  const hadConfigCover = Boolean(
    cfg.customCoverPath ||
    cfg.customCoverId ||
    cfg.customCoverSavedAt ||
    cfg.customCoverExpiresAt ||
    cfg.customCoverDesc
  );
  if (hadConfigCover) {
    cfg.customCoverPath = null;
    cfg.customCoverId = null;
    cfg.customCoverSavedAt = null;
    cfg.customCoverExpiresAt = null;
    cfg.customCoverDesc = null;
    saveAudioStickerConfig(cfg);
  }

  if (fileDeleted || hadConfigCover) {
    if (reason === 'used') {
      console.log('[AUDIO-STC] Gambar/stiker cover sudah dijadikan stiker bersuara dan langsung dihapus dari penyimpanan.');
    } else if (reason === 'expired') {
      console.log('[AUDIO-STC] Gambar/stiker cover belum dijadikan stiker selama 5 jam dan otomatis dihapus dari penyimpanan.');
    }
  }

  return { removed: fileDeleted || hadConfigCover, fileDeleted, reason };
}

/**
 * Menghapus audio sementara tersimpan dari disk & membersihkan metadata audio di config.
 * Mendukung expectedAudioId agar tidak salah menghapus audio baru jika .setastc dijalankan bersamaan.
 */
function removeStoredAudio({ expectedAudioId = null, expectedAudioPath = null, reason = 'manual' } = {}) {
  const cfg = loadAudioStickerConfig();

  if (expectedAudioId && cfg.customAudioId && cfg.customAudioId !== expectedAudioId) {
    return { removed: false, skipped: true, reason: 'replaced' };
  }
  if (
    !expectedAudioId &&
    expectedAudioPath &&
    cfg.customAudioPath &&
    path.resolve(cfg.customAudioPath) !== path.resolve(expectedAudioPath)
  ) {
    return { removed: false, skipped: true, reason: 'replaced' };
  }

  stopAudioCleanupTimer();

  const targets = new Set();
  if (cfg.customAudioPath && isManagedAudioPath(cfg.customAudioPath)) {
    targets.add(path.resolve(cfg.customAudioPath));
  }
  if (expectedAudioPath && isManagedAudioPath(expectedAudioPath)) {
    targets.add(path.resolve(expectedAudioPath));
  }
  targets.add(path.resolve(ASTC_AUDIO_PATH));

  let fileDeleted = false;
  for (const target of targets) {
    if (safeUnlink(target, isManagedAudioPath, 'file audio sementara')) {
      fileDeleted = true;
    }
  }

  const hadConfigAudio = Boolean(
    cfg.customAudioPath ||
    cfg.customAudioId ||
    cfg.customAudioSavedAt ||
    cfg.customAudioExpiresAt
  );
  if (hadConfigAudio) {
    cfg.customAudioPath = null;
    cfg.customAudioId = null;
    cfg.customAudioSavedAt = null;
    cfg.customAudioExpiresAt = null;
    saveAudioStickerConfig(cfg);
  }

  if (fileDeleted || hadConfigAudio) {
    if (reason === 'used') {
      console.log('[AUDIO-STC] Audio sementara sudah dipasang ke stiker bersuara dan langsung dihapus dari penyimpanan.');
    } else if (reason === 'expired') {
      console.log('[AUDIO-STC] Audio sementara belum dipakai selama 5 jam dan otomatis dihapus dari penyimpanan.');
    }
  }

  return { removed: fileDeleted || hadConfigAudio, fileDeleted, reason };
}

/**
 * Mengecek apakah gambar/stiker cover tersimpan sudah melewati batas 5 jam.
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
    if (
      cfg.customCoverPath ||
      cfg.customCoverId ||
      cfg.customCoverSavedAt ||
      cfg.customCoverExpiresAt ||
      cfg.customCoverDesc
    ) {
      cfg.customCoverPath = null;
      cfg.customCoverId = null;
      cfg.customCoverSavedAt = null;
      cfg.customCoverExpiresAt = null;
      cfg.customCoverDesc = null;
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
    coverDesc: cfg.customCoverDesc || null,
    expiresAt,
  };
}

/**
 * Mengecek apakah audio sementara tersimpan sudah melewati batas 5 jam.
 * Jika sudah kadaluwarsa -> langsung dihapus. Jika belum -> jadwalkan timer sisa waktunya.
 */
function purgeExpiredAudioIfNeeded({ now = Date.now(), ttlMs = AUDIO_TTL_MS, reschedule = true } = {}) {
  const cfg = loadAudioStickerConfig();
  const configuredPath = cfg.customAudioPath && isManagedAudioPath(cfg.customAudioPath)
    ? cfg.customAudioPath
    : null;
  const diskPath = configuredPath && fs.existsSync(configuredPath)
    ? configuredPath
    : (fs.existsSync(ASTC_AUDIO_PATH) ? ASTC_AUDIO_PATH : null);

  if (!diskPath) {
    stopAudioCleanupTimer();
    if (cfg.customAudioPath || cfg.customAudioId || cfg.customAudioSavedAt || cfg.customAudioExpiresAt) {
      cfg.customAudioPath = null;
      cfg.customAudioId = null;
      cfg.customAudioSavedAt = null;
      cfg.customAudioExpiresAt = null;
      saveAudioStickerConfig(cfg);
    }
    return { active: false, expired: false, removed: false, remainingMs: 0 };
  }

  const { savedAt, expiresAt } = resolveAudioTimestamps(cfg, diskPath, ttlMs);
  const remainingMs = expiresAt - now;

  if (remainingMs <= 0) {
    const res = removeStoredAudio({
      expectedAudioId: cfg.customAudioId || null,
      expectedAudioPath: diskPath,
      reason: 'expired',
    });
    return { active: false, expired: true, removed: res.removed, remainingMs: 0 };
  }

  if (cfg.customAudioPath !== diskPath || !cfg.customAudioSavedAt || !cfg.customAudioExpiresAt) {
    cfg.customAudioPath = diskPath;
    cfg.customAudioId = cfg.customAudioId || randomBytes(8).toString('hex');
    cfg.customAudioSavedAt = savedAt || now;
    cfg.customAudioExpiresAt = expiresAt;
    saveAudioStickerConfig(cfg);
  }

  if (reschedule) {
    scheduleAudioCleanup(remainingMs, cfg.customAudioId || null);
  }

  return {
    active: true,
    expired: false,
    removed: false,
    remainingMs,
    audioPath: diskPath,
    audioId: cfg.customAudioId || null,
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
 * Menjadwalkan penghapusan otomatis audio sementara setelah batas waktu TTL habis.
 */
function scheduleAudioCleanup(delayMs = AUDIO_TTL_MS, expectedAudioId = null) {
  stopAudioCleanupTimer();
  const safeDelay = Math.max(0, Math.floor(Number(delayMs) || 0));
  audioCleanupTimer = setTimeout(() => {
    audioCleanupTimer = null;
    try {
      const cfg = loadAudioStickerConfig();
      if (expectedAudioId && cfg.customAudioId && cfg.customAudioId !== expectedAudioId) {
        return;
      }
      removeStoredAudio({ expectedAudioId, reason: 'expired' });
    } catch (err) {
      console.error('[AUDIO-STC] Error auto-hapus audio:', err.message || err);
    }
  }, safeDelay);

  if (typeof audioCleanupTimer.unref === 'function') {
    audioCleanupTimer.unref();
  }
  return audioCleanupTimer;
}

/**
 * Inisialisasi pengecekan & penjadwalan ulang pembersihan cover & audio sementara saat modul dimuat.
 */
function initAudioStickerCleanup(options = {}) {
  const cover = purgeExpiredCoverIfNeeded({ reschedule: true, ...options });
  const audio = purgeExpiredAudioIfNeeded({ reschedule: true, ...options });
  return {
    ...cover,
    cover,
    audio,
  };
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
 * Menjalankan FFmpeg dengan optional input Buffer melalui stdin dan output Buffer melalui stdout.
 */
function runFFmpeg(args, input = null) {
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
    if (input !== null && input !== undefined) {
      proc.stdin.end(input);
    } else {
      proc.stdin.end();
    }
  });
}

/**
 * Memeriksa apakah buffer sudah merupakan OGG/Opus valid milik WhatsApp.
 */
function isOggOpus(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 36 &&
    buf.subarray(0, 4).toString('ascii') === 'OggS' &&
    buf.subarray(0, 64).includes(Buffer.from('OpusHead'))
  );
}

/**
 * Mengonversi audio atau track audio video apa pun (MP3/WAV/M4A/AAC/MP4/MOV/WebM/OGG)
 * ke format OGG/Opus yang kompatibel dengan WhatsApp.
 * Memakai file sementara seekable di os.tmpdir() agar MP4/M4A dengan atom moov di akhir tidak gagal.
 */
async function toOpus(inputBuffer) {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
    throw new Error('Buffer input audio kosong.');
  }
  const tmpFile = path.join(
    os.tmpdir(),
    `aldy-astc-in-${Date.now()}-${randomBytes(6).toString('hex')}.bin`
  );
  await fs.promises.writeFile(tmpFile, inputBuffer);
  try {
    const buf = await runFFmpeg([
      '-v', 'error',
      '-i', tmpFile,
      '-vn',
      '-map_metadata', '-1',
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-ar', '48000',
      '-ac', '1',
      '-f', 'ogg',
      'pipe:1',
    ]);
    if (!buf || buf.length === 0) {
      throw new Error('Output audio kosong. Pastikan media memiliki track suara.');
    }
    return {
      buf,
      mimetype: 'audio/ogg; codecs=opus',
    };
  } catch (err) {
    const errMsg = String(err?.message || err || '');
    if (/Output file does not contain any stream|matches no streams|Stream map/i.test(errMsg)) {
      throw new Error('Media/video tersebut tidak memiliki track audio (suara).');
    }
    throw err;
  } finally {
    await fs.promises.unlink(tmpFile).catch(() => {});
  }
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
 * Mem-parsing argumen TTS dari teks perintah `.astc`.
 * Mendukung:
 *   - `tts <teks>` / `tts:<lang> <teks>`
 *   - `say <teks>` / `say:<lang> <teks>`
 *   - `suara <teks>` / `suara:<lang> <teks>`
 */
function parseTtsArgs(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(tts|say|suara)(?::([a-z]{2}(?:-[a-z]{2})?))?(?:\s+([\s\S]*))?$/i);
  if (!match) return null;

  const lang = (match[2] || TTS_DEFAULT_LANG).toLowerCase();
  const content = (match[3] || '').trim();
  if (!content) {
    return {
      lang,
      text: '',
      error: '❌ Masukkan teks suara setelah perintah TTS! Contoh: *.astc tts Halo semuanya* atau *.astc tts:en Hello world*',
    };
  }
  if (content.length > TTS_MAX_TEXT_LENGTH) {
    return {
      lang,
      text: content,
      error: `❌ Teks TTS terlalu panjang (${content.length} karakter). Maksimal *${TTS_MAX_TEXT_LENGTH} karakter*.`,
    };
  }
  return { lang, text: content, error: null };
}

/**
 * Memecah teks panjang menjadi potongan <= maxLen karakter tanpa memotong tengah kata.
 */
function splitTtsChunks(text, maxLen = TTS_CHUNK_MAX_LENGTH) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks = [];
  let remaining = cleaned;
  while (remaining.length > maxLen) {
    let splitIdx = -1;
    const window = remaining.slice(0, maxLen + 1);
    const punctMatches = [...window.matchAll(/[.!?,;:]\s/g)];
    if (punctMatches.length > 0) {
      splitIdx = punctMatches[punctMatches.length - 1].index + 1;
    } else {
      splitIdx = window.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

/**
 * Mengambil audio MP3 dari Google Translate TTS (suara natural).
 */
async function fetchGoogleTtsMp3(text, lang = TTS_DEFAULT_LANG) {
  const chunks = splitTtsChunks(text, TTS_CHUNK_MAX_LENGTH);
  if (!chunks.length) {
    throw new Error('Teks TTS kosong.');
  }
  const buffers = [];
  for (const chunk of chunks) {
    const res = await axios.get('https://translate.google.com/translate_tts', {
      params: {
        ie: 'UTF-8',
        client: 'tw-ob',
        tl: lang,
        q: chunk,
      },
      responseType: 'arraybuffer',
      timeout: 12000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Referer: 'https://translate.google.com/',
      },
    });
    const part = Buffer.from(res.data || []);
    if (part.length < 128) {
      throw new Error('Respon Google TTS tidak valid atau terlalu pendek.');
    }
    buffers.push(part);
  }
  return Buffer.concat(buffers);
}

/**
 * Fallback lokal menggunakan espeak untuk menghasilkan WAV bila layanan TTS online tidak terjangkau.
 */
function synthesizeEspeakWav(text, lang = TTS_DEFAULT_LANG) {
  const safeLang = /^[a-z]{2}(?:-[a-z]{2})?$/i.test(lang) ? lang.toLowerCase() : TTS_DEFAULT_LANG;
  return new Promise((resolve, reject) => {
    const proc = spawn('espeak', ['-v', safeLang, '-s', '145', '--stdout', text]);
    const out = [];
    let errLog = '';

    proc.stdout.on('data', (chunk) => out.push(chunk));
    proc.stderr.on('data', (chunk) => {
      errLog += chunk.toString();
    });
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        return reject(new Error('Fallback espeak tidak terpasang di sistem.'));
      }
      reject(err);
    });
    proc.on('close', (code) => {
      const wav = Buffer.concat(out);
      if (code !== 0 || wav.length < 44) {
        return reject(new Error(errLog.slice(-300) || `espeak gagal dengan kode ${code}`));
      }
      resolve(wav);
    });
  });
}

/**
 * Menghasilkan buffer audio OGG/Opus dari teks (TTS).
 * Prioritas 1: Google Translate TTS (suara natural), Fallback: espeak lokal.
 */
async function synthesizeTtsToOpus(text, lang = TTS_DEFAULT_LANG, { forceFallback = false } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new Error('Teks TTS tidak boleh kosong.');
  }

  let rawAudio = null;
  let engine = 'gtts';

  if (!forceFallback) {
    try {
      rawAudio = await fetchGoogleTtsMp3(cleanText, lang);
      engine = 'gtts';
    } catch (gttsErr) {
      console.warn(`[AUDIO-STC] Google TTS gagal (${gttsErr.message}), beralih ke fallback espeak...`);
    }
  }

  if (!rawAudio) {
    try {
      rawAudio = await synthesizeEspeakWav(cleanText, lang);
      engine = 'espeak';
    } catch (espeakErr) {
      // Jika kode bahasa tidak dikenali espeak, coba sekali lagi dengan default 'id'
      if (lang !== TTS_DEFAULT_LANG) {
        rawAudio = await synthesizeEspeakWav(cleanText, TTS_DEFAULT_LANG);
        engine = 'espeak';
      } else {
        throw new Error(`Gagal menghasilkan suara TTS: ${espeakErr.message}`);
      }
    }
  }

  const opus = await toOpus(rawAudio);
  return {
    ...opus,
    engine,
    lang,
  };
}

/**
 * Membaca dimensi dan status animasi dari header kontainer RIFF/WEBP.
 */
function parseWebp(buf) {
  if (
    !Buffer.isBuffer(buf) ||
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
 * Menyematkan chunk EXIF metadata WhatsApp ke dalam buffer WebP (VP8 / VP8L / VP8X, statis maupun animasi)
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

  if (nonExifChunks[0]?.tag === 'VP8X' && nonExifChunks[0].payload.length >= 10) {
    const vp8xPayload = Buffer.from(nonExifChunks[0].payload);
    vp8xPayload[0] = vp8xPayload[0] | 0x08; // Aktifkan flag EXIF sambil mempertahankan flag animasi (0x02) & alpha (0x10)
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
 * menggunakan sock.waUploadToServer milik @aldy11/baileys (menerima Buffer langsung).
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
 * Mengunduh konten media WhatsApp menjadi Buffer utuh.
 */
async function downloadMediaBuffer(mediaObj, mediaType) {
  const stream = await downloadContentFromMessage(mediaObj, mediaType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Mendeteksi sumber media audio/VN/video dari objek pesan ter-normalisasi.
 */
function detectAudioSourceInMessage(container) {
  if (!container) return null;
  if (container.audioMessage) {
    return { mediaObj: container.audioMessage, mediaType: 'audio', kind: 'audio' };
  }
  if (container.videoMessage) {
    return { mediaObj: container.videoMessage, mediaType: 'video', kind: 'video' };
  }
  if (container.documentMessage) {
    const mime = String(container.documentMessage.mimetype || '').toLowerCase();
    if (mime.startsWith('audio/')) {
      return { mediaObj: container.documentMessage, mediaType: 'document', kind: 'audio-document' };
    }
    if (mime.startsWith('video/')) {
      return { mediaObj: container.documentMessage, mediaType: 'document', kind: 'video-document' };
    }
  }
  return null;
}

/**
 * Mencari sumber audio/VN/video dari quoted message (prioritas) atau pesan sendiri (caption).
 */
function findAudioSource(quoted, normalized) {
  return detectAudioSourceInMessage(quoted) || detectAudioSourceInMessage(normalized);
}

/**
 * Mencari sumber stiker biasa (stickerMessage) dari quoted message atau pesan sendiri.
 */
function findStickerSource(quoted, normalized) {
  if (quoted?.stickerMessage) {
    return { mediaObj: quoted.stickerMessage, mediaType: 'sticker' };
  }
  if (normalized?.stickerMessage) {
    return { mediaObj: normalized.stickerMessage, mediaType: 'sticker' };
  }
  return null;
}

/**
 * Mencari sumber gambar (imageMessage) dari quoted message atau pesan sendiri.
 */
function findImageSource(quoted, normalized) {
  if (quoted?.imageMessage) {
    return { mediaObj: quoted.imageMessage, mediaType: 'image' };
  }
  if (normalized?.imageMessage) {
    return { mediaObj: normalized.imageMessage, mediaType: 'image' };
  }
  return null;
}

/**
 * Mengunduh buffer audio/video dari quoted audioMessage, videoMessage, atau dokumen audio/video.
 */
async function downloadQuotedAudio(msg) {
  const { normalized, quoted } = getQuotedAndOwnMessage(msg);
  const source = findAudioSource(quoted, normalized);
  if (!source) return null;
  return downloadMediaBuffer(source.mediaObj, source.mediaType);
}

/**
 * Mengunduh buffer WebP stiker biasa dari quoted stickerMessage (mempertahankan animasi bila animated WebP).
 */
async function downloadQuotedSticker(msg) {
  const { normalized, quoted } = getQuotedAndOwnMessage(msg);
  const source = findStickerSource(quoted, normalized);
  if (!source) return null;
  const raw = await downloadMediaBuffer(source.mediaObj, source.mediaType);
  if (!raw || raw.length === 0) return null;
  try {
    parseWebp(raw);
    return raw;
  } catch (_err) {
    // Fallback aman bila kontainer stiker tidak standar
    return toWebp(raw);
  }
}

/**
 * Menyematkan EXIF metadata stiker WhatsApp ke buffer WebP mentah (statis maupun animasi)
 * tanpa mengubah frame animasi.
 */
function prepareStickerBufferFromRaw(rawWebp, cfg = {}, customDesc = '') {
  const packName = (customDesc || cfg.packName || DEFAULT_STICKER_NAME).trim();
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
  };
}

/**
 * Mengambil buffer WebP stiker cover (custom dari setastc / stiker biasa staged jika belum kadaluwarsa,
 * atau default assets/banner.jpg), lalu menyematkan metadata EXIF deskripsi stiker.
 */
async function prepareStickerBuffer(cfg, customDesc) {
  const activeState = purgeExpiredCoverIfNeeded({ reschedule: true });
  const freshCfg = loadAudioStickerConfig();
  const effectiveCfg = {
    ...freshCfg,
    ...(cfg && typeof cfg === 'object'
      ? {
          packName: cfg.packName || freshCfg.packName,
          publisher: cfg.publisher || freshCfg.publisher,
        }
      : {}),
  };
  let rawWebp;
  let usedCustomCover = false;
  let usedCoverId = null;
  let usedCoverPath = null;
  let pendingCoverDesc = null;

  if (activeState.active && activeState.coverPath && fs.existsSync(activeState.coverPath)) {
    rawWebp = await readFile(activeState.coverPath);
    usedCustomCover = true;
    usedCoverId = activeState.coverId || freshCfg.customCoverId || null;
    usedCoverPath = activeState.coverPath;
    pendingCoverDesc = activeState.coverDesc || freshCfg.customCoverDesc || null;
  } else {
    if (!fs.existsSync(DEFAULT_STICKER_IMAGE)) {
      throw new Error(`Gambar stiker default tidak ditemukan: ${DEFAULT_STICKER_IMAGE}`);
    }
    const imgBuf = await readFile(DEFAULT_STICKER_IMAGE);
    rawWebp = await toWebp(imgBuf);
  }

  const resolvedDesc = (customDesc || pendingCoverDesc || effectiveCfg.packName || DEFAULT_STICKER_NAME).trim();
  const { stickerBuf, webpInfo, packName } = prepareStickerBufferFromRaw(rawWebp, effectiveCfg, resolvedDesc);

  return {
    stickerBuf,
    webpInfo,
    packName,
    usedCustomCover,
    usedCoverId,
    usedCoverPath,
  };
}

/**
 * Mengunggah audio + stiker dan mengirim Audio Sticker melalui protobuf field 134.
 */
async function sendComposedAudioSticker(sock, jid, { opusBuf, opusMimetype, stickerBuf, webpInfo, packName }) {
  const [audioUpload, stickerUpload] = await Promise.all([
    encryptAndUploadMedia(sock, opusBuf, 'audio'),
    encryptAndUploadMedia(sock, stickerBuf, 'sticker'),
  ]);

  const payload = buildAudioStickerPayload({
    audioUpload,
    audioMimetype: opusMimetype || 'audio/ogg; codecs=opus',
    stickerUpload,
    webpInfo,
    stickerDesc: packName,
  });

  return relayWithRawFields(sock, jid, payload);
}

/**
 * .setastc [reset|desc <nama>] — Mengatur gambar/stiker cover sementara, audio sementara (untuk ubah stiker biasa),
 * atau nama deskripsi Audio Sticker.
 */
async function handleSetAudioSticker(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'setastc');
  const jid = msg.key.remoteJid;
  const coverStatus = purgeExpiredCoverIfNeeded({ reschedule: true });
  const audioStatus = purgeExpiredAudioIfNeeded({ reschedule: true });
  const cfg = loadAudioStickerConfig();
  const trimmed = (text || '').trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'reset') {
    removeStoredCover({ reason: 'reset' });
    removeStoredAudio({ reason: 'reset' });
    const resetCfg = loadAudioStickerConfig();
    resetCfg.packName = DEFAULT_STICKER_NAME;
    resetCfg.publisher = DEFAULT_STICKER_NAME;
    saveAudioStickerConfig(resetCfg);
    return sock.sendMessage(jid, {
      text: `✅ Pengaturan Audio Sticker direset ke default (cover & audio sementara dibersihkan, deskripsi *${DEFAULT_STICKER_NAME}*).`,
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

  // 1) Simpan stiker biasa atau gambar sebagai cover sementara
  let coverMediaObj = null;
  let coverMediaKind = null;
  if (target?.stickerMessage) {
    coverMediaObj = target.stickerMessage;
    coverMediaKind = 'sticker';
  } else if (target?.imageMessage) {
    coverMediaObj = target.imageMessage;
    coverMediaKind = 'image';
  }

  if (coverMediaObj) {
    try {
      const mediaBuf = await downloadMediaBuffer(coverMediaObj, coverMediaKind);
      let webpBuf;
      if (coverMediaKind === 'sticker') {
        try {
          parseWebp(mediaBuf);
          webpBuf = mediaBuf;
        } catch (_err) {
          webpBuf = await toWebp(mediaBuf);
        }
      } else {
        webpBuf = await toWebp(mediaBuf);
      }

      const saved = saveStoredCover(webpBuf);
      const stickerLabel = coverMediaKind === 'sticker'
        ? (saved.webpInfo.isAnimated ? 'Stiker animasi' : 'Stiker biasa')
        : 'Gambar cover';
      const nextStepLine = audioStatus.active
        ? '📌 Audio sementara juga sudah siap! Langsung ketik *.astc* untuk menggabungkannya, atau reply audio/VN lain dengan *.astc*.'
        : '📌 Sekarang cukup reply *audio / VN / video* lalu ketik *.astc* untuk menjadikannya Stiker Bersuara.';

      return sock.sendMessage(jid, {
        text: [
          `✅ ${stickerLabel} Audio Sticker berhasil disimpan! (Deskripsi: *${cfg.packName}*)`,
          nextStepLine,
          '🗑️ File sementara akan langsung dihapus setelah dijadikan stiker bersuara, atau otomatis terhapus dalam *5 jam* jika belum dipakai.',
        ].join('\n'),
      }, { quoted: msg });
    } catch (err) {
      console.error('[AUDIO-STC] Error setastc cover:', err);
      return sock.sendMessage(jid, { text: `❌ Gagal mengatur gambar/stiker Audio Sticker: ${err.message}` }, { quoted: msg });
    }
  }

  // 2) Simpan audio / VN / video sebagai audio sementara (untuk mengubah stiker biasa -> stiker bersuara)
  const audioSource = detectAudioSourceInMessage(target);
  if (audioSource) {
    try {
      const rawAudio = await downloadMediaBuffer(audioSource.mediaObj, audioSource.mediaType);
      if (!rawAudio || rawAudio.length === 0) {
        throw new Error('File audio/video kosong.');
      }
      const opus = isOggOpus(rawAudio)
        ? { buf: rawAudio, mimetype: 'audio/ogg; codecs=opus' }
        : await toOpus(rawAudio);

      saveStoredAudio(opus.buf);

      const nextStepLine = coverStatus.active
        ? '📌 Kamu bisa langsung reply *stiker biasa* mana pun dengan *.astc [nama]*, ATAU ketik *.astc* langsung untuk memakai stiker/cover tersimpan.'
        : '📌 Sekarang cukup reply *stiker biasa* (statis maupun bergerak) lalu ketik *.astc [nama]* untuk langsung menjadikannya Stiker Bersuara!';

      return sock.sendMessage(jid, {
        text: [
          `✅ Audio sementara berhasil disimpan! (Deskripsi default: *${cfg.packName}*)`,
          nextStepLine,
          '🗑️ Audio sementara akan langsung dihapus setelah dipasang ke stiker bersuara, atau otomatis terhapus dalam *5 jam* jika belum dipakai.',
        ].join('\n'),
      }, { quoted: msg });
    } catch (err) {
      console.error('[AUDIO-STC] Error setastc audio:', err);
      return sock.sendMessage(jid, { text: `❌ Gagal menyimpan audio sementara: ${err.message}` }, { quoted: msg });
    }
  }

  // 3) Tidak ada media -> tampilkan status & panduan lengkap
  const coverInfoLine = coverStatus.active
    ? `🖼️ Stiker/Cover tersimpan (otomatis terhapus dalam *${formatRemainingDuration(coverStatus.remainingMs)}* atau setelah dipakai *.astc*).`
    : '🖼️ Cover saat ini: *default banner* (belum ada stiker/gambar sementara).';
  const audioInfoLine = audioStatus.active
    ? `🔊 Audio sementara tersimpan (otomatis terhapus dalam *${formatRemainingDuration(audioStatus.remainingMs)}* — reply stiker biasa dengan *.astc*!).`
    : '🔊 Audio sementara: *belum ada* (reply audio/VN/video dengan *.setastc* untuk simpan suara).';

  return sock.sendMessage(jid, {
    text: [
      '🎵 *Pengaturan Audio Sticker*',
      `ℹ️ Deskripsi stiker saat ini: *${cfg.packName}*`,
      coverInfoLine,
      audioInfoLine,
      '',
      '📌 *Cara Penggunaan:*',
      '• Reply *stiker biasa / gambar* dengan *.setastc* — simpan sebagai cover sementara',
      '• Reply *audio / VN / video* dengan *.setastc* — simpan suara sementara agar bisa dipasang ke stiker biasa',
      '• Reply *stiker biasa* dengan *.astc tts <teks>* — bikin stiker bersuara instan dari teks',
      '• *.setastc desc <nama>* — ubah nama deskripsi stiker',
      '• *.setastc reset* — hapus cover/audio sementara & kembalikan ke default',
    ].join('\n'),
  }, { quoted: msg });
}

/**
 * .astc / .audiostc / .stcaudio [deskripsi | tts <teks>] —
 * Membuat & mengirim WhatsApp Audio Sticker:
 * 1) Reply stiker biasa + `.astc tts <teks>` -> 1 langkah jadi stiker bersuara (TTS)
 * 2) Reply stiker biasa + `.astc [desc]` (jika ada audio sementara) -> langsung jadi stiker bersuara
 * 3) Reply stiker biasa + `.astc [desc]` (belum ada audio) -> simpan stiker sebagai target sementara (lanjut reply audio `.astc`)
 * 4) Reply audio / VN / video + `.astc [desc]` -> gabung dengan stiker/cover tersimpan atau banner default
 * 5) Tanpa reply media jika cover & audio sementara keduanya aktif -> langsung gabungkan keduanya!
 */
async function handleAudioSticker(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'astc');
  const jid = msg.key.remoteJid;

  try {
    const coverStatus = purgeExpiredCoverIfNeeded({ reschedule: true });
    const audioStatus = purgeExpiredAudioIfNeeded({ reschedule: true });
    const cfg = loadAudioStickerConfig();
    const { normalized, quoted } = getQuotedAndOwnMessage(msg);
    const trimmed = (text || '').trim();
    const ttsSpec = parseTtsArgs(trimmed);

    const stickerSource = findStickerSource(quoted, normalized);
    const audioSource = findAudioSource(quoted, normalized);
    const imageSource = findImageSource(quoted, normalized);

    // =========================================================================
    // MODE A: User me-reply STIKER BIASA (statis atau animasi WebP)
    // =========================================================================
    if (stickerSource) {
      // Mode A1: 1-Langkah Stiker Biasa + TTS (.astc tts <teks> / say / suara)
      if (ttsSpec) {
        if (ttsSpec.error) {
          return sock.sendMessage(jid, { text: ttsSpec.error }, { quoted: msg });
        }

        await sock.sendMessage(jid, {
          text: '⏳ Menjadikan stiker biasa menjadi Stiker Bersuara (TTS)...',
        }, { quoted: msg });

        const rawSticker = await downloadQuotedSticker(msg);
        if (!rawSticker || rawSticker.length === 0) {
          throw new Error('Gagal mengunduh stiker yang di-reply.');
        }

        const [ttsAudio, preparedSticker] = await Promise.all([
          synthesizeTtsToOpus(ttsSpec.text, ttsSpec.lang),
          Promise.resolve(prepareStickerBufferFromRaw(rawSticker, cfg, '')),
        ]);

        await sendComposedAudioSticker(sock, jid, {
          opusBuf: ttsAudio.buf,
          opusMimetype: ttsAudio.mimetype,
          stickerBuf: preparedSticker.stickerBuf,
          webpInfo: preparedSticker.webpInfo,
          packName: preparedSticker.packName,
        });
        return;
      }

      // Mode A2: Stiker Biasa + Audio Sementara Tersimpan -> langsung jadi Stiker Bersuara!
      if (audioStatus.active && audioStatus.audioPath && fs.existsSync(audioStatus.audioPath)) {
        await sock.sendMessage(jid, {
          text: '⏳ Mengubah stiker biasa menjadi Stiker Bersuara...',
        }, { quoted: msg });

        const [rawSticker, storedAudioRaw] = await Promise.all([
          downloadQuotedSticker(msg),
          readFile(audioStatus.audioPath),
        ]);
        if (!rawSticker || rawSticker.length === 0) {
          throw new Error('Gagal mengunduh stiker yang di-reply.');
        }

        const opus = isOggOpus(storedAudioRaw)
          ? { buf: storedAudioRaw, mimetype: 'audio/ogg; codecs=opus' }
          : await toOpus(storedAudioRaw);

        const { stickerBuf, webpInfo, packName } = prepareStickerBufferFromRaw(rawSticker, cfg, trimmed);

        await sendComposedAudioSticker(sock, jid, {
          opusBuf: opus.buf,
          opusMimetype: opus.mimetype,
          stickerBuf,
          webpInfo,
          packName,
        });

        removeStoredAudio({
          expectedAudioId: audioStatus.audioId,
          expectedAudioPath: audioStatus.audioPath,
          reason: 'used',
        });
        return;
      }

      // Mode A3: Belum ada audio tersimpan -> otomatis siapkan stiker biasa sebagai target sementara
      const rawSticker = await downloadQuotedSticker(msg);
      if (!rawSticker || rawSticker.length === 0) {
        throw new Error('Gagal mengunduh stiker yang di-reply.');
      }
      const saved = saveStoredCover(rawSticker, { desc: trimmed || null });
      const kindLabel = saved.webpInfo.isAnimated ? 'animasi/bergerak' : 'statis';
      const descNote = saved.customCoverDesc
        ? `🏷️ Deskripsi sementara: *${saved.customCoverDesc}*\n`
        : '';

      return sock.sendMessage(jid, {
        text: [
          `✅ Stiker biasa (${kindLabel}) berhasil disiapkan untuk dijadikan *Stiker Bersuara*!`,
          `${descNote}📌 *Langkah berikutnya (pilih salah satu):*`,
          '1️⃣ Reply *audio / VN / video* lalu ketik *.astc* untuk langsung menggabungkannya dengan stiker ini.',
          '2️⃣ Atau reply stiker biasa langsung dengan *.astc tts <teks>* untuk bikin stiker bersuara instan dari teks.',
          '🗑️ Stiker sementara ini langsung terhapus setelah dipakai, atau otomatis terhapus dalam *5 jam*.',
        ].join('\n'),
      }, { quoted: msg });
    }

    // =========================================================================
    // MODE B: User me-reply / mengirim AUDIO, VN, DOKUMEN AUDIO, atau VIDEO
    // =========================================================================
    if (audioSource) {
      await sock.sendMessage(jid, { text: '⏳ Membuat Audio Sticker...' }, { quoted: msg });

      const rawAudio = await downloadMediaBuffer(audioSource.mediaObj, audioSource.mediaType);
      if (!rawAudio || rawAudio.length === 0) {
        throw new Error('Media audio/video kosong atau gagal diunduh.');
      }

      const opus = isOggOpus(rawAudio)
        ? { buf: rawAudio, mimetype: 'audio/ogg; codecs=opus' }
        : await toOpus(rawAudio);

      const {
        stickerBuf,
        webpInfo,
        packName,
        usedCustomCover,
        usedCoverId,
        usedCoverPath,
      } = await prepareStickerBuffer(cfg, trimmed);

      await sendComposedAudioSticker(sock, jid, {
        opusBuf: opus.buf,
        opusMimetype: opus.mimetype,
        stickerBuf,
        webpInfo,
        packName,
      });

      if (usedCustomCover) {
        removeStoredCover({
          expectedCoverId: usedCoverId,
          expectedCoverPath: usedCoverPath,
          reason: 'used',
        });
      }
      return;
    }

    // =========================================================================
    // MODE C: `.astc tts <teks>` tanpa reply stiker (bisa reply gambar / pakai cover tersimpan / default)
    // =========================================================================
    if (ttsSpec) {
      if (ttsSpec.error) {
        return sock.sendMessage(jid, { text: ttsSpec.error }, { quoted: msg });
      }

      await sock.sendMessage(jid, { text: '⏳ Membuat Audio Sticker (TTS)...' }, { quoted: msg });

      let stickerInfo;
      let usedCustomCover = false;
      let usedCoverId = null;
      let usedCoverPath = null;

      if (imageSource) {
        const rawImg = await downloadMediaBuffer(imageSource.mediaObj, imageSource.mediaType);
        const webpBuf = await toWebp(rawImg);
        stickerInfo = prepareStickerBufferFromRaw(webpBuf, cfg, '');
      } else {
        const prepared = await prepareStickerBuffer(cfg, '');
        stickerInfo = prepared;
        usedCustomCover = prepared.usedCustomCover;
        usedCoverId = prepared.usedCoverId;
        usedCoverPath = prepared.usedCoverPath;
      }

      const ttsAudio = await synthesizeTtsToOpus(ttsSpec.text, ttsSpec.lang);

      await sendComposedAudioSticker(sock, jid, {
        opusBuf: ttsAudio.buf,
        opusMimetype: ttsAudio.mimetype,
        stickerBuf: stickerInfo.stickerBuf,
        webpInfo: stickerInfo.webpInfo,
        packName: stickerInfo.packName,
      });

      if (usedCustomCover) {
        removeStoredCover({
          expectedCoverId: usedCoverId,
          expectedCoverPath: usedCoverPath,
          reason: 'used',
        });
      }
      return;
    }

    // =========================================================================
    // MODE D: Reply gambar + audio sementara tersimpan -> ubah gambar jadi stiker bersuara
    // =========================================================================
    if (imageSource && audioStatus.active && audioStatus.audioPath && fs.existsSync(audioStatus.audioPath)) {
      await sock.sendMessage(jid, { text: '⏳ Membuat Audio Sticker dari gambar & audio tersimpan...' }, { quoted: msg });

      const [rawImg, storedAudioRaw] = await Promise.all([
        downloadMediaBuffer(imageSource.mediaObj, imageSource.mediaType),
        readFile(audioStatus.audioPath),
      ]);
      const webpBuf = await toWebp(rawImg);
      const opus = isOggOpus(storedAudioRaw)
        ? { buf: storedAudioRaw, mimetype: 'audio/ogg; codecs=opus' }
        : await toOpus(storedAudioRaw);
      const { stickerBuf, webpInfo, packName } = prepareStickerBufferFromRaw(webpBuf, cfg, trimmed);

      await sendComposedAudioSticker(sock, jid, {
        opusBuf: opus.buf,
        opusMimetype: opus.mimetype,
        stickerBuf,
        webpInfo,
        packName,
      });

      removeStoredAudio({
        expectedAudioId: audioStatus.audioId,
        expectedAudioPath: audioStatus.audioPath,
        reason: 'used',
      });
      return;
    }

    // =========================================================================
    // MODE E: Keduanya (stiker/cover & audio sementara) sudah tersimpan -> gabungkan langsung!
    // =========================================================================
    if (
      coverStatus.active &&
      coverStatus.coverPath &&
      fs.existsSync(coverStatus.coverPath) &&
      audioStatus.active &&
      audioStatus.audioPath &&
      fs.existsSync(audioStatus.audioPath)
    ) {
      await sock.sendMessage(jid, {
        text: '⏳ Menggabungkan stiker & audio tersimpan menjadi Stiker Bersuara...',
      }, { quoted: msg });

      const [storedAudioRaw, preparedCover] = await Promise.all([
        readFile(audioStatus.audioPath),
        prepareStickerBuffer(cfg, trimmed),
      ]);

      const opus = isOggOpus(storedAudioRaw)
        ? { buf: storedAudioRaw, mimetype: 'audio/ogg; codecs=opus' }
        : await toOpus(storedAudioRaw);

      await sendComposedAudioSticker(sock, jid, {
        opusBuf: opus.buf,
        opusMimetype: opus.mimetype,
        stickerBuf: preparedCover.stickerBuf,
        webpInfo: preparedCover.webpInfo,
        packName: preparedCover.packName,
      });

      if (preparedCover.usedCustomCover) {
        removeStoredCover({
          expectedCoverId: preparedCover.usedCoverId,
          expectedCoverPath: preparedCover.usedCoverPath,
          reason: 'used',
        });
      }
      removeStoredAudio({
        expectedAudioId: audioStatus.audioId,
        expectedAudioPath: audioStatus.audioPath,
        reason: 'used',
      });
      return;
    }

    // =========================================================================
    // MODE F: Tidak ada media di-reply -> tampilkan panduan lengkap + status sementara
    // =========================================================================
    const statusLines = [];
    if (coverStatus.active) {
      statusLines.push(`🖼️ Stiker/Cover siap dipakai (sisa *${formatRemainingDuration(coverStatus.remainingMs)}*) → reply audio/VN/video dengan *.astc*!`);
    }
    if (audioStatus.active) {
      statusLines.push(`🔊 Audio siap dipakai (sisa *${formatRemainingDuration(audioStatus.remainingMs)}*) → reply stiker biasa dengan *.astc*!`);
    }

    return sock.sendMessage(jid, {
      text: [
        '🎵 *Cara Membuat Stiker Bersuara (Audio Sticker)*',
        ...(statusLines.length ? ['', ...statusLines] : []),
        '',
        '✨ *Ubah Stiker Biasa → Stiker Bersuara:*',
        '1️⃣ *Instan (TTS 1 langkah):* Reply stiker biasa lalu ketik *.astc tts <teks>* (opsional bahasa: *.astc tts:en Hello*)',
        '2️⃣ *Stiker dulu → Audio:* Reply stiker biasa dengan *.astc*, lalu reply audio/VN/video dengan *.astc*',
        '3️⃣ *Audio dulu → Stiker:* Reply audio/VN/video dengan *.setastc*, lalu reply stiker biasa dengan *.astc [nama]*',
        '',
        '🔊 *Dari Audio/VN/Video Langsung:*',
        '• Reply audio / Voice Note / video dengan *.astc [nama]*',
        '• Atur cover/audio/deskripsi: *.setastc*',
      ].join('\n'),
    }, { quoted: msg });
  } catch (err) {
    console.error('[AUDIO-STC] Error:', err);
    await sock.sendMessage(jid, {
      text: `❌ Gagal membuat Audio Sticker: ${err.message}`,
    }, { quoted: msg });
  }
}

// Jalankan pembersihan/penjadwalan cover & audio tersimpan segera saat modul dimuat
initAudioStickerCleanup();

const plugin = {
  name: 'audio-sticker',
  category: 'Media & Sticker',
  description: 'Ubah stiker biasa / audio / VN / video / TTS menjadi WhatsApp Audio Sticker (field 134)',
  commands: ['astc', 'audiostc', 'audiosticker', 'stcaudio', 'setastc', 'setastcaudio'],
  async execute({ sock, msg, cmd, text }) {
    if (cmd === 'setastc' || cmd === 'setastcaudio') {
      return handleSetAudioSticker(sock, msg, text);
    }
    return handleAudioSticker(sock, msg, text);
  },
  onShutdown() {
    stopCoverCleanupTimer();
    stopAudioCleanupTimer();
  },
};

module.exports = {
  plugin,
  RAW_FIELDS_SYMBOL,
  DEFAULT_STICKER_NAME,
  COVER_TTL_MS,
  AUDIO_TTL_MS,
  TTS_MAX_TEXT_LENGTH,
  ASTC_CONFIG_PATH,
  ASTC_COVER_PATH,
  ASTC_AUDIO_PATH,
  varint,
  ld,
  isOggOpus,
  toOpus,
  toWebp,
  parseTtsArgs,
  splitTtsChunks,
  synthesizeTtsToOpus,
  parseWebp,
  buildWhatsAppExifPayload,
  injectWebpExif,
  encryptAndUploadMedia,
  buildAudioStickerPayload,
  relayWithRawFields,
  loadAudioStickerConfig,
  saveAudioStickerConfig,
  isManagedStoragePath,
  isManagedCoverPath,
  isManagedAudioPath,
  saveStoredCover,
  saveStoredAudio,
  removeStoredCover,
  removeStoredAudio,
  purgeExpiredCoverIfNeeded,
  purgeExpiredAudioIfNeeded,
  scheduleCoverCleanup,
  scheduleAudioCleanup,
  stopCoverCleanupTimer,
  stopAudioCleanupTimer,
  initAudioStickerCleanup,
  downloadQuotedAudio,
  downloadQuotedSticker,
  prepareStickerBufferFromRaw,
  prepareStickerBuffer,
  handleSetAudioSticker,
  handleAudioSticker,
};
