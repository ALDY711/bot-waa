// plugin/index.js
// Auto-loader & Registry terpusat untuk seluruh plugin fitur di folder ./plugin.
// Setiap plugin wajib berjalan melalui socket resmi @aldy11/baileys (baileys-guard.js).

const fs = require('fs');
const path = require('path');
const { assertAldyBaileysSocket } = require('../baileys-guard');

const PLUGIN_DIR = __dirname;

/**
 * Memuat seluruh file plugin (.js) di dalam folder ./plugin secara otomatis.
 */
function loadPlugins(pluginDir = PLUGIN_DIR) {
  const plugins = [];
  const commandMap = new Map();
  const noPrefixSet = new Set();
  const messageHooks = [];
  const outboundHooks = [];
  const shutdownHooks = [];

  const entries = fs.readdirSync(pluginDir)
    .filter((file) => file.endsWith('.js') && file !== 'index.js' && !file.startsWith('_'))
    .sort();

  for (const file of entries) {
    const fullPath = path.join(pluginDir, file);
    const mod = require(fullPath);
    const pluginDef = mod?.plugin || (mod && Array.isArray(mod.commands) ? mod : null);

    if (!pluginDef || typeof pluginDef.execute !== 'function' || !Array.isArray(pluginDef.commands)) {
      console.warn(`[PLUGIN] Melewati "${file}": tidak mengekspor objek { plugin: { commands, execute } } yang valid.`);
      continue;
    }

    const normalizedName = String(pluginDef.name || path.basename(file, '.js')).trim();
    const normalizedCommands = pluginDef.commands
      .map((c) => String(c || '').trim().toLowerCase())
      .filter(Boolean);
    const normalizedNoPrefix = (pluginDef.noPrefixCommands || [])
      .map((c) => String(c || '').trim().toLowerCase())
      .filter(Boolean);

    const record = {
      ...pluginDef,
      name: normalizedName,
      file,
      filePath: fullPath,
      commands: normalizedCommands,
      noPrefixCommands: normalizedNoPrefix,
      module: mod,
    };

    for (const cmd of normalizedCommands) {
      if (commandMap.has(cmd)) {
        const prev = commandMap.get(cmd);
        throw new Error(
          `[PLUGIN] Konflik perintah duplikat ".${cmd}" antara "${prev.file}" dan "${file}".`
        );
      }
      commandMap.set(cmd, record);
    }

    for (const np of normalizedNoPrefix) {
      noPrefixSet.add(np);
    }

    if (typeof record.onMessage === 'function') {
      messageHooks.push(record);
    }
    if (typeof record.onOutboundMessage === 'function') {
      outboundHooks.push(record);
    }
    if (typeof record.onShutdown === 'function') {
      shutdownHooks.push(record);
    }

    plugins.push(record);
  }

  return {
    pluginDir,
    plugins,
    commandMap,
    noPrefixSet,
    messageHooks,
    outboundHooks,
    shutdownHooks,
  };
}

let registry = loadPlugins();

/**
 * Memeriksa apakah suatu perintah diizinkan dijalankan tanpa prefix.
 */
function isNoPrefixCommand(cmd) {
  return registry.noPrefixSet.has(String(cmd || '').trim().toLowerCase());
}

/**
 * Memeriksa apakah perintah terdaftar pada salah satu plugin.
 */
function hasCommand(cmd) {
  return registry.commandMap.has(String(cmd || '').trim().toLowerCase());
}

/**
 * Mengembalikan daftar seluruh plugin yang dimuat.
 */
function getPlugins() {
  return registry.plugins;
}

/**
 * Mengembalikan ringkasan jumlah plugin & perintah terdaftar.
 */
function getPluginSummary() {
  return {
    pluginCount: registry.plugins.length,
    commandCount: registry.commandMap.size,
    noPrefixCount: registry.noPrefixSet.size,
    names: registry.plugins.map((p) => p.name),
  };
}

/**
 * Mengeksekusi perintah berdasarkan nama command melalui plugin yang sesuai.
 * Wajib memvalidasi socket @aldy11/baileys terlebih dahulu.
 */
async function dispatchCommand(cmd, params = {}) {
  const normalizedCmd = String(cmd || '').trim().toLowerCase();
  const plugin = registry.commandMap.get(normalizedCmd);
  if (!plugin) return false;

  assertAldyBaileysSocket(params.sock, normalizedCmd);

  const enrichedContext = {
    ...(params.context || {}),
    plugins: registry.plugins,
    pluginManager: module.exports,
  };

  await plugin.execute({
    ...params,
    cmd: normalizedCmd,
    context: enrichedContext,
  });
  return true;
}

/**
 * Menjalankan seluruh hook onMessage milik plugin (non-blocking).
 */
function runMessageHooks({ sock, msg, senderIsOwner, isCommand, context = {} }) {
  assertAldyBaileysSocket(sock, 'plugin-message-hooks');
  const promises = [];
  for (const plugin of registry.messageHooks) {
    try {
      const result = plugin.onMessage({
        sock,
        msg,
        senderIsOwner,
        isCommand,
        context: { ...context, plugins: registry.plugins },
      });
      if (result && typeof result.then === 'function') {
        promises.push(
          result.catch((err) => {
            if (err && err.code === 'ALDY_BAILEYS_REQUIRED') throw err;
            console.error(`[PLUGIN:${plugin.name}] Hook onMessage error:`, err.message || err);
          })
        );
      }
    } catch (err) {
      if (err && err.code === 'ALDY_BAILEYS_REQUIRED') throw err;
      console.error(`[PLUGIN:${plugin.name}] Hook onMessage error:`, err.message || err);
    }
  }
  return Promise.all(promises);
}

/**
 * Memberitahukan ID pesan keluar bot ke plugin yang memiliki hook onOutboundMessage.
 */
function notifyOutboundMessage(msgId) {
  if (!msgId) return;
  for (const plugin of registry.outboundHooks) {
    try {
      plugin.onOutboundMessage(msgId);
    } catch (err) {
      console.error(`[PLUGIN:${plugin.name}] Hook onOutboundMessage error:`, err.message || err);
    }
  }
}

/**
 * Menjalankan seluruh pembersihan (onShutdown) plugin saat bot dimatikan.
 */
async function runShutdownHooks() {
  for (const plugin of registry.shutdownHooks) {
    try {
      await plugin.onShutdown();
    } catch (err) {
      console.error(`[PLUGIN:${plugin.name}] Hook onShutdown error:`, err.message || err);
    }
  }
}

module.exports = {
  PLUGIN_DIR,
  loadPlugins,
  getPlugins,
  getPluginSummary,
  hasCommand,
  isNoPrefixCommand,
  dispatchCommand,
  runMessageHooks,
  notifyOutboundMessage,
  runShutdownHooks,
};
