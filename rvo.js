// rvo.js
// Anti View Once (Manual & Auto) — Reply pesan "sekali lihat" dengan .rvo
// untuk menyimpannya ke Chat Diri Sendiri.
// Menggunakan fitur langsung dari Custom Baileys (extractViewOnce & downloadViewOnce).

const { jidNormalizedUser } = require('@whiskeysockets/baileys');

/**
 * Handle command .rvo — reply pesan sekali lihat untuk disimpan ke Chat Diri Sendiri.
 */
async function handleRVO(sock, msg) {
  const jid = msg.key.remoteJid;

  try {
    // Gunakan helper bawaan dari custom-baileys
    const content = typeof sock.extractViewOnce === 'function'
      ? sock.extractViewOnce(msg)
      : null;

    if (!content) {
      await sock.sendMessage(jid, {
        text: '❌ Reply pesan *sekali lihat* (foto/video/audio) dengan *.rvo* untuk menyimpannya.',
      }, { quoted: msg });
      return;
    }

    const { mediaType, mediaMessage, caption } = content;

    await sock.sendMessage(jid, { text: '⏳ Sedang mengambil media sekali lihat...' }, { quoted: msg });

    // Download media menggunakan downloadViewOnce bawaan custom-baileys
    let buffer;
    try {
      buffer = await sock.downloadViewOnce(msg);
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

    // Kirim ke Chat Diri Sendiri
    const selfJid = jidNormalizedUser(sock.user.id);
    const now = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const isGroup = jid?.endsWith('@g.us');
    const captionInfo = [
      '🔓 *View Once Disimpan (Custom Baileys)*',
      `📱 Dari chat: ${isGroup ? 'Grup' : 'Private'} (${jid?.split('@')[0]})`,
      `📝 Caption: ${caption || '(tidak ada)'}`,
      `🕐 Waktu: ${now}`,
    ].join('\n');

    if (mediaType === 'image') {
      await sock.sendMessage(selfJid, { image: buffer, caption: captionInfo });
    } else if (mediaType === 'video') {
      await sock.sendMessage(selfJid, { video: buffer, caption: captionInfo });
    } else if (mediaType === 'audio') {
      await sock.sendMessage(selfJid, {
        audio: buffer,
        mimetype: mediaMessage.mimetype || 'audio/ogg; codecs=opus',
        ptt: mediaMessage.ptt || false,
      });
      await sock.sendMessage(selfJid, { text: captionInfo });
    }

    await sock.sendMessage(jid, {
      text: '✅ Media sekali lihat berhasil disimpan! Cek di *Chat Diri Sendiri*.',
    }, { quoted: msg });

    console.log(`[RVO] Berhasil menyimpan view-once (${mediaType}) dari ${jid?.split('@')[0]}`);
  } catch (err) {
    console.error('Error saat memproses RVO:', err);
    await sock.sendMessage(jid, {
      text: `❌ Terjadi error: ${err.message}`,
    }, { quoted: msg });
  }
}

module.exports = { handleRVO };
