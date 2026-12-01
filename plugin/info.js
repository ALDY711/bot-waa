// plugin/info.js
// Plugin informasi bot, owner, riwayat chat & daftar plugin aktif.

const config = require('../config');
const { baileys, baileysMeta, assertAldyBaileysSocket } = require('../baileys-guard');
const { jidNormalizedUser } = baileys;
const { formatUptime } = require('../utils');
const { getHistory, formatHistory, cleanOldLogs } = require('../chatlog');

/**
 * .ping — Cek kecepatan respons, uptime, RAM, versi Node & @aldy11/baileys.
 */
async function handlePing(sock, jid, context = {}) {
  assertAldyBaileysSocket(sock, 'ping');
  const startTime = context.startTime || Date.now() - process.uptime() * 1000;
  const uptime = formatUptime((Date.now() - startTime) / 1000);
  const memUsage = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);

  console.log(`[BOT-EXEC] Mengirim balasan ping ke ${jid}...`);
  await sock.sendMessage(jid, {
    text: [
      `🏓 *Pong!*`,
      ``,
      `⏱️ Uptime: ${uptime}`,
      `💾 RAM: ${memUsage} MB`,
      `📦 Node: ${process.version}`,
      `🤖 Baileys: ${baileysMeta.name} v${baileysMeta.version}`,
    ].join('\n'),
  });
  console.log(`[BOT-EXEC] Balasan ping sukses terkirim!`);
}

/**
 * .owner — Menampilkan informasi pemilik akun bot.
 */
async function handleOwner(sock, jid) {
  assertAldyBaileysSocket(sock, 'owner');
  const activeNumber = sock.user?.id
    ? jidNormalizedUser(sock.user.id).split('@')[0]
    : config.botNumber;

  await sock.sendMessage(jid, {
    text: [
      `👤 *Info Owner*`,
      ``,
      `Nama: ${sock.user?.name || config.menuTitle || 'ALDY'}`,
      `Nomor: ${activeNumber}`,
      `Bot: ${config.botName} v2.0`,
    ].join('\n'),
  });
}

/**
 * .riwayat / .history [jumlah] — Menampilkan log riwayat chat terakhir.
 */
async function handleHistory(sock, jid, text) {
  assertAldyBaileysSocket(sock, 'riwayat');
  const count = parseInt(text, 10) || 20;
  const logs = getHistory(Math.min(count, 50));
  const formatted = formatHistory(logs);
  await sock.sendMessage(jid, { text: formatted });
}

/**
 * .hapuslog — Menghapus semua file log riwayat chat.
 */
async function handleClearHistory(sock, jid) {
  assertAldyBaileysSocket(sock, 'hapuslog');
  cleanOldLogs(0);
  await sock.sendMessage(jid, { text: '🗑️ Semua riwayat chat telah dihapus.' });
}

/**
 * .plugins / .listplugin — Menampilkan daftar seluruh plugin yang aktif di folder ./plugin.
 */
async function handleListPlugins(sock, jid, msg, context = {}) {
  assertAldyBaileysSocket(sock, 'plugins');
  const pluginList = Array.isArray(context.plugins) ? context.plugins : [];
  const p = config.prefix;
  const lines = [
    `╭───〔 *DAFTAR PLUGIN AKTIF (${pluginList.length})* 〕───`,
    `│ Folder: \`./plugin/\` | Engine: *${baileysMeta.name} v${baileysMeta.version}*`,
    `╰──────────────────────────────`,
    ``,
  ];

  for (const item of pluginList) {
    const cmdList = (item.commands || []).map((c) => `${p}${c}`).join(', ');
    lines.push(`🧩 *${item.name}* _(${item.category || 'Umum'})_`);
    if (item.description) lines.push(`   ↳ ${item.description}`);
    if (cmdList) lines.push(`   ↳ Cmd: ${cmdList}`);
  }

  await sock.sendMessage(jid, { text: lines.join('\n') }, { quoted: msg });
}

const plugin = {
  name: 'info',
  category: 'Status & Tools',
  description: 'Ping, info owner, riwayat chat, hapus log & daftar plugin aktif',
  commands: ['ping', 'owner', 'riwayat', 'history', 'hapuslog', 'plugins', 'listplugin'],
  noPrefixCommands: ['ping', 'owner'],
  async execute({ sock, jid, msg, cmd, text, context }) {
    switch (cmd) {
      case 'ping':
        return handlePing(sock, jid, context);
      case 'owner':
        return handleOwner(sock, jid);
      case 'riwayat':
      case 'history':
        return handleHistory(sock, jid, text);
      case 'hapuslog':
        return handleClearHistory(sock, jid);
      case 'plugins':
      case 'listplugin':
        return handleListPlugins(sock, jid, msg, context);
      default:
        return undefined;
    }
  },
};

module.exports = {
  plugin,
  handlePing,
  handleOwner,
  handleHistory,
  handleClearHistory,
  handleListPlugins,
};
