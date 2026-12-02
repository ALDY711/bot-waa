// utils.js
// Fungsi-fungsi helper yang dipakai di banyak tempat.

const { baileys } = require('./baileys-guard');
const { downloadContentFromMessage, normalizeMessageContent } = baileys;

/**
 * Ambil teks body dari berbagai tipe pesan WhatsApp.
 * Baileys menyimpan teks di properti yang berbeda-beda tergantung tipe pesan.
 */
function getBodyText(msg) {
  if (!msg.message) return '';
  const m = normalizeMessageContent(msg.message) || msg.message;
  let nativeParamsId = '';
  try {
    const rawJson = m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
    if (rawJson) {
      const parsed = JSON.parse(rawJson);
      nativeParamsId = parsed.id || '';
    }
  } catch (e) {}

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedButtonId ||
    m.templateButtonReplyMessage?.selectedId ||
    m.listResponseMessage?.singleSelectReply?.selectedRowId ||
    nativeParamsId ||
    ''
  );
}

/**
 * Download media dari pesan WhatsApp (gambar, video, audio, sticker, dokumen).
 * Mengembalikan { buffer, mimetype, mediaType } atau null jika bukan media.
 * Mendukung pesan langsung, quoted (reply), dan view once.
 */
async function downloadMedia(msg) {
  if (!msg.message) return null;

  // Key-key internal Baileys yang bukan tipe media sesungguhnya
  const SKIP_KEYS = ['messageContextInfo', 'senderKeyDistributionMessage'];

  let targetMsg = msg.message;
  let messageType = Object.keys(targetMsg).find((k) => !SKIP_KEYS.includes(k));

  // Jika quoted message (reply)
  if (messageType === 'extendedTextMessage' && targetMsg.extendedTextMessage?.contextInfo?.quotedMessage) {
    targetMsg = targetMsg.extendedTextMessage.contextInfo.quotedMessage;
    messageType = Object.keys(targetMsg).find((k) => !SKIP_KEYS.includes(k));
  }

  // Jika view once
  if (messageType === 'viewOnceMessage' || messageType === 'viewOnceMessageV2' || messageType === 'viewOnceMessageV2Extension') {
    targetMsg = targetMsg[messageType].message;
    messageType = Object.keys(targetMsg).find((k) => !SKIP_KEYS.includes(k));
  }

  const MEDIA_MAP = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
    stickerMessage: 'sticker',
    documentMessage: 'document',
  };

  const mediaType = MEDIA_MAP[messageType];
  if (!mediaType) return null;

  const mediaMessage = targetMsg[messageType];

  const stream = await downloadContentFromMessage(mediaMessage, mediaType);
  let buffer = Buffer.from([]);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
  }

  return {
    buffer,
    mimetype: mediaMessage.mimetype || '',
    mediaType,
    caption: mediaMessage.caption || '',
    isAnimated: mediaMessage.isAnimated || false,
  };
}

/**
 * Format detik menjadi string "Xh Xm Xs" yang mudah dibaca.
 */
function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (h > 0) parts.push(`${h}j`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}d`);
  return parts.join(' ');
}

/**
 * Validasi & normalisasi kode pairing kustom WhatsApp (tepat 8 karakter A-Z / 0-9).
 * Input kosong dianggap mode acak (default WhatsApp).
 */
function normalizeCustomPairingCode(raw) {
  const str = String(raw == null ? '' : raw).trim();
  if (!str) {
    return { valid: true, code: '', formatted: '', warnings: [], error: null };
  }

  const withoutSeparators = str.replace(/[\s-]+/g, '').toUpperCase();
  if (/[^A-Z0-9]/.test(withoutSeparators)) {
    return {
      valid: false,
      code: '',
      formatted: '',
      warnings: [],
      error: 'Kode pairing kustom hanya boleh berisi huruf (A-Z) dan angka (0-9), tanpa simbol selain tanda strip (-).',
    };
  }
  if (withoutSeparators.length !== 8) {
    return {
      valid: false,
      code: '',
      formatted: '',
      warnings: [],
      error: `Kode pairing kustom wajib tepat 8 karakter (saat ini ${withoutSeparators.length} karakter). Contoh: ALDY7111 atau ALDY-7111.`,
    };
  }

  const warnings = [];
  if (/[0IOU]/.test(withoutSeparators)) {
    warnings.push('Tips: beberapa versi WhatsApp menghindari huruf/angka 0, I, O, U — jika gagal ditautkan, ganti karakter tersebut.');
  }

  return {
    valid: true,
    code: withoutSeparators,
    formatted: `${withoutSeparators.slice(0, 4)}-${withoutSeparators.slice(4)}`,
    warnings,
    error: null,
  };
}

/**
 * Mem-parsing argumen CLI terkait pairing & custom pairing code.
 * Default: langsung memakai Pairing Code (Android Companion + RVO penuh).
 * Gunakan flag `--qr` / `--use-qr` jika ingin login menggunakan Scan QR Code.
 */
function parsePairingCliArgs(argv = process.argv) {
  const args = Array.isArray(argv) ? argv.slice(2) : [];
  let usePairingCode = true;
  let cliCode = '';
  let cliNumber = '';
  let askCode = false;
  let randomPairing = false;

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i] || '');

    if (arg === '--qr' || arg === '--use-qr' || arg === '--no-pairing-code') {
      usePairingCode = false;
    } else if (arg === '--pairing-code') {
      usePairingCode = true;
    } else if (arg.startsWith('--pairing-code=')) {
      usePairingCode = true;
      cliCode = arg.slice('--pairing-code='.length);
    } else if (arg === '--custom-pairing' || arg === '--code') {
      usePairingCode = true;
      if (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) {
        cliCode = String(args[++i]);
      } else {
        askCode = true;
      }
    } else if (arg.startsWith('--custom-pairing=')) {
      usePairingCode = true;
      cliCode = arg.slice('--custom-pairing='.length);
    } else if (arg.startsWith('--code=')) {
      usePairingCode = true;
      cliCode = arg.slice('--code='.length);
    } else if (arg === '--ask-code') {
      usePairingCode = true;
      askCode = true;
    } else if (arg === '--random-pairing') {
      usePairingCode = true;
      randomPairing = true;
    } else if (arg === '--number' || arg === '--phone') {
      if (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) {
        cliNumber = String(args[++i]);
      }
    } else if (arg.startsWith('--number=')) {
      cliNumber = arg.slice('--number='.length);
    } else if (arg.startsWith('--phone=')) {
      cliNumber = arg.slice('--phone='.length);
    }
  }

  return {
    usePairingCode,
    useQr: !usePairingCode,
    cliCode: cliCode.trim(),
    cliNumber: cliNumber.trim(),
    askCode,
    randomPairing,
  };
}

module.exports = {
  getBodyText,
  downloadMedia,
  formatUptime,
  normalizeCustomPairingCode,
  parsePairingCliArgs,
};
