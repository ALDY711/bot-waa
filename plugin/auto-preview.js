// plugin/auto-preview.js
// Auto Link Preview untuk pesan teks milik Baginda sendiri (default: https://aldyy.web.id).
// Mode default ("plain"): Auto-Edit (MESSAGE_EDIT) dengan teks tetap polos tanpa tulisan URL,
// menyisipkan Native Link Preview HD (matchedText + title + description + jpegThumbnail/CDN)
// sekaligus contextInfo.externalAdReply agar peluang render maksimal di WhatsApp.
// Perintah:
//   .autopreview [on|off|status]
//   .autopreview mode <plain|link|replace>
//   .autopreview url <https://...>
//   .autopreview thumb <large|small>
//   .autopreview refresh
//   .preview <teks> / .web <teks>

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const sharp = require('sharp');
const { baileys, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  normalizeMessageContent,
  getContentType,
  prepareWAMessageMedia,
  proto,
} = baileys;

const ROOT_DIR = path.resolve(__dirname, '..');
const DB_DIR = path.join(ROOT_DIR, 'database');
const CONFIG_PATH = path.join(DB_DIR, 'autopreview-config.json');

const DEFAULT_PREVIEW_URL = 'https://aldyy.web.id';
const FALLBACK_META = {
  url: DEFAULT_PREVIEW_URL,
  title: 'ALDY - Official Interactive Portfolio',
  description: 'Selamat datang di portofolio interaktif resmi milik ALDY. Jelajahi karya, proyek pilihan, perjalanan coding, dan informasi lengkapnya langsung di sini.',
  imageUrl: 'https://aldyy.web.id/assets/og-preview.jpg',
};

const META_CACHE_TTL_MS = 30 * 60 * 1000; // 30 menit
const UPLOAD_CACHE_TTL_MS = 25 * 60 * 1000; // 25 menit
const EDIT_DELAY_MS = 180;

const botOutboundIds = new Set();
const processedEditIds = new Set();
let autoPreviewQueue = Promise.resolve();
let metadataCache = null; // { url, fetchedAt, title, description, imageUrl, jpegThumbnail, largeThumbnail }
let uploadedThumbCache = null; // { url, uploadedAt, imageMessage }

/**
 * Mencatat ID pesan yang dibuat/dikirim bot agar auto-preview tidak mengedit balasan bot sendiri.
 */
function markBotOutboundId(msgId) {
  if (!msgId || typeof msgId !== 'string') return;
  botOutboundIds.add(msgId);
  if (botOutboundIds.size > 2000) {
    const oldest = botOutboundIds.values().next().value;
    botOutboundIds.delete(oldest);
  }
}

function markEditedSourceId(msgId) {
  if (!msgId || typeof msgId !== 'string') return;
  processedEditIds.add(msgId);
  if (processedEditIds.size > 2000) {
    const oldest = processedEditIds.values().next().value;
    processedEditIds.delete(oldest);
  }
}

function ensureDbDir() {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
}

function loadAutoPreviewConfig() {
  const defaults = {
    enabled: true,
    url: DEFAULT_PREVIEW_URL,
    mode: 'plain', // 'plain' | 'link' | 'replace'
    largeThumbnail: true,
    customTitle: '',
    customDescription: '',
  };
  try {
    ensureDbDir();
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2), 'utf8');
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const merged = { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    if (!['plain', 'link', 'replace'].includes(merged.mode)) {
      merged.mode = 'plain';
    }
    if (!merged.url || typeof merged.url !== 'string') {
      merged.url = DEFAULT_PREVIEW_URL;
    }
    return merged;
  } catch (_err) {
    return defaults;
  }
}

function saveAutoPreviewConfig(cfg) {
  ensureDbDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function decodeHtmlEntities(input) {
  if (!input) return '';
  return String(input)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaTag(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["'][^>]*>`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["'][^>]*>`, 'i');
  const match = html.match(re1) || html.match(re2);
  return match ? decodeHtmlEntities(match[1]) : '';
}

function normalizeUrlInput(rawUrl) {
  let clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = `https://${clean}`;
  }
  try {
    const parsed = new URL(clean);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.href.replace(/\/+$/, '');
  } catch (_err) {
    return '';
  }
}

function resolveAbsoluteUrl(baseUrl, candidate) {
  if (!candidate) return '';
  try {
    return new URL(candidate, baseUrl).href;
  } catch (_err) {
    return candidate;
  }
}

/**
 * Mengambil & men-cache OpenGraph metadata + thumbnail JPEG terkompresi dari URL target.
 */
async function getPreviewMetadata(targetUrl, cfg = {}, { forceRefresh = false } = {}) {
  const normalizedUrl = normalizeUrlInput(targetUrl) || DEFAULT_PREVIEW_URL;
  const now = Date.now();

  if (
    !forceRefresh &&
    metadataCache &&
    metadataCache.url === normalizedUrl &&
    now - metadataCache.fetchedAt < META_CACHE_TTL_MS
  ) {
    return {
      ...metadataCache,
      title: cfg.customTitle || metadataCache.title,
      description: cfg.customDescription || metadataCache.description,
    };
  }

  let title = normalizedUrl === DEFAULT_PREVIEW_URL ? FALLBACK_META.title : normalizedUrl;
  let description = normalizedUrl === DEFAULT_PREVIEW_URL ? FALLBACK_META.description : '';
  let imageUrl = normalizedUrl === DEFAULT_PREVIEW_URL ? FALLBACK_META.imageUrl : '';

  try {
    const resp = await axios.get(normalizedUrl, {
      timeout: 8000,
      maxRedirects: 5,
      responseType: 'text',
      headers: {
        'User-Agent': 'WhatsApp/2.24.20.78 A',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
    });
    const html = typeof resp.data === 'string' ? resp.data : '';
    if (html) {
      const ogTitle = extractMetaTag(html, 'property', 'og:title')
        || extractMetaTag(html, 'name', 'twitter:title');
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const htmlTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]) : '';
      const ogDesc = extractMetaTag(html, 'property', 'og:description')
        || extractMetaTag(html, 'name', 'twitter:description')
        || extractMetaTag(html, 'name', 'description');
      const ogImage = extractMetaTag(html, 'property', 'og:image:secure_url')
        || extractMetaTag(html, 'property', 'og:image')
        || extractMetaTag(html, 'name', 'twitter:image');

      if (ogTitle || htmlTitle) title = ogTitle || htmlTitle;
      if (ogDesc) description = ogDesc;
      if (ogImage) imageUrl = resolveAbsoluteUrl(normalizedUrl, ogImage);
    }
  } catch (err) {
    console.warn(`[AUTO-PREVIEW] Gagal fetch HTML ${normalizedUrl} (pakai fallback):`, err.message || err);
  }

  let jpegThumbnail = null;
  let largeThumbnail = null;
  if (imageUrl) {
    try {
      const imgResp = await axios.get(imageUrl, {
        timeout: 8000,
        maxRedirects: 5,
        responseType: 'arraybuffer',
        headers: { 'User-Agent': 'WhatsApp/2.24.20.78 A' },
      });
      const rawImg = Buffer.from(imgResp.data);
      if (rawImg.length > 0) {
        jpegThumbnail = await sharp(rawImg)
          .resize({ width: 320, withoutEnlargement: true })
          .jpeg({ quality: 78 })
          .toBuffer();
        largeThumbnail = await sharp(rawImg)
          .resize({ width: 640, withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
      }
    } catch (imgErr) {
      console.warn(`[AUTO-PREVIEW] Gagal unduh thumbnail ${imageUrl}:`, imgErr.message || imgErr);
    }
  }

  // Fallback thumbnail lokal bila web sedang tak terjangkau
  if (!jpegThumbnail) {
    const localFallback = path.join(ROOT_DIR, 'assets', 'thumb_aldy.jpg');
    if (fs.existsSync(localFallback)) {
      try {
        jpegThumbnail = await sharp(localFallback)
          .resize({ width: 320, withoutEnlargement: true })
          .jpeg({ quality: 78 })
          .toBuffer();
        largeThumbnail = jpegThumbnail;
      } catch (_localErr) {}
    }
  }

  metadataCache = {
    url: normalizedUrl,
    fetchedAt: now,
    title,
    description,
    imageUrl,
    jpegThumbnail,
    largeThumbnail,
  };

  return {
    ...metadataCache,
    title: cfg.customTitle || metadataCache.title,
    description: cfg.customDescription || metadataCache.description,
  };
}

/**
 * Mengunggah thumbnail link preview ke CDN WhatsApp (di-cache 25 menit agar edit secepat kilat).
 */
async function getUploadedHighQualityThumb(sock, meta, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    uploadedThumbCache &&
    uploadedThumbCache.url === meta.url &&
    now - uploadedThumbCache.uploadedAt < UPLOAD_CACHE_TTL_MS
  ) {
    return uploadedThumbCache.imageMessage;
  }

  const imgBuf = meta.largeThumbnail || meta.jpegThumbnail;
  if (!imgBuf || typeof sock.waUploadToServer !== 'function') {
    return null;
  }

  try {
    const prepared = await prepareWAMessageMedia(
      { image: imgBuf },
      {
        upload: sock.waUploadToServer,
        mediaTypeOverride: 'thumbnail-link',
      }
    );
    if (prepared && prepared.imageMessage) {
      uploadedThumbCache = {
        url: meta.url,
        uploadedAt: now,
        imageMessage: prepared.imageMessage,
      };
      return prepared.imageMessage;
    }
  } catch (err) {
    console.warn('[AUTO-PREVIEW] Upload thumbnail HD gagal (tetap pakai jpegThumbnail inline):', err.message || err);
  }
  return null;
}

/**
 * Menyalin contextInfo asli pesan (reply / mention / ephemeral expiration) agar tidak hilang saat diedit.
 */
function pickPreservedContextInfo(originalContextInfo) {
  if (!originalContextInfo || typeof originalContextInfo !== 'object') {
    return {};
  }
  const preserved = {};
  const keysToKeep = [
    'stanzaId',
    'participant',
    'quotedMessage',
    'remoteJid',
    'mentionedJid',
    'expiration',
  ];
  for (const k of keysToKeep) {
    if (originalContextInfo[k] !== undefined && originalContextInfo[k] !== null) {
      preserved[k] = originalContextInfo[k];
    }
  }
  return preserved;
}

/**
 * Membangun objek proto ExtendedTextMessage lengkap dengan Native Link Preview HD + externalAdReply.
 */
function buildPreviewExtendedTextMessage(textValue, meta, hqThumb, cfg, originalContextInfo = null) {
  const extMsg = {
    text: textValue,
    matchedText: meta.url,
    title: meta.title || meta.url,
    description: meta.description || '',
    previewType: proto.Message.ExtendedTextMessage.PreviewType.NONE,
  };

  if (meta.jpegThumbnail) {
    extMsg.jpegThumbnail = meta.jpegThumbnail;
  }

  if (hqThumb) {
    if (hqThumb.directPath) extMsg.thumbnailDirectPath = hqThumb.directPath;
    if (hqThumb.mediaKey) extMsg.mediaKey = hqThumb.mediaKey;
    if (hqThumb.mediaKeyTimestamp) extMsg.mediaKeyTimestamp = hqThumb.mediaKeyTimestamp;
    if (hqThumb.width) extMsg.thumbnailWidth = hqThumb.width;
    if (hqThumb.height) extMsg.thumbnailHeight = hqThumb.height;
    if (hqThumb.fileSha256) extMsg.thumbnailSha256 = hqThumb.fileSha256;
    if (hqThumb.fileEncSha256) extMsg.thumbnailEncSha256 = hqThumb.fileEncSha256;
  }

  const preservedCtx = pickPreservedContextInfo(originalContextInfo);
  const externalAdReply = {
    title: meta.title || meta.url,
    body: meta.description || meta.url,
    mediaType: proto.ContextInfo.ExternalAdReplyInfo.MediaType.IMAGE,
    sourceUrl: meta.url,
    mediaUrl: meta.url,
    renderLargerThumbnail: cfg.largeThumbnail !== false,
    showAdAttribution: false,
  };
  if (meta.jpegThumbnail) {
    externalAdReply.thumbnail = meta.jpegThumbnail;
  }
  if (meta.imageUrl) {
    externalAdReply.thumbnailUrl = meta.imageUrl;
  }

  extMsg.contextInfo = {
    ...preservedCtx,
    externalAdReply,
  };

  return extMsg;
}

/**
 * Mengedit pesan yang baru dikirim Baginda dengan menyuntikkan link preview aldyy.web.id.
 */
async function applyAutoPreviewToMessage(sock, msg, originalText, originalContextInfo, cfg) {
  const chatJid = msg.key.remoteJid;
  const meta = await getPreviewMetadata(cfg.url, cfg);
  const hqThumb = await getUploadedHighQualityThumb(sock, meta);

  if (cfg.mode === 'replace') {
    const extMsg = buildPreviewExtendedTextMessage(originalText, meta, hqThumb, cfg, originalContextInfo);
    const protoNewMsg = proto.Message.fromObject({ extendedTextMessage: extMsg });
    const relayedId = await sock.relayMessage(chatJid, protoNewMsg, {});
    markBotOutboundId(relayedId);
    // Hapus pesan polos awal
    await sock.sendMessage(chatJid, {
      delete: {
        remoteJid: chatJid,
        fromMe: true,
        id: msg.key.id,
      },
    }).catch(() => {});
    return relayedId;
  }

  // Mode 'plain' (default: teks tetap polos tanpa URL) atau 'link' (tambah URL di baris bawah)
  const finalText = cfg.mode === 'link'
    ? `${originalText}\n\n${meta.url}`
    : originalText;

  const extMsg = buildPreviewExtendedTextMessage(finalText, meta, hqThumb, cfg, originalContextInfo);
  const targetKey = {
    remoteJid: chatJid,
    fromMe: true,
    id: msg.key.id,
  };

  const editProtocolMsg = proto.Message.fromObject({
    protocolMessage: {
      key: targetKey,
      type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      timestampMs: Date.now(),
      editedMessage: {
        extendedTextMessage: extMsg,
      },
    },
  });

  // WAJIB: protokol WhatsApp mensyaratkan atribut stanza edit="1" agar MESSAGE_EDIT diterima server!
  const editRelayId = await sock.relayMessage(chatJid, editProtocolMsg, {
    additionalAttributes: {
      edit: chatJid.endsWith('@newsletter') ? '3' : '1',
    },
  });
  markBotOutboundId(editRelayId);
  return editRelayId;
}

/**
 * Hook latar belakang (onMessage): otomatis menyisipkan link preview aldyy.web.id
 * pada setiap pesan teks non-command yang diketik & dikirim Baginda sendiri.
 */
function processAutoPreviewHook(sock, msg, senderIsOwner, options = {}) {
  assertAldyBaileysSocket(sock, 'auto-preview-hook');
  const msgId = msg?.key?.id;
  if (!msg?.message || !msgId) return Promise.resolve();
  if (botOutboundIds.has(msgId) || processedEditIds.has(msgId)) return Promise.resolve();

  // Abaikan pesan association (sticker reaction), edit, revoke, atau reaction
  if (msg.message?.messageContextInfo?.messageAssociation) return Promise.resolve();
  if (msg.message?.editedMessage || msg.message?.protocolMessage) return Promise.resolve();

  const normalized = normalizeMessageContent(msg.message);
  if (!normalized || normalized.protocolMessage || normalized.reactionMessage) return Promise.resolve();

  const contentType = getContentType(normalized);
  if (contentType !== 'conversation' && contentType !== 'extendedTextMessage') {
    return Promise.resolve();
  }

  const originalText = contentType === 'conversation'
    ? String(normalized.conversation || '')
    : String(normalized.extendedTextMessage?.text || '');
  const trimmedText = originalText.trim();
  if (!trimmedText) return Promise.resolve();

  // Jangan timpa pesan yang memang sudah berisi tautan atau link preview lain
  if (/https?:\/\/\S+/i.test(trimmedText)) return Promise.resolve();
  if (normalized.extendedTextMessage?.matchedText) return Promise.resolve();
  if (normalized.extendedTextMessage?.contextInfo?.externalAdReply) return Promise.resolve();

  const chatJid = msg.key?.remoteJid;
  if (!chatJid || chatJid === 'status@broadcast') return Promise.resolve();

  const ownUsers = [sock.user?.id, sock.user?.lid]
    .filter(Boolean)
    .map((j) => String(j).split('@')[0].split(':')[0]);
  const isGroupChat = chatJid.endsWith('@g.us');
  const rawSender = isGroupChat
    ? (msg.key?.participantLid || msg.key?.participant)
    : (msg.key?.fromMe ? sock.user?.id : '');
  const senderUser = rawSender ? String(rawSender).split('@')[0].split(':')[0] : '';
  const isFromSelf = Boolean(msg.key?.fromMe || (isGroupChat && senderUser && ownUsers.includes(senderUser)));

  if (!isFromSelf || !senderIsOwner || options.isCommand) {
    return Promise.resolve();
  }

  const cfg = loadAutoPreviewConfig();
  if (!cfg.enabled) return Promise.resolve();

  // Tandai segera sebelum antrean berjalan untuk mencegah duplikasi
  markEditedSourceId(msgId);
  const originalContextInfo = normalized.extendedTextMessage?.contextInfo || null;

  const task = autoPreviewQueue.then(async () => {
    const freshCfg = loadAutoPreviewConfig();
    if (!freshCfg.enabled) return;

    if (EDIT_DELAY_MS > 0) {
      await new Promise((r) => setTimeout(r, EDIT_DELAY_MS));
    }

    try {
      await applyAutoPreviewToMessage(sock, msg, originalText, originalContextInfo, freshCfg);
      console.log(`[AUTO-PREVIEW] Link preview (${freshCfg.url}, mode=${freshCfg.mode}) disisipkan ke ${chatJid} (id=${msgId})`);
    } catch (err) {
      console.error('[AUTO-PREVIEW] Gagal menyisipkan link preview:', err.message || err);
    }
  });

  autoPreviewQueue = task.catch(() => {});
  return task;
}

/**
 * .autopreview [on|off|status|mode <plain|link|replace>|url <url>|thumb <large|small>|refresh]
 */
async function handleAutoPreviewCommand(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'autopreview');
  const jid = msg.key.remoteJid;
  const cfg = loadAutoPreviewConfig();
  const parts = String(text || '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || '').toLowerCase();

  if (sub === 'on' || sub === 'aktif' || sub === '1') {
    cfg.enabled = true;
    saveAutoPreviewConfig(cfg);
    const meta = await getPreviewMetadata(cfg.url, cfg);
    return sock.sendMessage(jid, {
      text: [
        '✅ *Auto Link Preview AKTIF!*',
        `🌐 URL : ${meta.url}`,
        `📌 Judul : ${meta.title}`,
        `🎛️ Mode : *${cfg.mode}* (${cfg.mode === 'plain' ? 'Auto-Edit teks polos tanpa URL' : cfg.mode === 'link' ? 'Auto-Edit + tampilkan URL' : 'Tarik & kirim ulang kartu preview'})`,
        '🛡️ Hanya berlaku pada pesan teks non-command milikmu sendiri.',
      ].join('\n'),
    }, { quoted: msg });
  }

  if (sub === 'off' || sub === 'mati' || sub === '0') {
    cfg.enabled = false;
    saveAutoPreviewConfig(cfg);
    return sock.sendMessage(jid, {
      text: '❌ *Auto Link Preview NONAKTIF.*',
    }, { quoted: msg });
  }

  if (sub === 'mode') {
    const nextMode = (parts[1] || '').toLowerCase();
    if (!['plain', 'link', 'replace'].includes(nextMode)) {
      return sock.sendMessage(jid, {
        text: [
          '❌ Mode tidak valid! Pilih salah satu:',
          '• `.autopreview mode plain` — Auto-Edit teks tetap polos tanpa URL _(default)_',
          '• `.autopreview mode link` — Auto-Edit + sisipkan URL di bawah teks',
          '• `.autopreview mode replace` — Tarik pesan polos & kirim ulang kartu preview besar',
        ].join('\n'),
      }, { quoted: msg });
    }
    cfg.mode = nextMode;
    saveAutoPreviewConfig(cfg);
    return sock.sendMessage(jid, {
      text: `✅ Mode Auto Link Preview diubah ke: *${nextMode}*`,
    }, { quoted: msg });
  }

  if (sub === 'url' || sub === 'set') {
    const rawUrl = parts.slice(1).join(' ').trim();
    const validUrl = normalizeUrlInput(rawUrl);
    if (!validUrl) {
      return sock.sendMessage(jid, {
        text: '❌ URL tidak valid! Contoh: `.autopreview url https://aldyy.web.id`',
      }, { quoted: msg });
    }
    cfg.url = validUrl;
    saveAutoPreviewConfig(cfg);
    metadataCache = null;
    uploadedThumbCache = null;
    const meta = await getPreviewMetadata(validUrl, cfg, { forceRefresh: true });
    return sock.sendMessage(jid, {
      text: [
        `✅ URL Auto Link Preview diperbarui!`,
        `🌐 URL : ${meta.url}`,
        `📌 Judul : ${meta.title}`,
        `📝 Deskripsi : ${meta.description || '(kosong)'}`,
        `🖼️ Thumbnail : ${meta.jpegThumbnail ? 'Siap ✅' : 'Tidak tersedia'}`,
      ].join('\n'),
    }, { quoted: msg });
  }

  if (sub === 'thumb' || sub === 'thumbnail') {
    const size = (parts[1] || '').toLowerCase();
    if (!['large', 'besar', 'small', 'kecil'].includes(size)) {
      return sock.sendMessage(jid, {
        text: '❌ Pilih ukuran thumbnail: `.autopreview thumb large` atau `.autopreview thumb small`',
      }, { quoted: msg });
    }
    cfg.largeThumbnail = size === 'large' || size === 'besar';
    saveAutoPreviewConfig(cfg);
    return sock.sendMessage(jid, {
      text: `✅ Ukuran thumbnail preview diatur ke: *${cfg.largeThumbnail ? 'BESAR (Large Card)' : 'KECIL (Compact)'}*`,
    }, { quoted: msg });
  }

  if (sub === 'refresh' || sub === 'reload') {
    metadataCache = null;
    uploadedThumbCache = null;
    const meta = await getPreviewMetadata(cfg.url, cfg, { forceRefresh: true });
    await getUploadedHighQualityThumb(sock, meta, { forceRefresh: true });
    return sock.sendMessage(jid, {
      text: [
        '🔄 *Cache metadata & thumbnail berhasil disegarkan!*',
        `🌐 URL : ${meta.url}`,
        `📌 Judul : ${meta.title}`,
        `🖼️ Thumbnail : ${meta.jpegThumbnail ? `${(meta.jpegThumbnail.length / 1024).toFixed(1)} KB ✅` : 'Kosong'}`,
      ].join('\n'),
    }, { quoted: msg });
  }

  // Default: tampilkan status & panduan
  const meta = await getPreviewMetadata(cfg.url, cfg);
  return sock.sendMessage(jid, {
    text: [
      '🌐 *Pengaturan Auto Link Preview*',
      '',
      `• Status : ${cfg.enabled ? 'AKTIF ✅' : 'NONAKTIF ❌'}`,
      `• URL : ${meta.url}`,
      `• Judul : ${meta.title}`,
      `• Mode : *${cfg.mode}*`,
      `• Thumbnail : *${cfg.largeThumbnail ? 'Besar' : 'Kecil'}*`,
      '',
      '📌 *Perintah:*',
      '• `.autopreview on` / `.autopreview off` — aktifkan / matikan',
      '• `.autopreview mode plain|link|replace` — ubah cara penyisipan preview',
      '• `.autopreview url <link>` — ganti URL preview',
      '• `.autopreview thumb large|small` — ubah ukuran thumbnail',
      '• `.autopreview refresh` — muat ulang judul & gambar dari website',
      '• `.web <teks>` / `.preview <teks>` — kirim pesan langsung ber-preview (tanpa label *Diedit*)',
    ].join('\n'),
  }, { quoted: msg });
}

/**
 * .preview <teks> / .web <teks> — Kirim pesan baru langsung dengan kartu preview aldyy.web.id (tanpa label Diedit).
 */
async function handleSendPreviewCommand(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'preview');
  const jid = msg.key.remoteJid;
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return sock.sendMessage(jid, {
      text: '❌ Masukkan teks yang ingin dikirim dengan link preview!\nContoh: `.web Halo, cek portofolio saya ya!`',
    }, { quoted: msg });
  }

  const cfg = loadAutoPreviewConfig();
  const meta = await getPreviewMetadata(cfg.url, cfg);
  const hqThumb = await getUploadedHighQualityThumb(sock, meta);
  const extMsg = buildPreviewExtendedTextMessage(cleanText, meta, hqThumb, cfg, null);
  const msgId = await sock.relayMessage(jid, { extendedTextMessage: extMsg }, {});
  markBotOutboundId(msgId);
  return msgId;
}

const plugin = {
  name: 'auto-preview',
  category: 'Web & Preview',
  description: 'Auto Link Preview (aldyy.web.id) pada setiap pesan teks milik sendiri',
  commands: [
    'autopreview',
    'autolink',
    'preview',
    'web',
  ],
  async execute({ sock, msg, cmd, text }) {
    if (cmd === 'preview' || cmd === 'web') {
      return handleSendPreviewCommand(sock, msg, text);
    }
    return handleAutoPreviewCommand(sock, msg, text);
  },
  onOutboundMessage(msgId) {
    markBotOutboundId(msgId);
  },
  onMessage({ sock, msg, senderIsOwner, isCommand }) {
    return processAutoPreviewHook(sock, msg, senderIsOwner, { isCommand });
  },
};

module.exports = {
  plugin,
  CONFIG_PATH,
  DEFAULT_PREVIEW_URL,
  loadAutoPreviewConfig,
  saveAutoPreviewConfig,
  getPreviewMetadata,
  buildPreviewExtendedTextMessage,
  applyAutoPreviewToMessage,
  processAutoPreviewHook,
  handleAutoPreviewCommand,
  handleSendPreviewCommand,
  markBotOutboundId,
};
