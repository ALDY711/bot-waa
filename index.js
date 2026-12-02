// index.js
// Bot WhatsApp pribadi (mode self-bot, jalan di nomor utama kamu sendiri).
// Seluruh fitur & perintah dimuat secara modular dari folder ./plugin/.
// Wajib menggunakan @aldy11/baileys (diverifikasi oleh baileys-guard.js).

const http = require('http');
const {
  baileys,
  baileysMeta,
  createAldyWASocket,
  assertAldyBaileysSocket,
} = require('./baileys-guard');
const {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
} = baileys;
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const QRCode = require('qrcode');
const readline = require('readline');

// Cache pesan untuk menangani retry request (mencegah pesan "menunggu pesan ini")
const msgCache = new Map();
const processedMsgIds = new Set();
const unavailableViewOnceIds = new Set();

const config = require('./config');
const {
  getBodyText,
  formatUptime,
  normalizeCustomPairingCode,
  parsePairingCliArgs,
} = require('./utils');
const { saveChat, cleanOldLogs } = require('./chatlog');
const pluginManager = require('./plugin');

const cliPairing = parsePairingCliArgs(process.argv);
let usePairingCode = cliPairing.usePairingCode;
const cliForceAndroid = process.argv.includes('--android');
const cliForceAndroidBiz = process.argv.includes('--android-business')
  || process.argv.includes('--biz')
  || process.argv.includes('--business');
const cliForceWeb = process.argv.includes('--web');
const startTime = Date.now();
let cachedPairingTarget = null;
let runtimeDeviceModeOverride = null;
let autoBizFallbackAttempted = false;
let autoWebFallbackAttempted = false;

/**
 * Mengembalikan override `browser` HANYA jika pengguna/CLI meminta mode tertentu saat sesi baru.
 * Secara default (return undefined), @aldy11/baileys >= 2.1.0 otomatis memakai:
 * - Android Companion (RVO penuh + Custom Pairing Code) untuk sesi baru
 * - Auto-deteksi WA Business (SMB_Android) / WA Biasa (Android) / Legacy Web untuk sesi tertaut!
 */
function resolveExplicitBrowserOverride(isSessionLinked) {
  if (isSessionLinked) {
    return undefined;
  }

  let requestedMode = runtimeDeviceModeOverride || '';
  if (!requestedMode) {
    if (cliForceAndroidBiz) requestedMode = 'android-business';
    else if (cliForceWeb) requestedMode = 'web';
    else if (cliForceAndroid) requestedMode = 'android';
    else {
      const cfgMode = String(getFreshConfig()?.deviceMode || 'android').trim().toLowerCase();
      if (cfgMode === 'android-business' || cfgMode === 'web') {
        requestedMode = cfgMode;
      }
    }
  }

  if (requestedMode === 'android-business') return Browsers.androidBusiness('14');
  if (requestedMode === 'web') return Browsers.ubuntu('Chrome');
  if (requestedMode === 'android') return Browsers.android('14');
  return undefined;
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

// =============================================
// Health Check Server (agar Railway tidak kill)
// =============================================
const PORT = process.env.PORT || 3001;
http.createServer((req, res) => {
  const uptime = formatUptime((Date.now() - startTime) / 1000);
  const summary = pluginManager.getPluginSummary();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'ok',
    bot: config.botName,
    baileys: `${baileysMeta.name}@${baileysMeta.version}`,
    plugins: summary.pluginCount,
    commands: summary.commandCount,
    uptime,
  }));
}).listen(PORT, () => {
  console.log(`Health check server berjalan di port ${PORT}`);
});

// =============================================
// Bot utama
// =============================================
function getFreshConfig() {
  try {
    const cfgPath = require.resolve('./config');
    delete require.cache[cfgPath];
    return require('./config') || config;
  } catch (_e) {
    return config;
  }
}

function getConfiguredBotNumber() {
  return String(getFreshConfig()?.botNumber || '').trim();
}

function getConfiguredPairingCode() {
  return String(getFreshConfig()?.pairingCode || '').trim();
}

async function resolvePairingTargetOnce() {
  if (cachedPairingTarget) return cachedPairingTarget;

  const defaultNumber = cliPairing.cliNumber
    || String(process.env.BOT_NUMBER || '').trim()
    || getConfiguredBotNumber();
  let rawNumber = defaultNumber;
  if (!rawNumber || cliPairing.askCode) {
    const promptHint = defaultNumber ? ` [Enter = ${defaultNumber}]` : ' (contoh: 628123456789)';
    const inputNumber = (await ask(`Masukkan nomor WhatsApp target${promptHint}: `)).trim();
    rawNumber = inputNumber || defaultNumber;
  }
  const targetPairingNumber = String(rawNumber || '').replace(/[^0-9]/g, '');

  if (!targetPairingNumber || targetPairingNumber.length < 7) {
    console.error('❌ Nomor WhatsApp tidak valid! Gunakan format internasional tanpa +, misal: 6281233959931');
  } else if (targetPairingNumber.startsWith('0')) {
    console.warn(`⚠️ Nomor ${targetPairingNumber} diawali "0". Format WhatsApp pairing wajib kode negara (misal 628..., bukan 08...).`);
  }

  let targetCustomPairingCode = '';
  if (!cliPairing.randomPairing) {
    const defaultCode = cliPairing.cliCode
      || String(process.env.PAIRING_CODE || '').trim()
      || getConfiguredPairingCode();

    let rawCustomCode = defaultCode;
    if (cliPairing.askCode) {
      const codeHint = defaultCode
        ? ` [Enter = ${defaultCode}, ketik "acak" untuk random]`
        : ' (8 huruf/angka, Enter = acak)';
      const inputCode = (await ask(`Masukkan kode pairing kustom${codeHint}: `)).trim();
      if (inputCode.toLowerCase() === 'acak' || inputCode.toLowerCase() === 'random') {
        rawCustomCode = '';
      } else {
        rawCustomCode = inputCode || defaultCode;
      }
    }

    if (rawCustomCode) {
      const parsed = normalizeCustomPairingCode(rawCustomCode);
      if (!parsed.valid) {
        console.error(`❌ ${parsed.error}`);
        console.error('ℹ️ Perbaiki kode pada config.js / CLI `--code=ALDY7111`, atau pakai `--random-pairing` untuk kode acak.');
        process.exit(1);
      }
      targetCustomPairingCode = parsed.code;
      for (const warn of parsed.warnings) {
        console.warn(`⚠️ ${warn}`);
      }
    }
  }

  cachedPairingTarget = { targetPairingNumber, targetCustomPairingCode };
  return cachedPairingTarget;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const isSessionLinked = Boolean(state.creds?.me?.id && state.creds?.account);
  if (!isSessionLinked && (state.creds?.me || state.creds?.pairingCode || state.creds?.registered)) {
    console.log('[PAIRING] Membersihkan sisa sesi pairing sebelumnya yang belum tertaut...');
    state.creds.me = undefined;
    state.creds.pairingCode = undefined;
    state.creds.registered = false;
    await saveCreds();
  }

  const explicitBrowser = resolveExplicitBrowserOverride(isSessionLinked);

  // Selesaikan input nomor & kode pairing kustom SEBELUM membuka WebSocket agar tidak kena timeout QR
  let targetPairingNumber = '';
  let targetCustomPairingCode = '';
  if (usePairingCode && !isSessionLinked) {
    const resolved = await resolvePairingTargetOnce();
    targetPairingNumber = resolved.targetPairingNumber;
    targetCustomPairingCode = resolved.targetCustomPairingCode;
  }

  const { version } = await fetchLatestBaileysVersion();

  const groupMetaCache = new Map();
  const GROUP_META_TTL_MS = 5 * 60 * 1000;
  let activeSock = null;

  const sockConfig = {
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    getMessage: async (key) => {
      return msgCache.get(key.id) || undefined;
    },
    cachedGroupMetadata: async (jid) => {
      const entry = groupMetaCache.get(jid);
      if (entry && Date.now() - entry.ts < GROUP_META_TTL_MS) {
        return entry.data;
      }
      if (!activeSock) return undefined;
      try {
        const data = await activeSock.groupMetadata(jid);
        if (data && Array.isArray(data.participants)) {
          groupMetaCache.set(jid, { data, ts: Date.now() });
          return data;
        }
      } catch (_err) {
        if (entry?.data) return entry.data;
      }
      return undefined;
    },
  };
  if (explicitBrowser) {
    sockConfig.browser = explicitBrowser;
  }

  const sock = createAldyWASocket(sockConfig);
  activeSock = sock;

  const getActiveDeviceMode = () => sock.companionPlatformMode;
  if (!isSessionLinked) {
    const modeNow = getActiveDeviceMode();
    const loginWay = usePairingCode ? 'Pairing Code' : 'Scan QR';
    const modeDesc = modeNow === 'android'
      ? `Android Companion (RVO/View-Once PENUH ✅ — ${loginWay})`
      : modeNow === 'android-business'
        ? `Android Business Companion (RVO/View-Once PENUH ✅ — ${loginWay})`
        : `Web/Chrome (${loginWay})`;
    console.log(`[DEVICE] Mode login sesi baru (bawaan @aldy11/baileys): ${modeDesc}`);
  }

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates || []) {
      if (u?.id) groupMetaCache.delete(u.id);
    }
  });
  sock.ev.on('group-participants.update', (ev) => {
    if (ev?.id) groupMetaCache.delete(ev.id);
  });

  const rememberOutboundMessage = (msgId, message) => {
    if (!msgId) return;
    pluginManager.notifyOutboundMessage(msgId);
    if (message) {
      msgCache.set(msgId, message);
      if (msgCache.size > 1000) {
        const firstKey = msgCache.keys().next().value;
        msgCache.delete(firstKey);
      }
    }
  };

  // Simpan setiap pesan keluar ke msgCache & catat ID bot agar tidak memicu autoreactstc
  const rawSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options = {}) => {
    const res = await rawSendMessage(jid, content, options);
    if (res?.key?.id) {
      rememberOutboundMessage(res.key.id, res.message);
    }
    return res;
  };

  const rawRelayMessage = sock.relayMessage.bind(sock);
  sock.relayMessage = async (jid, message, options = {}) => {
    if (options?.messageId) {
      rememberOutboundMessage(options.messageId, message);
    }
    const res = await rawRelayMessage(jid, message, options);
    const msgId = options.messageId || res;
    rememberOutboundMessage(msgId, message);
    return res;
  };

  // --- Login: QR code (default) atau pairing code (acak / kustom 8 karakter) ---
  let pairingRequested = false;
  let pairingFallbackTimer = null;

  const triggerPairingCode = async () => {
    if (!usePairingCode || isSessionLinked || pairingRequested || !targetPairingNumber) return;
    pairingRequested = true;
    if (pairingFallbackTimer) {
      clearTimeout(pairingFallbackTimer);
      pairingFallbackTimer = null;
    }

    try {
      const isCustom = Boolean(targetCustomPairingCode);
      console.log(
        `\n[PAIRING] Meminta ${isCustom ? `custom pairing code (${targetCustomPairingCode})` : 'pairing code acak'} untuk nomor: ${targetPairingNumber}...`
      );
      const code = isCustom
        ? await sock.requestPairingCode(targetPairingNumber, targetCustomPairingCode)
        : await sock.requestPairingCode(targetPairingNumber);
      const formattedCode = code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
      const activeMode = getActiveDeviceMode();
      const deviceBanner = activeMode === 'android'
        ? 'Android Companion (RVO PENUH ✅)'
        : activeMode === 'android-business'
          ? 'Android Business Companion (RVO PENUH ✅)'
          : 'Web/Chrome';
      console.log(`\n==========================================`);
      console.log(`  Nomor WA target : ${targetPairingNumber}`);
      console.log(`  Mode perangkat  : ${deviceBanner}`);
      console.log(`  Mode pairing    : ${isCustom ? 'CUSTOM PAIRING CODE ✨' : 'ACAK (Default)'}`);
      console.log(`  Kode pairing    : ${formattedCode}`);
      console.log(`==========================================`);
      console.log(`Buka WhatsApp di nomor ${targetPairingNumber} > Perangkat Tertaut > Tautkan dengan nomor telepon`);
      if (activeMode === 'android') {
        console.log('💡 Shortcut: "b" = WA Business | "q" = pindah ke Scan QR | "w" = mode Web (lalu tekan Enter).\n');
      } else if (activeMode === 'android-business') {
        console.log('💡 Shortcut: "a" = WA Biasa | "q" = pindah ke Scan QR | "w" = mode Web (lalu tekan Enter).\n');
      } else {
        console.log('💡 Shortcut: "a" = Android (RVO penuh) | "q" = pindah ke Scan QR (lalu tekan Enter).\n');
      }
    } catch (err) {
      pairingRequested = false;
      const errCode = err?.output?.statusCode || err?.data || '';
      const rawMsg = err?.message || String(err);
      if (Number(err?.data) === 429 || /rate-overlimit/i.test(rawMsg)) {
        console.error('❌ WhatsApp membatasi permintaan pairing sementara (429 rate-overlimit).');
        console.error('💡 Tunggu 5–10 menit sebelum meminta pairing code lagi, atau ketik "q" + Enter untuk mencoba Scan QR.');
      } else {
        console.error(
          `❌ Gagal mendapatkan pairing code${errCode ? ` (kode ${errCode})` : ''}:`,
          rawMsg
        );
      }
    }
  };

  if (usePairingCode && !isSessionLinked && targetPairingNumber) {
    // Fallback jika event qr belum memicu dalam 4 detik
    pairingFallbackTimer = setTimeout(() => {
      triggerPairingCode();
    }, 4000);
  }

  // --- Shortcut pindah mode perangkat (WA Biasa <-> WA Business <-> Web) saat menunggu pairing/QR ---
  let qrSwitchListener = null;
  let manualSwitchInProgress = false;
  const detachQrSwitchListener = () => {
    if (qrSwitchListener) {
      rl.off('line', qrSwitchListener);
      qrSwitchListener = null;
    }
  };
  if (!isSessionLinked) {
    qrSwitchListener = (line) => {
      const key = String(line || '').trim().toLowerCase();
      const activeMode = getActiveDeviceMode();
      if (key === 'b' && activeMode !== 'android-business') {
        manualSwitchInProgress = true;
        runtimeDeviceModeOverride = 'android-business';
        detachQrSwitchListener();
        console.log('\n🔄 Beralih otomatis ke mode *WhatsApp Business (SMB_Android)*...\n');
        try { sock.end(undefined); } catch (_e) {}
        setTimeout(() => startBot(), 500);
      } else if (key === 'a' && activeMode !== 'android') {
        manualSwitchInProgress = true;
        runtimeDeviceModeOverride = 'android';
        detachQrSwitchListener();
        console.log('\n🔄 Beralih otomatis ke mode *WhatsApp Biasa (Android)*...\n');
        try { sock.end(undefined); } catch (_e) {}
        setTimeout(() => startBot(), 500);
      } else if (key === 'w' && activeMode !== 'web') {
        manualSwitchInProgress = true;
        runtimeDeviceModeOverride = 'web';
        detachQrSwitchListener();
        console.log('\n🔄 Beralih ke mode *Web/Chrome*...\n');
        try { sock.end(undefined); } catch (_e) {}
        setTimeout(() => startBot(), 500);
      } else if (key === 'q' && usePairingCode) {
        manualSwitchInProgress = true;
        usePairingCode = false;
        detachQrSwitchListener();
        console.log('\n🔄 Beralih ke mode *Scan QR Code*...\n');
        try { sock.end(undefined); } catch (_e) {}
        setTimeout(() => startBot(), 500);
      } else if (key === 'p' && !usePairingCode) {
        manualSwitchInProgress = true;
        usePairingCode = true;
        detachQrSwitchListener();
        console.log('\n🔄 Beralih ke mode *Pairing Code*...\n');
        try { sock.end(undefined); } catch (_e) {}
        setTimeout(() => startBot(), 500);
      }
    };
    rl.on('line', qrSwitchListener);
  }

  const initialDeviceMode = getActiveDeviceMode();
  let lastPairingDiagnostics = null;
  let reachedOpen = false;

  const clearUnfinishedPairingCreds = async () => {
    state.creds.me = undefined;
    state.creds.account = undefined;
    state.creds.registered = false;
    state.creds.registeredPlatformMode = undefined;
    state.creds.platform = undefined;
    state.creds.pairingCode = undefined;
    state.creds.signalIdentities = [];
    await saveCreds();
  };

  // --- Connection events ---
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr, pairingDiagnostics } = update;
    if (pairingDiagnostics) {
      lastPairingDiagnostics = pairingDiagnostics;
    }
    const activeMode = getActiveDeviceMode();

    if (qr) {
      if (usePairingCode && !isSessionLinked) {
        triggerPairingCode();
      } else if (!usePairingCode) {
        const qrTitle = activeMode === 'android-business'
          ? 'WhatsApp Business (Android Business Companion)'
          : activeMode === 'android'
            ? 'WhatsApp Biasa (Android Companion)'
            : 'WhatsApp Web';
        console.log(`\nScan QR code ini dengan ${qrTitle} (Perangkat Tertaut > Tautkan Perangkat):\n`);
        console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
        if (activeMode === 'android') {
          console.log('💡 Shortcut: "p" = pindah ke Pairing Code | "b" = QR WA Business | "w" = mode Web (lalu tekan Enter).\n');
        } else if (activeMode === 'android-business') {
          console.log('💡 Shortcut: "p" = pindah ke Pairing Code | "a" = QR WA Biasa | "w" = mode Web (lalu tekan Enter).\n');
        } else {
          console.log('💡 Shortcut: "p" = pindah ke Pairing Code | "a" = Android (RVO penuh) (lalu tekan Enter).\n');
        }
      }
    }

    if (connection === 'close') {
      detachQrSwitchListener();
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer);
        pairingFallbackTimer = null;
      }
      if (manualSwitchInProgress) {
        return;
      }
      const boomErr = lastDisconnect?.error ? new Boom(lastDisconnect.error) : null;
      const statusCode = boomErr?.output?.statusCode;
      const reasonText = lastDisconnect?.error?.message || 'unknown';
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      const isPairingRejected516 = statusCode === (DisconnectReason.pairingRejected || 516);
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      const diag = boomErr?.data?.pairingDiagnostics || lastPairingDiagnostics;

      // Penanganan khusus Stream Error 516 (pairing ditolak server — sering pada WA Business):
      // Bersihkan sisa creds setengah matang agar TIDAK berujung loop 401!
      if (isPairingRejected516 && (!isSessionLinked || !reachedOpen)) {
        await clearUnfinishedPairingCreds();

        if (initialDeviceMode === 'android' && !autoBizFallbackAttempted) {
          autoBizFallbackAttempted = true;
          runtimeDeviceModeOverride = 'android-business';
          console.log('\n⚠️ Server WA menolak penautan dengan kode 516 (mode ANDROID biasa tidak cocok untuk WhatsApp Business).');
          console.log('🔄 Sesi gagal dibersihkan otomatis — beralih ke mode WhatsApp Business (SMB_Android + webInfo, RVO penuh ✅)...\n');
          setTimeout(() => startBot(), 2000);
          return;
        }

        if (initialDeviceMode === 'android-business' && !autoWebFallbackAttempted) {
          autoWebFallbackAttempted = true;
          runtimeDeviceModeOverride = 'web';
          if (diag?.hasEncryptionMetadata) {
            console.log('\n⚠️ Server WA mengirim <encryption-metadata> + kode 516 pada akun WA Business ini (pembatasan server WA Business / Baileys #2935).');
          } else {
            console.log('\n⚠️ Mode Android Business juga mendapat kode 516 dari server WhatsApp.');
          }
          console.log('🔄 Sesi gagal dibersihkan otomatis — mencoba 1x fallback ke mode Web/Chrome...\n');
          setTimeout(() => startBot(), 2000);
          return;
        }

        console.error('\n❌ Penautan tetap ditolak server WhatsApp dengan kode 516.');
        if (diag?.hasEncryptionMetadata) {
          console.error('📌 Terdeteksi blok <encryption-metadata> pada pair-success (pembatasan A/B server WhatsApp Business Android — lihat WhiskeySockets/Baileys #2935).');
        }
        console.error('🛑 Reconnect dihentikan agar nomor WhatsApp Business tidak terkena rate-limit (429) atau ghost state.');
        console.error('💡 Solusi: tunggu 10–15 menit, coba login dengan Scan QR (`npm run biz:qr`), atau gunakan akun WhatsApp Biasa untuk RVO penuh.\n');
        return;
      }

      // Auto-fallback: jika login mode Android ditolak saat belum tertaut (QR maupun Pairing), otomatis coba WA Business
      if (!isSessionLinked && !isRestartRequired && initialDeviceMode === 'android' && !autoBizFallbackAttempted) {
        autoBizFallbackAttempted = true;
        runtimeDeviceModeOverride = 'android-business';
        await clearUnfinishedPairingCreds();
        console.log(`🔄 Penautan mode Android Biasa terputus (${statusCode || reasonText}) — otomatis mencoba mode Android Business (WA Business)...`);
        setTimeout(() => startBot(), 1500);
        return;
      }

      if (isRestartRequired) {
        // @aldy11/baileys >= 2.1.0 otomatis menyimpan registeredPlatformMode ke session/creds.json
        console.log('✅ Pairing diterima WhatsApp! Menyambung ulang untuk menyelesaikan login...');
        setTimeout(() => startBot(), 1000);
      } else {
        console.log(
          `Koneksi terputus (kode: ${statusCode || 'unknown'} — ${reasonText}).`,
          shouldReconnect ? 'Menyambung ulang dalam 3 detik...' : 'Logout — hapus folder session lalu jalankan ulang.'
        );
        if (shouldReconnect) {
          setTimeout(() => startBot(), 3000);
        }
      }
    } else if (connection === 'open') {
      reachedOpen = true;
      detachQrSwitchListener();
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer);
        pairingFallbackTimer = null;
      }
      runtimeDeviceModeOverride = null;
      autoBizFallbackAttempted = false;
      autoWebFallbackAttempted = false;

      const finalMode = getActiveDeviceMode();
      const summary = pluginManager.getPluginSummary();
      const deviceLabel = finalMode === 'android'
        ? 'Android Companion (RVO PENUH ✅)'
        : finalMode === 'android-business'
          ? 'Android Business Companion (RVO PENUH ✅)'
          : 'Web/Chrome (View-Once dibatasi server WA ⚠️)';
      console.log(`\n${config.botName} berhasil terhubung ke WhatsApp!`);
      console.log(`Engine Baileys : ${baileysMeta.name} v${baileysMeta.version} (terverifikasi ✅)`);
      console.log(`Mode Perangkat : ${deviceLabel}`);
      console.log(`Plugin Aktif   : ${summary.pluginCount} plugin (${summary.commandCount} perintah) dari ./plugin/`);
      console.log(`Ketik command di chat "Chat Diri Sendiri", contoh: ${config.prefix}menu`);
      console.log(`RVO (Anti View Once): ${config.rvoEnabled ? 'AKTIF ✅' : 'NONAKTIF ❌'}`);
      if (!sock.isViewOnceSupported) {
        console.log(`💡 Tips RVO: Sesi ini tertaut sebagai Web/Chrome. Untuk membuka penuh View-Once, hapus folder session/ lalu jalankan "npm run pairing" atau "npm run login:rvo".`);
      }
      console.log('');

      // Bersihkan log chat yang lebih tua dari 7 hari
      cleanOldLogs(7);
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // --- Message handler ---
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of (messages || [])) {
      try {
        if (!msg) continue;
        const msgKeys = msg.message && typeof msg.message === 'object'
          ? Object.keys(msg.message).filter((k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage')
          : [];
        const hasRealMessage = msgKeys.length > 0;

        if (!hasRealMessage) {
          if (msg?.key?.isViewOnce && msg?.key?.id) {
            unavailableViewOnceIds.add(msg.key.id);
            if (unavailableViewOnceIds.size > 500) {
              const firstId = unavailableViewOnceIds.values().next().value;
              unavailableViewOnceIds.delete(firstId);
            }
          }
          continue;
        }

        // Selalu simpan pesan asli ke msgCache (termasuk type === 'append' dari offline catch-up / PDO resend)
        if (msg.key?.id) {
          msgCache.set(msg.key.id, msg.message);
          if (msgCache.size > 1000) {
            const firstKey = msgCache.keys().next().value;
            msgCache.delete(firstKey);
          }
        }

        const sharedContext = {
          msgCache,
          unavailableViewOnceIds,
          sessionDeviceMode: getActiveDeviceMode(),
          startTime,
        };

        // Pada event 'append' (history/catch-up), tetap jalankan auto-capture RVO tanpa mengeksekusi command lama
        if (type !== 'notify') {
          if (config.rvoEnabled && typeof sock.extractViewOnce === 'function') {
            const extracted = sock.extractViewOnce(msg);
            if (extracted && extracted.isViewOnce && extracted.hasDownloadableMedia) {
              void pluginManager.runMessageHooks({
                sock,
                msg,
                senderIsOwner: Boolean(msg.key?.fromMe),
                isCommand: true, // cegah autoreactstc pada pesan lama
                context: sharedContext,
              }).catch(() => {});
            }
          }
          continue;
        }

        if (msg.key?.id) {
          if (processedMsgIds.has(msg.key.id)) continue;
          processedMsgIds.add(msg.key.id);
          if (processedMsgIds.size > 2000) {
            const first = processedMsgIds.values().next().value;
            processedMsgIds.delete(first);
          }
        }

        const senderJid = msg.key.remoteJid;
        const isGroup = senderJid?.endsWith('@g.us');
        const participant = isGroup ? (msg.key.participant || senderJid) : senderJid;

        // === ANTI-DELETE LISTENER (Fitur Eksklusif @aldy11/baileys) ===
        if (typeof sock.isRevokeMessage === 'function' && sock.isRevokeMessage(msg)) {
          const revokeInfo = sock.extractRevokeInfo(msg);
          console.log(`⚠️ [ANTI-DELETE] Pesan ditarik oleh: ${participant?.split('@')[0] || 'pengirim'} (ID: ${revokeInfo?.targetKey?.id})`);
        }

        // === CATAT RIWAYAT CHAT ===
        try {
          const SKIP_KEYS = ['messageContextInfo', 'senderKeyDistributionMessage', 'protocolMessage'];
          const msgType = Object.keys(msg.message).find((k) => !SKIP_KEYS.includes(k)) || 'unknown';
          const MEDIA_TYPES = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker', documentMessage: 'document' };
          const chatType = MEDIA_TYPES[msgType] || 'text';
          const bodyText = getBodyText(msg);

          saveChat({
            from: msg.key.fromMe ? 'Saya' : (participant?.split('@')[0] || 'unknown'),
            to: msg.key.fromMe ? (senderJid?.split('@')[0] || 'unknown') : 'Saya',
            type: chatType,
            body: bodyText || (chatType !== 'text' ? `[${chatType}]` : ''),
            chatJid: senderJid,
            fromMe: msg.key.fromMe || false,
          });

          // --- PRINT CHAT KE TERMINAL (CMD) ---
          const senderName = msg.key.fromMe ? 'SAYA' : (participant?.split('@')[0] || 'unknown');
          const textToPrint = bodyText || (chatType !== 'text' ? `[${chatType}]` : '');
          console.log(`[CHAT] ${senderName}: ${textToPrint}`);
        } catch (logErr) {
          console.error('Error saat mencatat chat:', logErr);
        }

        // === FILTER UTAMA (mode self-bot) ===
        // Hanya proses pesan dari akun yang sedang login pada sesi ini (otomatis dari sock.user, bukan config.botNumber)
        const ownAccountUsers = [sock.user?.id, sock.user?.lid]
          .filter(Boolean)
          .map((j) => String(j).split('@')[0].split(':')[0]);
        const rawSenderJid = isGroup ? (msg.key.participantLid || participant) : (msg.key.fromMe ? sock.user?.id : '');
        const senderUser = rawSenderJid ? String(rawSenderJid).split('@')[0].split(':')[0] : '';
        const senderIsOwner = Boolean(
          msg.key.fromMe ||
          (isGroup && senderUser && ownAccountUsers.includes(senderUser))
        );

        // Parse body & deteksi command lebih awal agar autoreactstc tidak mereaksi perintah bot
        const body = getBodyText(msg);
        const isEvalCmd = body.startsWith('=> ') || body.startsWith('> ');
        const isWithPrefix = body.startsWith(config.prefix);
        const cleanBody = isWithPrefix ? body.slice(config.prefix.length).trim() : body.trim();
        const [rawCmd, ...args] = cleanBody.split(/\s+/);
        const cmd = (rawCmd || '').toLowerCase();
        const isAllowedNoPrefix = pluginManager.isNoPrefixCommand(cmd);
        const isCommandMsg = Boolean(senderIsOwner && (isEvalCmd || isWithPrefix || isAllowedNoPrefix));

        // Jalankan hook latar belakang seluruh plugin (auto-capture RVO, auto-add / auto-react stiker) secara non-blocking
        void pluginManager.runMessageHooks({
          sock,
          msg,
          senderIsOwner,
          isCommand: isCommandMsg,
          context: sharedContext,
        }).catch((hookErr) => {
          if (hookErr && hookErr.code === 'ALDY_BAILEYS_REQUIRED') {
            console.error('FATAL:', hookErr.message);
            throw hookErr;
          }
          console.error('[PLUGIN] Hook error:', hookErr.message || hookErr);
        });

        if (!senderIsOwner) continue;

        // --- Fitur Eval JS (Eksekusi Kode JavaScript) ---
        if (isEvalCmd) {
          assertAldyBaileysSocket(sock, 'eval');
          try {
            const code = body.replace(/^(=>|>)\s*/, '');
            let evaled = await eval(`(async () => { ${code} })()`);
            if (typeof evaled !== 'string') evaled = require('util').inspect(evaled, { depth: 2 });
            await sock.sendMessage(senderJid, { text: evaled }, { quoted: msg });
          } catch (err) {
            await sock.sendMessage(senderJid, { text: String(err) }, { quoted: msg });
          }
          continue;
        }

        const text = args.join(' ');
        const jid = msg.key.remoteJid;

        // Izinkan command tanpa prefix jika terdaftar sebagai noPrefixCommands di plugin (mis. tombol menu)
        if (!isWithPrefix && !isAllowedNoPrefix) continue;

        // === PLUGIN COMMAND ROUTER ===
        assertAldyBaileysSocket(sock, cmd);
        if (pluginManager.hasCommand(cmd)) {
          console.log(`[BOT-EXEC] Menjalankan perintah: "${cmd}" untuk tujuan: ${jid}`);
          await pluginManager.dispatchCommand(cmd, {
            sock,
            msg,
            jid,
            cmd,
            text,
            args,
            context: sharedContext,
          });
        }
      } catch (err) {
        if (err && err.code === 'ALDY_BAILEYS_REQUIRED') {
          console.error('FATAL:', err.message);
          throw err;
        }
        console.error('Error saat proses pesan:', err);
      }
    }
  });
}

// =============================================
// Global error handlers & shutdown
// =============================================
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('SIGINT', async () => {
  console.log('\nMenutup bot...');
  await pluginManager.runShutdownHooks();
  process.exit(0);
});

startBot();
