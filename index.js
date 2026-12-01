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
const usePairingCode = cliPairing.usePairingCode;
const startTime = Date.now();
let cachedPairingTarget = null;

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

  const sock = createAldyWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: true,
    syncFullHistory: false,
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
  });
  activeSock = sock;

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
      console.log(`\n==========================================`);
      console.log(`  Nomor WA target : ${targetPairingNumber}`);
      console.log(`  Mode pairing    : ${isCustom ? 'CUSTOM PAIRING CODE ✨' : 'ACAK (Default)'}`);
      console.log(`  Kode pairing    : ${formattedCode}`);
      console.log(`==========================================`);
      console.log(`Buka WhatsApp di nomor ${targetPairingNumber} > Perangkat Tertaut > Tautkan dengan nomor telepon\n`);
    } catch (err) {
      pairingRequested = false;
      const errCode = err?.output?.statusCode || err?.data || '';
      console.error(
        `❌ Gagal mendapatkan pairing code${errCode ? ` (kode ${errCode})` : ''}:`,
        err?.message || err
      );
    }
  };

  if (usePairingCode && !isSessionLinked && targetPairingNumber) {
    // Fallback jika event qr belum memicu dalam 4 detik
    pairingFallbackTimer = setTimeout(() => {
      triggerPairingCode();
    }, 4000);
  }

  // --- Connection events ---
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (usePairingCode && !isSessionLinked) {
        triggerPairingCode();
      } else if (!usePairingCode) {
        console.log('\nScan QR code ini dengan WhatsApp (Perangkat Tertaut > Tautkan Perangkat):\n');
        console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
      }
    }

    if (connection === 'close') {
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer);
        pairingFallbackTimer = null;
      }
      const boomErr = lastDisconnect?.error ? new Boom(lastDisconnect.error) : null;
      const statusCode = boomErr?.output?.statusCode;
      const reasonText = lastDisconnect?.error?.message || 'unknown';
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (isRestartRequired) {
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
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer);
        pairingFallbackTimer = null;
      }
      const summary = pluginManager.getPluginSummary();
      console.log(`\n${config.botName} berhasil terhubung ke WhatsApp!`);
      console.log(`Engine Baileys : ${baileysMeta.name} v${baileysMeta.version} (terverifikasi ✅)`);
      console.log(`Plugin Aktif   : ${summary.pluginCount} plugin (${summary.commandCount} perintah) dari ./plugin/`);
      console.log(`Ketik command di chat "Chat Diri Sendiri", contoh: ${config.prefix}menu`);
      console.log(`RVO (Anti View Once): ${config.rvoEnabled ? 'AKTIF ✅' : 'NONAKTIF ❌'}\n`);

      // Bersihkan log chat yang lebih tua dari 7 hari
      cleanOldLogs(7);
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // --- Message handler ---
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if (type !== 'notify') return;
      const msg = messages[0];
      if (!msg?.message) {
        if (msg?.key?.isViewOnce && msg?.key?.id) {
          unavailableViewOnceIds.add(msg.key.id);
          if (unavailableViewOnceIds.size > 500) {
            const firstId = unavailableViewOnceIds.values().next().value;
            unavailableViewOnceIds.delete(firstId);
          }
        }
        return;
      }
      if (msg.key?.id) {
        if (processedMsgIds.has(msg.key.id)) return;
        processedMsgIds.add(msg.key.id);
        if (processedMsgIds.size > 2000) {
          const first = processedMsgIds.values().next().value;
          processedMsgIds.delete(first);
        }
      }

      // Simpan pesan ke cache agar bisa di-retry otomatis jika diminta WhatsApp
      if (msg.key?.id) {
        msgCache.set(msg.key.id, msg.message);
        if (msgCache.size > 1000) {
          const firstKey = msgCache.keys().next().value;
          msgCache.delete(firstKey);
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

      const sharedContext = {
        msgCache,
        unavailableViewOnceIds,
        startTime,
      };

      // Jalankan hook latar belakang seluruh plugin (mis. auto-add / auto-react stiker) secara non-blocking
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

      if (!senderIsOwner) return;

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
        return;
      }

      const text = args.join(' ');
      const jid = msg.key.remoteJid;

      // Izinkan command tanpa prefix jika terdaftar sebagai noPrefixCommands di plugin (mis. tombol menu)
      if (!isWithPrefix && !isAllowedNoPrefix) return;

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
