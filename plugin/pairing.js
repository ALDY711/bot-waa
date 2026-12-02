// plugin/pairing.js
// Plugin pengaturan Custom Pairing Code WhatsApp (8 karakter alfanumerik)
// yang tersimpan langsung ke config.js dan dipakai oleh @aldy11/baileys saat login pairing.

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { assertAldyBaileysSocket } = require('../baileys-guard');
const { normalizeCustomPairingCode } = require('../utils');

const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_FILE_PATH = path.join(ROOT_DIR, 'config.js');

/**
 * Memperbarui nilai string satu field (pairingCode / botNumber) di config.js
 * tanpa merusak komentar maupun properti lain.
 */
function updateConfigStringField(fieldName, newValue) {
  const safeVal = String(newValue || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  let content = fs.readFileSync(CONFIG_FILE_PATH, 'utf8');
  const fieldRegex = new RegExp(`(^\\s*${fieldName}\\s*:\\s*)(['"])([^'"]*)\\2`, 'm');

  if (fieldRegex.test(content)) {
    content = content.replace(fieldRegex, `$1'${safeVal}'`);
  } else {
    // Sisipkan sebelum penutup `};` jika properti belum ada di config.js
    const closingIdx = content.lastIndexOf('};');
    if (closingIdx === -1) {
      throw new Error('Struktur config.js tidak valid (penutup module.exports tidak ditemukan).');
    }
    const insertion = `  ${fieldName}: '${safeVal}',\n`;
    content = content.slice(0, closingIdx) + insertion + content.slice(closingIdx);
  }

  fs.writeFileSync(CONFIG_FILE_PATH, content, 'utf8');
  config[fieldName] = newValue;
  return newValue;
}

/**
 * Membaca config terbaru dari disk.
 */
function readFreshConfig() {
  try {
    delete require.cache[require.resolve(CONFIG_FILE_PATH)];
    return require(CONFIG_FILE_PATH) || config;
  } catch (_err) {
    return config;
  }
}

/**
 * .setpairing [KODE8 | off | random | nomor <628xxx> | status]
 */
async function handleSetPairing(sock, msg, text) {
  assertAldyBaileysSocket(sock, 'setpairing');
  const jid = msg.key.remoteJid;
  const freshCfg = readFreshConfig();
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();

  // Status / panduan
  if (!trimmed || lower === 'status' || lower === 'cek') {
    const currentRaw = String(freshCfg.pairingCode || '').trim();
    const parsed = normalizeCustomPairingCode(currentRaw);
    const codeDisplay = currentRaw
      ? (parsed.valid ? `*${parsed.formatted}* (Custom)` : `⚠️ \`${currentRaw}\` (tidak valid)`)
      : '*ACAK (Default WhatsApp)*';

    return sock.sendMessage(jid, {
      text: [
        '🔐 *Pengaturan Custom Pairing Code*',
        '',
        `📱 Nomor target : *${freshCfg.botNumber || '(belum diatur)'}*`,
        `🔑 Kode pairing : ${codeDisplay}`,
        '',
        '📌 *Perintah WhatsApp:*',
        '• `.setpairing ALDY7111` — atur kode pairing kustom (tepat 8 huruf/angka)',
        '• `.setpairing off` — kembalikan ke kode pairing acak',
        '• `.setpairing nomor 628xxx` — ubah nomor target pairing',
        '',
        '💻 *Perintah Terminal (CLI):*',
        '• `node index.js` / `npm start` — langsung pairing memakai nomor & kode dari `config.js`',
        '• `npm run pairing:custom` — tanya nomor & kode kustom interaktif di terminal',
        '• `node index.js --code=ALDYBASE` — timpa kode langsung dari CLI',
        '• `npm run qr` / `node index.js --qr` — login memakai Scan QR Code',
      ].join('\n'),
    }, { quoted: msg });
  }

  // Reset / acak
  if (['off', 'random', 'acak', 'reset', 'default'].includes(lower)) {
    updateConfigStringField('pairingCode', '');
    return sock.sendMessage(jid, {
      text: '✅ Mode custom pairing dimatikan. Login pairing berikutnya akan memakai *kode acak* dari WhatsApp.',
    }, { quoted: msg });
  }

  // Ubah nomor target pairing
  if (lower.startsWith('nomor ') || lower.startsWith('number ') || lower.startsWith('phone ')) {
    const rawNum = trimmed.split(/\s+/).slice(1).join('');
    const digits = rawNum.replace(/[^0-9]/g, '');
    if (!digits || digits.length < 7) {
      return sock.sendMessage(jid, {
        text: '❌ Nomor tidak valid! Gunakan format kode negara tanpa `+`, contoh: *.setpairing nomor 628123456789*',
      }, { quoted: msg });
    }
    if (digits.startsWith('0')) {
      return sock.sendMessage(jid, {
        text: `❌ Nomor diawali \`0\` (${digits}). Wajib pakai kode negara, misalnya *62${digits.slice(1)}*.`,
      }, { quoted: msg });
    }
    updateConfigStringField('botNumber', digits);
    return sock.sendMessage(jid, {
      text: `✅ Nomor target pairing diperbarui menjadi: *${digits}*`,
    }, { quoted: msg });
  }

  // Set custom pairing code 8 karakter
  const parsed = normalizeCustomPairingCode(trimmed);
  if (!parsed.valid) {
    return sock.sendMessage(jid, {
      text: `❌ ${parsed.error}`,
    }, { quoted: msg });
  }

  updateConfigStringField('pairingCode', parsed.code);
  const warnBlock = parsed.warnings.length
    ? `\n⚠️ ${parsed.warnings.join('\n⚠️ ')}`
    : '';

  return sock.sendMessage(jid, {
    text: [
      `✅ Custom Pairing Code berhasil disimpan!`,
      `🔑 Kode: *${parsed.formatted}* (\`${parsed.code}\`)`,
      `📱 Nomor target: *${freshCfg.botNumber || '(belum diatur)'}*`,
      `📌 Berlaku otomatis saat pairing sesi baru (` + '`npm run pairing`' + `).${warnBlock}`,
    ].join('\n'),
  }, { quoted: msg });
}

const plugin = {
  name: 'pairing',
  category: 'Status & Tools',
  description: 'Atur Custom Pairing Code 8 karakter & nomor target pairing di config.js',
  commands: ['setpairing', 'custompairing', 'pairingcode'],
  async execute({ sock, msg, text }) {
    return handleSetPairing(sock, msg, text);
  },
};

module.exports = {
  plugin,
  CONFIG_FILE_PATH,
  updateConfigStringField,
  handleSetPairing,
};
