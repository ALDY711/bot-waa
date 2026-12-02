// baileys-guard.js
// Penjaga wajib runtime: memastikan SELURUH fitur bot WhatsApp ini hanya berjalan
// menggunakan package resmi @aldy11/baileys. Jika diganti ke Baileys lain atau
// socket bukan berasal dari @aldy11/baileys, seluruh fitur langsung melempar Error.

const fs = require('fs');
const path = require('path');

const REQUIRED_PACKAGE_NAME = '@aldy11/baileys';
const REQUIRED_AUTHOR = 'aldy11';
const MIN_REQUIRED_VERSION = '2.1.3';
const FORBIDDEN_BAILEYS_PACKAGES = [
  '@whiskeysockets/baileys',
  '@adiwajshing/baileys',
  'baileys',
  'aldy-baileys',
];

const REQUIRED_MODULE_EXPORTS = [
  // Core Baileys
  'makeWASocket',
  'useMultiFileAuthState',
  'fetchLatestBaileysVersion',
  'DisconnectReason',
  'jidNormalizedUser',
  'Browsers',
  'prepareWAMessageMedia',
  'generateWAMessageFromContent',
  'generateWAMessageContent',
  'downloadContentFromMessage',
  'downloadMediaMessage',
  'normalizeMessageContent',
  'getContentType',
  'toNumber',
  'proto',
  // API Eksklusif @aldy11/baileys
  'printAldyBanner',
  'renderAldyBanner',
  'resolvePairingBrowser',
  'resolveEffectiveBrowser',
  'normalizePairingCode',
  'formatPairingCode',
  'extractViewOnce',
  'downloadViewOnce',
  'sendGhostMention',
  'tagAll',
  'sendFakeQuote',
  'cleanForward',
  'sendVoiceNote',
  'sendStatus',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'deleteForEveryone',
  'isRevokeMessage',
  'extractRevokeInfo',
  'sendInteractiveMenu',
];

const REQUIRED_SOCKET_METHODS = [
  'sendMessage',
  'relayMessage',
  'getCompanionPlatformMode',
  'getEffectiveBrowser',
  'extractViewOnce',
  'downloadViewOnce',
  'sendGhostMention',
  'tagAll',
  'sendFakeQuote',
  'cleanForward',
  'sendVoiceNote',
  'sendStatus',
  'editMessage',
  'pinMessage',
  'unpinMessage',
  'deleteForEveryone',
  'isRevokeMessage',
  'extractRevokeInfo',
  'sendInteractiveMenu',
];

class AldyBaileysRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AldyBaileysRequiredError';
    this.code = 'ALDY_BAILEYS_REQUIRED';
  }
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) {
      return (pa[i] || 0) - (pb[i] || 0);
    }
  }
  return 0;
}

function assertProjectUsesAldyBaileys(projectRoot = __dirname) {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] File package.json tidak ditemukan di ${projectRoot}. Bot ini wajib memakai ${REQUIRED_PACKAGE_NAME}.`
    );
  }

  let projectPkg;
  try {
    projectPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Gagal membaca package.json proyek: ${err.message}`
    );
  }

  const allDeps = {
    ...(projectPkg.dependencies || {}),
    ...(projectPkg.devDependencies || {}),
    ...(projectPkg.optionalDependencies || {}),
  };

  for (const forbidden of FORBIDDEN_BAILEYS_PACKAGES) {
    if (Object.prototype.hasOwnProperty.call(allDeps, forbidden)) {
      throw new AldyBaileysRequiredError(
        `[BAILEYS-GUARD] Package Baileys tidak diizinkan terdeteksi di package.json: "${forbidden}". Hapus dan gunakan HANYA "${REQUIRED_PACKAGE_NAME}".`
      );
    }
  }

  const declaredSpec = projectPkg.dependencies && projectPkg.dependencies[REQUIRED_PACKAGE_NAME];
  if (!declaredSpec) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] "${REQUIRED_PACKAGE_NAME}" tidak terdaftar di dependencies package.json! Bot ini hanya dapat berjalan dengan "${REQUIRED_PACKAGE_NAME}".`
    );
  }

  const specStr = String(declaredSpec).trim().toLowerCase();
  if (specStr.startsWith('npm:') && !specStr.startsWith(`npm:${REQUIRED_PACKAGE_NAME}`)) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Alias package tidak sah pada "${REQUIRED_PACKAGE_NAME}": "${declaredSpec}". Wajib memakai package asli "${REQUIRED_PACKAGE_NAME}".`
    );
  }

  return projectPkg;
}

function loadVerifiedAldyBaileys() {
  assertProjectUsesAldyBaileys(__dirname);

  let pkgJsonPath;
  let pkgMeta;
  let entryPath;
  let baileysModule;

  try {
    pkgJsonPath = require.resolve(`${REQUIRED_PACKAGE_NAME}/package.json`);
    pkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    entryPath = require.resolve(REQUIRED_PACKAGE_NAME);
    baileysModule = require(REQUIRED_PACKAGE_NAME);
  } catch (err) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Gagal memuat "${REQUIRED_PACKAGE_NAME}": ${err.message}. Jalankan "npm install ${REQUIRED_PACKAGE_NAME}@latest".`
    );
  }

  if (pkgMeta.name !== REQUIRED_PACKAGE_NAME) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Identitas package tidak cocok: ditemukan "${pkgMeta.name}", wajib "${REQUIRED_PACKAGE_NAME}".`
    );
  }

  const rawAuthor = typeof pkgMeta.author === 'string'
    ? pkgMeta.author
    : (pkgMeta.author && pkgMeta.author.name) || '';
  if (rawAuthor.trim().toLowerCase() !== REQUIRED_AUTHOR) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Author package tidak valid ("${rawAuthor || 'kosong'}"). Wajib package resmi dari "${REQUIRED_AUTHOR}" (${REQUIRED_PACKAGE_NAME}).`
    );
  }

  if (compareSemver(pkgMeta.version, MIN_REQUIRED_VERSION) < 0) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Versi ${REQUIRED_PACKAGE_NAME} (${pkgMeta.version}) terlalu lama. Wajib minimal v${MIN_REQUIRED_VERSION} (jalankan "npm install ${REQUIRED_PACKAGE_NAME}@latest").`
    );
  }

  const pkgDir = path.dirname(pkgJsonPath);
  if (!entryPath.startsWith(pkgDir + path.sep)) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Path resolusi "${entryPath}" tidak berasal dari paket resmi ${REQUIRED_PACKAGE_NAME}.`
    );
  }

  const missingExports = REQUIRED_MODULE_EXPORTS.filter(
    (key) => baileysModule[key] === undefined
  );
  if (missingExports.length > 0) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Paket Baileys tidak memiliki API eksklusif ${REQUIRED_PACKAGE_NAME}: ${missingExports.join(', ')}.`
    );
  }

  return {
    baileys: baileysModule,
    meta: Object.freeze({
      name: pkgMeta.name,
      version: pkgMeta.version,
      author: rawAuthor.trim(),
      entryPath,
      pkgDir,
    }),
  };
}

const verified = loadVerifiedAldyBaileys();

/**
 * Validasi runtime pada setiap fitur bot: melempar AldyBaileysRequiredError
 * jika socket bukan instance sah dari @aldy11/baileys.
 */
function assertAldyBaileysSocket(sock, featureName = 'unknown') {
  assertProjectUsesAldyBaileys(__dirname);

  if (!sock || typeof sock !== 'object') {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Fitur "${featureName}" membutuhkan instance socket sah dari ${REQUIRED_PACKAGE_NAME}.`
    );
  }

  const missingMethods = REQUIRED_SOCKET_METHODS.filter(
    (method) => typeof sock[method] !== 'function'
  );
  if (missingMethods.length > 0) {
    throw new AldyBaileysRequiredError(
      `[BAILEYS-GUARD] Fitur "${featureName}" DITOLAK! Socket bukan dari ${REQUIRED_PACKAGE_NAME} (method eksklusif hilang: ${missingMethods.join(', ')}). Wajib gunakan ${REQUIRED_PACKAGE_NAME} >= v${MIN_REQUIRED_VERSION}.`
    );
  }

  return sock;
}

/**
 * Wrapper pembuat socket yang langsung memverifikasi keaslian instance @aldy11/baileys.
 */
function createAldyWASocket(socketConfig) {
  assertProjectUsesAldyBaileys(__dirname);
  const sock = verified.baileys.makeWASocket(socketConfig);
  return assertAldyBaileysSocket(sock, 'makeWASocket');
}

module.exports = {
  REQUIRED_PACKAGE_NAME,
  REQUIRED_AUTHOR,
  MIN_REQUIRED_VERSION,
  REQUIRED_MODULE_EXPORTS,
  REQUIRED_SOCKET_METHODS,
  AldyBaileysRequiredError,
  baileys: verified.baileys,
  baileysMeta: verified.meta,
  assertProjectUsesAldyBaileys,
  assertAldyBaileysSocket,
  createAldyWASocket,
};
