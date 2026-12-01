// rvo.js
// Anti View Once (Manual) — Reply pesan "sekali lihat" dengan .rvo
// untuk menyimpannya ke Chat Diri Sendiri (atau .rvo here untuk kirim di chat ini).
// Menggunakan helper dari @aldy11/baileys (extractViewOnce & downloadViewOnce)
// dengan fallback lookup msgCache berdasarkan stanzaId.

const { baileys, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  jidNormalizedUser,
  extractViewOnce,
  downloadViewOnce,
} = baileys;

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
 * Handle command .rvo — reply pesan sekali lihat untuk disimpan ke Chat Diri Sendiri
 * (tambahkan `.rvo here` / `.rvo sini` untuk langsung mengirim hasilnya di chat saat ini).
 */
async function handleRVO(sock, msg, options = {}) {
  assertAldyBaileysSocket(sock, 'rvo');
  const jid = msg.key.remoteJid;
  const { msgCache, unavailableViewOnceIds, text = '' } = options;

  try {
    const extractFn = typeof sock.extractViewOnce === 'function'
      ? (m) => sock.extractViewOnce(m)
      : extractViewOnce;
    const downloadFn = typeof sock.downloadViewOnce === 'function'
      ? (m, opts) => sock.downloadViewOnce(m, opts)
      : downloadViewOnce;

    const replyCtx = getReplyContextInfo(msg);
    const quotedStanzaId = replyCtx?.stanzaId || null;

    // 1. Ekstrak langsung dari msg / quotedMessage (termasuk yang terbungkus ephemeralMessage)
    let content = extractFn(msg);

    // 2. Jika quotedMessage kosong atau mediaKey/directPath dipotong WhatsApp, cari pesan asli di msgCache
    if ((!content || content.hasDownloadableMedia === false) && quotedStanzaId && msgCache?.has(quotedStanzaId)) {
      const cachedOriginal = msgCache.get(quotedStanzaId);
      const cachedContent = extractFn(cachedOriginal);
      if (cachedContent && cachedContent.hasDownloadableMedia !== false) {
        content = {
          ...cachedContent,
          stanzaId: quotedStanzaId,
          source: 'cache',
        };
      } else if (!content && cachedContent) {
        content = {
          ...cachedContent,
          stanzaId: quotedStanzaId,
          source: 'cache-stub',
        };
      }
    }

    if (!content) {
      if (quotedStanzaId && unavailableViewOnceIds?.has(quotedStanzaId)) {
        await sock.sendMessage(jid, {
          text: '⚠️ Pesan sekali lihat ini dikirim WhatsApp sebagai *unavailable (view_once)* ke perangkat tertaut tanpa kunci media (`mediaKey`), sehingga tidak dapat diunduh dari bot.',
        }, { quoted: msg });
        return;
      }

      await sock.sendMessage(jid, {
        text: '❌ Reply pesan *sekali lihat* (foto/video/audio) dengan *.rvo* untuk menyimpannya.\n_(Gunakan *.rvo here* jika ingin hasil langsung dikirim di chat ini.)_',
      }, { quoted: msg });
      return;
    }

    if (content.hasDownloadableMedia === false) {
      await sock.sendMessage(jid, {
        text: '⚠️ Pesan sekali lihat terdeteksi, tetapi WhatsApp tidak menyertakan `mediaKey` / URL media (kemungkinan sudah pernah dibuka, pesan lama sebelum bot aktif, atau ditahan oleh WhatsApp untuk perangkat tertaut).',
      }, { quoted: msg });
      return;
    }

    const { mediaType, mediaMessage, caption } = content;

    await sock.sendMessage(jid, { text: '⏳ Sedang mengambil media sekali lihat...' }, { quoted: msg });

    // Download media menggunakan hasil ekstraksi yang sudah terverifikasi (termasuk dari msgCache)
    let buffer;
    try {
      buffer = await downloadFn({ mediaMessage, mediaType });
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

    const arg = String(text || '').trim().toLowerCase();
    const sendHere = arg === 'here' || arg === 'sini';
    const selfJid = jidNormalizedUser(sock.user.id);
    const targetJid = sendHere ? jid : selfJid;
    const now = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const isGroup = jid?.endsWith('@g.us');
    const captionInfo = [
      '🔓 *View Once Disimpan (@aldy11/baileys)*',
      `📱 Dari chat: ${isGroup ? 'Grup' : 'Private'} (${jid?.split('@')[0]})`,
      `📝 Caption: ${caption || '(tidak ada)'}`,
      `🕐 Waktu: ${now}`,
    ].join('\n');

    if (mediaType === 'image') {
      await sock.sendMessage(targetJid, { image: buffer, caption: captionInfo });
    } else if (mediaType === 'video') {
      await sock.sendMessage(targetJid, { video: buffer, caption: captionInfo });
    } else if (mediaType === 'audio') {
      await sock.sendMessage(targetJid, {
        audio: buffer,
        mimetype: mediaMessage.mimetype || 'audio/ogg; codecs=opus',
        ptt: mediaMessage.ptt || false,
      });
      await sock.sendMessage(targetJid, { text: captionInfo });
    } else {
      await sock.sendMessage(jid, {
        text: `❌ Tipe media sekali lihat tidak didukung: ${mediaType}`,
      }, { quoted: msg });
      return;
    }

    if (!sendHere) {
      await sock.sendMessage(jid, {
        text: '✅ Media sekali lihat berhasil disimpan! Cek di *Chat Diri Sendiri*.',
      }, { quoted: msg });
    }

    console.log(`[RVO] Berhasil menyimpan view-once (${mediaType}, sumber: ${content.source || 'direct'}) dari ${jid?.split('@')[0]}`);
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
  description: 'Buka & simpan media sekali lihat (Anti View Once)',
  commands: ['rvo'],
  async execute({ sock, msg, text, context }) {
    return handleRVO(sock, msg, {
      msgCache: context?.msgCache,
      unavailableViewOnceIds: context?.unavailableViewOnceIds,
      text,
    });
  },
};

module.exports = { plugin, handleRVO, getReplyContextInfo };
