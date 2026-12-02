// plugin/rvo.js
// Anti View Once (Manual & Auto-Capture Cache) berbasis @aldy11/baileys.
// - Menangkap otomatis setiap pesan Sekali Lihat (foto/video/VN/video-note) yang masuk saat bot
//   terhubung dalam mode Android Companion (`Browsers.android`), lalu menyimpannya ke database/rvo-cache.json.
// - Mendukung:
//     .rvo            -> Reply pesan sekali lihat, buka & kirim langsung di chat saat ini
//     .rvo self / me  -> Kirim hasil ke Chat Diri Sendiri
//     .rvo list       -> Lihat daftar pesan sekali lihat yang tertangkap otomatis di cache
//     .rvo <nomor>    -> Buka pesan sekali lihat ke-N dari cache (bisa dipanggil dari chat mana saja!)
//     .rvo clear      -> Kosongkan cache RVO

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { baileys, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  jidNormalizedUser,
  extractViewOnce,
  downloadViewOnce,
  BufferJSON,
} = baileys;

const ROOT_DIR = path.resolve(__dirname, '..');
const DB_DIR = path.join(ROOT_DIR, 'database');
const RVO_CACHE_PATH = path.join(DB_DIR, 'rvo-cache.json');
const MAX_RVO_CACHE = 50;

function ensureDbDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

function loadRvoCache() {
  try {
    ensureDbDir();
    if (!fs.existsSync(RVO_CACHE_PATH)) return [];
    const raw = fs.readFileSync(RVO_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw, BufferJSON.reviver);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_err) {
    return [];
  }
}

function saveRvoCache(entries) {
  try {
    ensureDbDir();
    const trimmed = Array.isArray(entries) ? entries.slice(0, MAX_RVO_CACHE) : [];
    fs.writeFileSync(RVO_CACHE_PATH, JSON.stringify(trimmed, BufferJSON.replacer, 2), 'utf8');
  } catch (err) {
    console.error('[RVO] Gagal menyimpan cache RVO:', err.message || err);
  }
}

/**
 * Menyimpan pesan View-Once terverifikasi (memiliki mediaKey + url/directPath) ke cache persisten.
 */
function recordCapturedViewOnce(msg, extracted) {
  if (!msg?.key?.id || !extracted || extracted.hasDownloadableMedia === false) {
    return null;
  }
  const cache = loadRvoCache();
  const id = msg.key.id;
  const chatJid = msg.key.remoteJid || '';
  const isGroup = chatJid.endsWith('@g.us');
  const senderJid = isGroup ? (msg.key.participant || chatJid) : chatJid;

  const entry = {
    id,
    chatJid,
    isGroup,
    sender: msg.key.fromMe ? 'Saya' : (msg.pushName || senderJid.split('@')[0] || 'unknown'),
    senderNumber: senderJid.split('@')[0] || 'unknown',
    key: msg.key,
    mediaType: extracted.mediaType,
    isPtv: Boolean(extracted.isPtv),
    caption: extracted.caption || '',
    mimetype: extracted.mimetype || extracted.mediaMessage?.mimetype || '',
    mediaMessage: extracted.mediaMessage,
    rawMessage: msg.message,
    savedAt: Date.now(),
    waktu: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
  };

  const filtered = cache.filter((item) => item.id !== id);
  filtered.unshift(entry);
  saveRvoCache(filtered);
  return entry;
}

function findCachedViewOnceById(stanzaId) {
  if (!stanzaId) return null;
  const cache = loadRvoCache();
  return cache.find((item) => item.id === stanzaId) || null;
}

/**
 * Membuka lapisan bungkus (ephemeralMessage / deviceSentMessage / viewOnceMessage*)
 * untuk mengambil contextInfo pesan yang di-reply.
 */
function getReplyContextInfo(msg) {
  let cur = msg?.message || msg;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const wrapped =
      cur.ephemeralMessage?.message ||
      cur.deviceSentMessage?.message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message;
    if (!wrapped) break;
    cur = wrapped;
  }

  if (!cur || typeof cur !== 'object') return null;
  if (cur.extendedTextMessage?.contextInfo) {
    return cur.extendedTextMessage.contextInfo;
  }
  for (const key of Object.keys(cur)) {
    if (key === 'messageContextInfo') continue;
    const val = cur[key];
    if (val && typeof val === 'object' && val.contextInfo) {
      return val.contextInfo;
    }
  }
  return null;
}

/**
 * Mengunduh buffer View-Once dengan fallback updateMediaMessage bila CDN mengembalikan 403/404/410.
 */
async function downloadWithRefreshFallback(sock, downloadFn, { mediaMessage, mediaType, rawMsgKey, rawMessage }) {
  try {
    return await downloadFn({ mediaMessage, mediaType });
  } catch (firstErr) {
    const errStr = String(firstErr?.message || firstErr || '');
    const isExpiredCdn = /403|404|410|expired|not found|forbidden/i.test(errStr);
    if (isExpiredCdn && typeof sock.updateMediaMessage === 'function' && rawMsgKey && rawMessage) {
      try {
        const refreshed = await sock.updateMediaMessage({ key: rawMsgKey, message: rawMessage });
        const refreshedExtracted = (typeof sock.extractViewOnce === 'function'
          ? sock.extractViewOnce(refreshed)
          : extractViewOnce(refreshed));
        if (refreshedExtracted && refreshedExtracted.hasDownloadableMedia) {
          return await downloadFn({
            mediaMessage: refreshedExtracted.mediaMessage,
            mediaType: refreshedExtracted.mediaType,
          });
        }
      } catch (_refreshErr) {
        // Kembalikan error awal agar jelas
      }
    }
    throw firstErr;
  }
}

/**
 * Mengirim media hasil dekripsi RVO ke chat target.
 */
async function deliverUnlockedMedia(sock, targetJid, originJid, msg, { mediaType, mediaMessage, caption, buffer, isPtv, sendToSelf, senderLabel }) {
  const now = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const isGroup = originJid?.endsWith('@g.us');
  const sourceDesc = senderLabel || `${isGroup ? 'Grup' : 'Private'} (${originJid?.split('@')[0] || '-'})`;
  const captionInfo = [
    '🔓 *View Once Terbuka (@aldy11/baileys)*',
    `📱 Sumber: ${sourceDesc}`,
    `📝 Caption: ${caption || '(tidak ada)'}`,
    `🕐 Waktu: ${now}`,
  ].join('\n');

  const sendOpts = sendToSelf ? {} : { quoted: msg };

  if (mediaType === 'image') {
    await sock.sendMessage(targetJid, { image: buffer, caption: captionInfo }, sendOpts);
  } else if (mediaType === 'video') {
    await sock.sendMessage(targetJid, {
      video: buffer,
      caption: captionInfo,
      mimetype: mediaMessage.mimetype || 'video/mp4',
      ptv: false, // Kirim sebagai video normal agar mudah diputar & disimpan
    }, sendOpts);
  } else if (mediaType === 'audio') {
    await sock.sendMessage(targetJid, {
      audio: buffer,
      mimetype: mediaMessage.mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(mediaMessage.ptt),
    }, sendOpts);
    await sock.sendMessage(targetJid, { text: captionInfo }, sendOpts);
  } else {
    throw new Error(`Tipe media sekali lihat tidak didukung: ${mediaType}`);
  }

  if (sendToSelf && targetJid !== originJid) {
    await sock.sendMessage(originJid, {
      text: '✅ Media sekali lihat berhasil disimpan ke *Chat Diri Sendiri*.',
    }, { quoted: msg });
  }
}

/**
 * Hook latar belakang (onMessage): otomatis menangkap setiap View-Once masuk
 * (baik di event 'notify' maupun 'append') dan menyimpannya ke database/rvo-cache.json.
 */
async function captureIncomingViewOnceHook(sock, msg) {
  assertAldyBaileysSocket(sock, 'rvo-capture-hook');
  if (!config.rvoEnabled || !msg?.message || !msg?.key?.id) return;

  const extractFn = typeof sock.extractViewOnce === 'function'
    ? (m) => sock.extractViewOnce(m)
    : extractViewOnce;

  const extracted = extractFn(msg);
  if (!extracted || !extracted.isViewOnce || extracted.source !== 'direct') {
    return;
  }

  if (extracted.hasDownloadableMedia) {
    const saved = recordCapturedViewOnce(msg, extracted);
    if (saved) {
      console.log(`🔓 [RVO-CAPTURE] View-Once (${saved.mediaType}) tertangkap & disimpan ke cache dari ${saved.sender} (ID: ${saved.id})`);
    }
  } else {
    console.log(`⚠️ [RVO-CAPTURE] View-Once terdeteksi tanpa mediaKey dari ${msg.key.remoteJid?.split('@')[0]} (ID: ${msg.key.id})`);
  }
}

/**
 * Handle command .rvo / .readviewonce / .vv
 */
async function handleRVO(sock, msg, options = {}) {
  assertAldyBaileysSocket(sock, 'rvo');
  const jid = msg.key.remoteJid;
  const {
    msgCache,
    unavailableViewOnceIds,
    sessionDeviceMode = (typeof sock.getCompanionPlatformMode === 'function'
      ? sock.getCompanionPlatformMode()
      : (sock.companionPlatformMode || 'web')),
    text = '',
  } = options;

  try {
    const extractFn = typeof sock.extractViewOnce === 'function'
      ? (m) => sock.extractViewOnce(m)
      : extractViewOnce;
    const downloadFn = typeof sock.downloadViewOnce === 'function'
      ? (m, opts) => sock.downloadViewOnce(m, opts)
      : downloadViewOnce;

    const trimmed = String(text || '').trim();
    const parts = trimmed ? trimmed.split(/\s+/) : [];
    const firstArg = (parts[0] || '').toLowerCase();

    // -------------------------------------------------------------------------
    // Subcommand 1: .rvo clear — kosongkan cache RVO
    // -------------------------------------------------------------------------
    if (firstArg === 'clear' || firstArg === 'hapus') {
      saveRvoCache([]);
      await sock.sendMessage(jid, { text: '🗑️ Cache pesan Sekali Lihat (RVO) telah dikosongkan.' }, { quoted: msg });
      return;
    }

    // -------------------------------------------------------------------------
    // Subcommand 2: .rvo list — lihat daftar View-Once yang tertangkap otomatis
    // -------------------------------------------------------------------------
    if (firstArg === 'list' || firstArg === 'daftar') {
      const cache = loadRvoCache();
      if (!cache.length) {
        const modeHint = sessionDeviceMode === 'web'
          ? '\n\n⚠️ Sesi saat ini masih berstatus *Web/Chrome* sehingga WhatsApp menahan payload View-Once.\n📌 Untuk mengaktifkan tangkap otomatis RVO: hapus folder `session/` lalu jalankan `npm run login:rvo` (scan QR Android Companion).'
          : '\n\n✅ Sesi sudah dalam mode *Android Companion*. Begitu ada pesan sekali lihat masuk, bot otomatis menyimpannya di sini.';
        await sock.sendMessage(jid, {
          text: `📭 Belum ada pesan Sekali Lihat yang tersimpan di cache RVO.${modeHint}`,
        }, { quoted: msg });
        return;
      }

      const shown = cache.slice(0, 10);
      const icons = { image: '🖼️', video: '🎥', audio: '🎵' };
      const lines = [
        `🔓 *Daftar View-Once Tertangkap (${cache.length} tersimpan)*`,
        '',
        ...shown.map((item, idx) => {
          const icon = icons[item.mediaType] || '📦';
          const cap = item.caption ? ` — "${item.caption.slice(0, 35)}"` : '';
          return `${idx + 1}. ${icon} *${item.mediaType.toUpperCase()}* dari *${item.sender}* (${item.waktu})${cap}`;
        }),
        '',
        '📌 Ketik *.rvo <nomor>* (misal *.rvo 1*) untuk langsung membukanya di chat ini!',
      ];
      await sock.sendMessage(jid, { text: lines.join('\n') }, { quoted: msg });
      return;
    }

    // -------------------------------------------------------------------------
    // Subcommand 3: .rvo <nomor> — buka View-Once dari cache persisten tanpa reply!
    // -------------------------------------------------------------------------
    if (/^\d+$/.test(firstArg)) {
      const idx = parseInt(firstArg, 10) - 1;
      const cache = loadRvoCache();
      if (idx < 0 || idx >= cache.length) {
        await sock.sendMessage(jid, {
          text: `❌ Nomor *${firstArg}* tidak ditemukan di cache RVO (tersedia 1–${cache.length}). Ketik *.rvo list* untuk melihat daftar.`,
        }, { quoted: msg });
        return;
      }
      const entry = cache[idx];
      const sendToSelf = parts.slice(1).some((p) => ['self', 'me', 'pribadi'].includes(p.toLowerCase()));
      const selfJid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : jidNormalizedUser(sock.user.id);
      const targetJid = sendToSelf ? selfJid : jid;

      await sock.sendMessage(jid, { text: `⏳ Membuka View-Once #${firstArg} dari cache...` }, { quoted: msg });
      const buffer = await downloadWithRefreshFallback(sock, downloadFn, {
        mediaMessage: entry.mediaMessage,
        mediaType: entry.mediaType,
        rawMsgKey: entry.key,
        rawMessage: entry.rawMessage,
      });

      await deliverUnlockedMedia(sock, targetJid, jid, msg, {
        mediaType: entry.mediaType,
        mediaMessage: entry.mediaMessage,
        caption: entry.caption,
        buffer,
        isPtv: entry.isPtv,
        sendToSelf,
        senderLabel: `${entry.sender} (${entry.senderNumber})`,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // Mode Utama: Reply pesan sekali lihat dengan .rvo [self]
    // -------------------------------------------------------------------------
    const replyCtx = getReplyContextInfo(msg);
    const quotedStanzaId = replyCtx?.stanzaId || null;

    // 1. Ekstrak langsung dari msg / quotedMessage
    let content = extractFn(msg);
    let rawMsgKey = null;
    let rawMessage = null;

    // 2. Fallback ke msgCache in-memory lewat stanzaId
    if ((!content || content.hasDownloadableMedia === false) && quotedStanzaId && msgCache?.has(quotedStanzaId)) {
      const cachedOriginal = msgCache.get(quotedStanzaId);
      const cachedContent = extractFn(cachedOriginal);
      if (cachedContent && cachedContent.hasDownloadableMedia !== false) {
        content = { ...cachedContent, stanzaId: quotedStanzaId, source: 'cache' };
        rawMessage = cachedOriginal;
      } else if (!content && cachedContent) {
        content = { ...cachedContent, stanzaId: quotedStanzaId, source: 'cache-stub' };
      }
    }

    // 3. Fallback ke persistent database/rvo-cache.json lewat stanzaId (tahan restart!)
    if ((!content || content.hasDownloadableMedia === false) && quotedStanzaId) {
      const persisted = findCachedViewOnceById(quotedStanzaId);
      if (persisted && persisted.mediaMessage) {
        content = {
          mediaType: persisted.mediaType,
          mediaMessage: persisted.mediaMessage,
          caption: persisted.caption || '',
          mimetype: persisted.mimetype || '',
          isViewOnce: true,
          isPtv: persisted.isPtv,
          hasDownloadableMedia: true,
          stanzaId: quotedStanzaId,
          source: 'persistent-cache',
        };
        rawMsgKey = persisted.key;
        rawMessage = persisted.rawMessage;
      }
    }

    const webModeUpgradeHint = sessionDeviceMode === 'web'
      ? [
          '',
          '💡 *Penyebab & Solusi Permanen:*',
          'Sesi bot saat ini tertaut sebagai *Web/Chrome* — sejak update WhatsApp terbaru, server WhatsApp sengaja menahan `mediaKey` View-Once dari perangkat Web.',
          '✅ Untuk membuka RVO 100%, hapus folder `session/` lalu tautkan ulang dalam mode *Android Companion* (bisa lewat Pairing Code maupun QR):',
          '`rm -rf session && npm run pairing` _(atau `npm run login:rvo` untuk QR)_',
        ].join('\n')
      : '\n_(Kemungkinan pesan dikirim sebelum bot terhubung dalam mode Android Companion, atau sudah kadaluwarsa.)_';

    if (!content) {
      if (quotedStanzaId && unavailableViewOnceIds?.has(quotedStanzaId)) {
        await sock.sendMessage(jid, {
          text: `⚠️ Pesan sekali lihat ini dikirim WhatsApp sebagai *unavailable (view_once)* tanpa kunci media (\`mediaKey\`).${webModeUpgradeHint}`,
        }, { quoted: msg });
        return;
      }

      await sock.sendMessage(jid, {
        text: [
          '❌ Reply pesan *sekali lihat* (foto/video/VN) dengan *.rvo* untuk membukanya.',
          '• *.rvo* — buka & kirim langsung di chat ini',
          '• *.rvo self* — kirim ke Chat Diri Sendiri',
          '• *.rvo list* — lihat daftar View-Once yang otomatis tertangkap',
          '• *.rvo <nomor>* — buka View-Once dari daftar cache',
        ].join('\n'),
      }, { quoted: msg });
      return;
    }

    if (content.hasDownloadableMedia === false) {
      await sock.sendMessage(jid, {
        text: `⚠️ Pesan sekali lihat terdeteksi, tetapi WhatsApp tidak menyertakan \`mediaKey\` / URL media.${webModeUpgradeHint}`,
      }, { quoted: msg });
      return;
    }

    const { mediaType, mediaMessage, caption, isPtv } = content;

    await sock.sendMessage(jid, { text: '⏳ Sedang mengambil media sekali lihat...' }, { quoted: msg });

    let buffer;
    try {
      buffer = await downloadWithRefreshFallback(sock, downloadFn, {
        mediaMessage,
        mediaType,
        rawMsgKey,
        rawMessage,
      });
    } catch (dlErr) {
      await sock.sendMessage(jid, {
        text: `❌ Gagal download media: ${dlErr.message}`,
      }, { quoted: msg });
      return;
    }

    if (!buffer || buffer.length === 0) {
      await sock.sendMessage(jid, {
        text: '❌ Media berhasil di-download tapi hasilnya kosong.',
      }, { quoted: msg });
      return;
    }

    const sendToSelf = parts.some((p) => ['self', 'me', 'pribadi'].includes(p.toLowerCase()));
    const selfJid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : jidNormalizedUser(sock.user.id);
    const targetJid = sendToSelf ? selfJid : jid;

    await deliverUnlockedMedia(sock, targetJid, jid, msg, {
      mediaType,
      mediaMessage,
      caption,
      buffer,
      isPtv,
      sendToSelf,
    });

    console.log(`[RVO] Berhasil membuka view-once (${mediaType}, sumber: ${content.source || 'direct'}, tujuan: ${sendToSelf ? 'self' : 'chat'})`);
  } catch (err) {
    console.error('Error saat memproses RVO:', err);
    await sock.sendMessage(jid, {
      text: `❌ Terjadi error: ${err.message}`,
    }, { quoted: msg });
  }
}

const plugin = {
  name: 'rvo',
  category: 'WhatsApp Bypass',
  description: 'Buka & auto-capture media sekali lihat (.rvo, .rvo list, .rvo <no>, .rvo self)',
  commands: ['rvo', 'readviewonce', 'vv'],
  async execute({ sock, msg, text, context }) {
    return handleRVO(sock, msg, {
      msgCache: context?.msgCache,
      unavailableViewOnceIds: context?.unavailableViewOnceIds,
      sessionDeviceMode: context?.sessionDeviceMode || 'web',
      text,
    });
  },
  onMessage({ sock, msg }) {
    return captureIncomingViewOnceHook(sock, msg);
  },
};

module.exports = {
  plugin,
  RVO_CACHE_PATH,
  loadRvoCache,
  saveRvoCache,
  recordCapturedViewOnce,
  findCachedViewOnceById,
  getReplyContextInfo,
  captureIncomingViewOnceHook,
  handleRVO,
};
