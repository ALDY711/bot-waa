// power-commands.js
// Handler untuk fitur-fitur bypass WhatsApp eksklusif Custom Baileys

const { downloadMediaMessage } = require('@whiskeysockets/baileys');

/**
 * .tagall [teks] — Tag semua member grup
 */
async function handleTagAll(sock, jid, text, isGhost = false) {
  if (!jid.endsWith('@g.us')) {
    return sock.sendMessage(jid, { text: '❌ Perintah ini hanya bisa digunakan di dalam grup!' });
  }

  try {
    await sock.tagAll(jid, text || 'Pemberitahuan untuk semua member!', { ghost: isGhost });
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal tag all: ${err.message}` });
  }
}

/**
 * .ghosttag <nomor1,nomor2,...> [teks] — Mention tersembunyi (notifikasi bunyi tanpa teks mention)
 */
async function handleGhostTag(sock, jid, text) {
  const [numbersStr, ...msgParts] = text.trim().split(/\s+/);
  if (!numbersStr) {
    return sock.sendMessage(jid, {
      text: '❌ Format salah!\nContoh: *.ghosttag 628123456789,628987654321 Halo min!*'
    });
  }

  const mentions = numbersStr.split(',').map(n => {
    const clean = n.replace(/[^0-9]/g, '');
    return clean.includes('@') ? clean : `${clean}@s.whatsapp.net`;
  });

  const messageText = msgParts.join(' ') || 'Ghost mention alert!';
  try {
    await sock.sendGhostMention(jid, messageText, mentions);
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal ghost tag: ${err.message}` });
  }
}

/**
 * .fakequote <pesan> — Reply pesan dengan balasan palsu
 * Format reply pesan seseorang dengan: .fakequote Balasan palsu
 * Atau .fakequote Nama|Nomor|PesanAsli|Balasan
 */
async function handleFakeQuote(sock, jid, msg, text) {
  if (!text) {
    return sock.sendMessage(jid, {
      text: '❌ Format: Reply pesan target dengan *.fakequote [teks balasan]*\nAtau: *.fakequote Nama|Nomor|PesanDibalas|TeksBalasan*'
    });
  }

  try {
    if (text.includes('|')) {
      const [pushName, senderNum, quotedText, replyText] = text.split('|');
      const senderJid = (senderNum.replace(/[^0-9]/g, '') || '0') + '@s.whatsapp.net';
      await sock.sendFakeQuote(jid, replyText || 'Oke.', {
        sender: senderJid,
        pushName: pushName || 'WhatsApp Support',
        text: quotedText || 'Pesan terverifikasi',
        isVerified: true
      });
    } else {
      // Ambil dari quoted message yang di-reply
      const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedParticipant = contextInfo?.participant || '0@s.whatsapp.net';
      const quotedBody = contextInfo?.quotedMessage?.conversation ||
        contextInfo?.quotedMessage?.extendedTextMessage?.text ||
        'Pesan penting';

      await sock.sendFakeQuote(jid, text, {
        sender: quotedParticipant,
        pushName: 'Terverifikasi',
        text: quotedBody,
        isVerified: true
      });
    }
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal mengirim fake quote: ${err.message}` });
  }
}

/**
 * .forward — Teruskan pesan yang di-reply secara bersih tanpa label "Diteruskan"
 */
async function handleCleanForward(sock, jid, msg) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.quotedMessage) {
    return sock.sendMessage(jid, { text: '❌ Reply pesan yang ingin diteruskan tanpa label "Diteruskan"!' }, { quoted: msg });
  }

  try {
    const fakeKey = {
      remoteJid: jid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant
    };
    await sock.cleanForward(jid, {
      key: fakeKey,
      message: contextInfo.quotedMessage
    });
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal meneruskan pesan: ${err.message}` });
  }
}

/**
 * .vn — Reply file audio untuk dikirim ulang sebagai Voice Note (PTT)
 */
async function handleVoiceNote(sock, jid, msg) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quotedAudio = contextInfo?.quotedMessage?.audioMessage;

  if (!quotedAudio) {
    return sock.sendMessage(jid, { text: '❌ Reply file audio/lagu dengan *.vn* untuk menjadikannya WhatsApp Voice Note!' }, { quoted: msg });
  }

  try {
    await sock.sendMessage(jid, { text: '⏳ Mengonversi ke Voice Note WhatsApp...' }, { quoted: msg });
    const buffer = await downloadMediaMessage({ message: { audioMessage: quotedAudio } }, 'buffer', {});
    await sock.sendVoiceNote(jid, buffer);
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal membuat Voice Note: ${err.message}` });
  }
}

/**
 * .edit <teks baru> — Edit pesan yang baru saja kamu kirim (reply pesan yang ingin diedit)
 */
async function handleEdit(sock, jid, msg, newText) {
  if (!newText) {
    return sock.sendMessage(jid, { text: '❌ Masukkan teks revisi baru!\nContoh: Reply pesanmu lalu ketik: *.edit Ini teks yang benar*' });
  }

  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.stanzaId) {
    return sock.sendMessage(jid, { text: '❌ Reply pesan kamu sendiri yang ingin diedit!' });
  }

  try {
    const targetKey = {
      remoteJid: jid,
      fromMe: true,
      id: contextInfo.stanzaId
    };
    await sock.editMessage(jid, targetKey, newText);
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal mengedit pesan: ${err.message}` });
  }
}

/**
 * .pin [durasi_detik] — Sematkan pesan dengan durasi detik bebas (default 24 jam)
 */
async function handlePin(sock, jid, msg, durationText) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.stanzaId) {
    return sock.sendMessage(jid, { text: '❌ Reply pesan yang ingin disematkan (pin)!' });
  }

  const seconds = parseInt(durationText) || 86400; // default 24 jam
  try {
    const targetKey = {
      remoteJid: jid,
      fromMe: contextInfo.participant ? false : true,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant
    };
    await sock.pinMessage(jid, targetKey, seconds);
    await sock.sendMessage(jid, { text: `📌 Pesan disematkan selama ${seconds} detik.` });
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal menyematkan pesan: ${err.message}` });
  }
}

/**
 * .unpin — Lepaskan sematan pesan
 */
async function handleUnpin(sock, jid, msg) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.stanzaId) {
    return sock.sendMessage(jid, { text: '❌ Reply pesan yang ingin dilepas sematannya!' });
  }

  try {
    const targetKey = {
      remoteJid: jid,
      fromMe: contextInfo.participant ? false : true,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant
    };
    await sock.unpinMessage(jid, targetKey);
    await sock.sendMessage(jid, { text: '📌 Sematan pesan dilepas.' });
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal melepas sematan: ${err.message}` });
  }
}

/**
 * .del / .delete — Hapus pesan untuk semua orang (Delete for Everyone)
 */
async function handleDelete(sock, jid, msg) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.stanzaId) {
    return sock.sendMessage(jid, { text: '❌ Reply pesan yang ingin dihapus untuk semua orang!' });
  }

  try {
    const targetKey = {
      remoteJid: jid,
      fromMe: true,
      id: contextInfo.stanzaId
    };
    await sock.deleteForEveryone(jid, targetKey);
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal menghapus pesan: ${err.message}` });
  }
}

module.exports = {
  handleTagAll,
  handleGhostTag,
  handleFakeQuote,
  handleCleanForward,
  handleVoiceNote,
  handleEdit,
  handlePin,
  handleUnpin,
  handleDelete
};
