// status.js
// Handler untuk command .statushd — upload status WhatsApp dengan kualitas HD.

const { assertAldyBaileysSocket } = require('../baileys-guard');
const { downloadMedia } = require('../utils');

async function handleStatusHD(sock, msg, text) {
    assertAldyBaileysSocket(sock, 'statushd');
    const jid = msg.key.remoteJid;

    try {
        const media = await downloadMedia(msg);

        if (!media || (media.mediaType !== 'image' && media.mediaType !== 'video')) {
            await sock.sendMessage(jid, {
                text: '❌ Kirim atau reply *gambar/video* dengan caption *.statushd [caption]*',
            }, { quoted: msg });
            return;
        }

        await sock.sendMessage(jid, { text: '⏳ Sedang memproses upload status HD...' }, { quoted: msg });

        const content = media.mediaType === 'video'
            ? { video: media.buffer, caption: text || '' }
            : { image: media.buffer, caption: text || '' };

        await sock.sendStatus(content);

        await sock.sendMessage(jid, { text: '✅ Status HD berhasil diupload!' }, { quoted: msg });
    } catch (err) {
        console.error('Error saat upload status HD:', err);
        await sock.sendMessage(jid, { text: '❌ Terjadi kesalahan saat mengupload status HD.' }, { quoted: msg });
    }
}

const plugin = {
  name: 'status',
  category: 'Status & Tools',
  description: 'Upload Story / Status WhatsApp kualitas HD',
  commands: ['statushd'],
  async execute({ sock, msg, text }) {
    return handleStatusHD(sock, msg, text);
  },
};

module.exports = { plugin, handleStatusHD };
