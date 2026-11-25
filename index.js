// index.js
// Bot WhatsApp pribadi (mode self-bot, jalan di nomor utama kamu sendiri).
// Bot HANYA memproses command yang KAMU ketik sendiri di chat "Chat Diri Sendiri".
// Pesan dari orang lain maupun dari grup tidak pernah diproses sebagai command,
// kecuali fitur RVO yang berjalan otomatis di background.

const fs = require('fs');
const http = require('http');
const sharp = require('sharp');
const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  jidNormalizedUser,
  Browsers,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const QRCode = require('qrcode');
const readline = require('readline');

// Cache pesan untuk menangani retry request (mencegah pesan "menunggu pesan ini")
const msgCache = new Map();
const processedMsgIds = new Set();

const config = require('./config');
const { handleGet, handleSsweb, closeBrowser } = require('./commands');
const { handleTiktok } = require('./downloader');
const { handleStatusHD } = require('./status');
const { handleRVO } = require('./rvo');
const { handleSticker, handleToImg } = require('./sticker');
const { handleAddCatalog, handleGetCatalog } = require('./catalog');
const { getBodyText, formatUptime } = require('./utils');
const { saveChat, getHistory, formatHistory, cleanOldLogs } = require('./chatlog');
const { handleGuitarHero } = require('./guitarhero');
const {
  handleTagAll,
  handleGhostTag,
  handleFakeQuote,
  handleCleanForward,
  handleVoiceNote,
  handleEdit,
  handlePin,
  handleUnpin,
  handleDelete,
} = require('./power-commands');
const {
  handleAddStc,
  handleDelStc,
  handleClearStc,
  handleListStc,
  handleReactStc,
  handleSetReactStc,
  handleStopReactStc,
  handleAutoAddStcToggle,
  handleAutoReactStcToggle,
  markBotOutboundId,
  processAutoStickerHooks,
} = require('./react-sticker');
const {
  handleSetAudioSticker,
  handleAudioSticker,
} = require('./audio-sticker');

const usePairingCode = process.argv.includes('--pairing-code');
const startTime = Date.now();
let cachedMenuThumb = null;

/**
 * Format durasi detik ala aldy.js (contoh: "1h 12m 5s").
 */
function formatRuntimeAldy(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${d ? `${d}d ` : ''}${h ? `${h}h ` : ''}${m ? `${m}m ` : ''}${s}s`.trim();
}

/**
 * Memuat & me-resize thumbnail menu 300x300 JPEG seperti di aldy.js.
 */
async function getMenuThumbBuffer() {
  if (cachedMenuThumb) return cachedMenuThumb;
  const candidates = [
    config.menuImage,
    './assets/thumb_aldy.jpg',
    './assets/banner.jpg',
  ].filter(Boolean);
  const found = candidates.find((filePath) => fs.existsSync(filePath));
  if (!found) return null;
  cachedMenuThumb = await sharp(found)
    .resize(300, 300)
    .jpeg({ quality: 80 })
    .toBuffer();
  return cachedMenuThumb;
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

// =============================================
// Health Check Server (agar Railway tidak kill)
// =============================================
const PORT = process.env.PORT || 3001;
http.createServer((req, res) => {
  const uptime = formatUptime((Date.now() - startTime) / 1000);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'ok',
    bot: config.botName,
    uptime,
  }));
}).listen(PORT, () => {
  console.log(`Health check server berjalan di port ${PORT}`);
});



// =============================================
// Bot utama
// =============================================
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const groupMetaCache = new Map();
  const GROUP_META_TTL_MS = 5 * 60 * 1000;
  let activeSock = null;

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.windows('Desktop'),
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
      } catch (err) {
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
    markBotOutboundId(msgId);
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

  // --- Login: QR code (default) atau pairing code ---
  if (usePairingCode && !sock.authState.creds.registered) {
    const phoneNumber = config.botNumber
      ? config.botNumber
      : (await ask('Masukkan nomor WhatsApp kamu (contoh: 628123456789): ')).trim();

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber.replace(/[^0-9]/g, ''));
        console.log(`\n==========================================`);
        console.log(`  Kode pairing kamu: ${code}`);
        console.log(`==========================================`);
        console.log('Buka WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon\n');
      } catch (err) {
        console.error('Gagal mendapatkan pairing code:', err.message || err);
      }
    }, 4000);
  }

  // --- Connection events ---
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !usePairingCode) {
      console.log('\nScan QR code ini dengan WhatsApp (Perangkat Tertaut > Tautkan Perangkat):\n');
      console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
    }

    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(
        'Koneksi terputus.',
        shouldReconnect ? 'Menyambung ulang dalam 3 detik...' : 'Logout — hapus folder session lalu jalankan ulang.'
      );
      if (shouldReconnect) {
        // Delay sebelum reconnect untuk menghindari spam
        setTimeout(() => startBot(), 3000);
      }
    } else if (connection === 'open') {
      console.log(`\n${config.botName} berhasil terhubung ke WhatsApp!`);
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
      if (!msg?.message) return;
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

      // === ANTI-DELETE LISTENER (Fitur Eksklusif Custom Baileys) ===
      if (typeof sock.isRevokeMessage === 'function' && sock.isRevokeMessage(msg)) {
        const revokeInfo = sock.extractRevokeInfo(msg);
        console.log(`⚠️ [ANTI-DELETE] Pesan ditarik oleh: ${participant?.split('@')[0] || 'pengirim'} (ID: ${revokeInfo?.targetKey?.id})`);
      }

      // === CATAT RIWAYAT CHAT ===
      try {
        const SKIP_KEYS = ['messageContextInfo', 'senderKeyDistributionMessage', 'protocolMessage', 'senderKeyDistributionMessage'];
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
        // Jangan sampai error logging menghentikan bot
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
      const ALLOWED_NO_PREFIX = ['ping', 'sc', 'script', 'getsc', 'allmenu', 'menu', 'help', 'owner', 'reactstcmenu', 'bypassmenu', 'toolsmenu'];
      const isEvalCmd = body.startsWith('=> ') || body.startsWith('> ');
      const isWithPrefix = body.startsWith(config.prefix);
      const cleanBody = isWithPrefix ? body.slice(config.prefix.length).trim() : body.trim();
      const [rawCmd, ...args] = cleanBody.split(/\s+/);
      const cmd = rawCmd.toLowerCase();
      const isCommandMsg = Boolean(senderIsOwner && (isEvalCmd || isWithPrefix || ALLOWED_NO_PREFIX.includes(cmd)));

      // Jalankan auto-add / auto-react stiker (jika diaktifkan) tanpa memblokir alur utama
      void processAutoStickerHooks(sock, msg, senderIsOwner, { isCommand: isCommandMsg }).catch((hookErr) => {
        console.error('[REACT-STC] Hook error:', hookErr.message || hookErr);
      });

      if (!senderIsOwner) return;

      // --- Fitur Eval JS (Eksekusi Kode JavaScript) ---
      if (isEvalCmd) {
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

      // Izinkan command tanpa prefix jika berasal dari klik tombol
      if (!isWithPrefix && !ALLOWED_NO_PREFIX.includes(cmd)) return;

      // === COMMAND ROUTER ===
      console.log(`[BOT-EXEC] Menjalankan perintah: "${cmd}" untuk tujuan: ${jid}`);
      switch (cmd) {
        // --- Games ---
        case 'gh':
        case 'guitarhero':
          await handleGuitarHero(sock, msg);
          break;

        // --- Katalog ---
        case 'getkatalog':
          await handleGetCatalog(sock, msg);
          break;

        case 'addkatalog':
          await handleAddCatalog(sock, msg, text);
          break;

        // --- Utilitas ---
        case 'get':
          await handleGet(sock, jid, text);
          break;

        case 'ssweb':
          await handleSsweb(sock, jid, text);
          break;

        case 'tt':
          await handleTiktok(sock, jid, text, false);
          break;

        case 'tthd':
          await handleTiktok(sock, jid, text, true);
          break;

        case 'ping': {
          console.log(`[BOT-EXEC] Mengirim balasan ping ke ${jid}...`);
          const uptime = formatUptime((Date.now() - startTime) / 1000);
          const memUsage = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
          await sock.sendMessage(jid, {
            text: [
              `🏓 *Pong!*`,
              ``,
              `⏱️ Uptime: ${uptime}`,
              `💾 RAM: ${memUsage} MB`,
              `📦 Node: ${process.version}`,
              `🤖 Baileys: v6`,
            ].join('\n'),
          });
          console.log(`[BOT-EXEC] Balasan ping sukses terkirim!`);
          break;
        }

        case 'owner': {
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
          break;
        }

        // --- Media & Sticker ---
        case 'sticker':
        case 's':
          await handleSticker(sock, msg);
          break;

        case 'toimg':
          await handleToImg(sock, msg);
          break;

        // --- Sticker Reaction (addstc dipakai otomatis terus-menerus) ---
        case 'addstc':
          await handleAddStc(sock, msg);
          break;

        case 'delstc':
          await handleDelStc(sock, msg, text);
          break;

        case 'clearstc':
          await handleClearStc(sock, msg);
          break;

        case 'liststc':
          await handleListStc(sock, msg);
          break;

        case 'reactstc':
          await handleReactStc(sock, msg, text);
          break;

        case 'setreactstc':
          await handleSetReactStc(sock, msg, text);
          break;

        case 'stopreact':
          await handleStopReactStc(sock, msg);
          break;

        case 'autoaddstc':
          await handleAutoAddStcToggle(sock, msg, text);
          break;

        case 'autoreactstc':
          await handleAutoReactStcToggle(sock, msg, text);
          break;

        // --- Audio Sticker (Protobuf field 134, deskripsi ALDY) ---
        case 'astc':
        case 'audiostc':
        case 'audiosticker':
          await handleAudioSticker(sock, msg, text);
          break;

        case 'setastc':
          await handleSetAudioSticker(sock, msg, text);
          break;

        // --- Status ---
        case 'statushd':
          await handleStatusHD(sock, msg, text);
          break;

        // --- RVO (Manual) ---
        case 'rvo':
          await handleRVO(sock, msg);
          break;

        // --- WhatsApp Bypass & Power Features (Custom Baileys) ---
        case 'tagall':
          await handleTagAll(sock, jid, text, false);
          break;

        case 'ghosttag':
          await handleGhostTag(sock, jid, text);
          break;

        case 'fakequote':
        case 'fq':
          await handleFakeQuote(sock, jid, msg, text);
          break;

        case 'forward':
        case 'fwd':
          await handleCleanForward(sock, jid, msg);
          break;

        case 'vn':
          await handleVoiceNote(sock, jid, msg);
          break;

        case 'edit':
          await handleEdit(sock, jid, msg, text);
          break;

        case 'pin':
          await handlePin(sock, jid, msg, text);
          break;

        case 'unpin':
          await handleUnpin(sock, jid, msg);
          break;

        case 'del':
        case 'delete':
          await handleDelete(sock, jid, msg);
          break;

        // --- Riwayat Chat ---
        case 'riwayat':
        case 'history': {
          const count = parseInt(text) || 20;
          const logs = getHistory(Math.min(count, 50));
          const formatted = formatHistory(logs);
          await sock.sendMessage(jid, { text: formatted });
          break;
        }

        case 'hapuslog': {
          cleanOldLogs(0); // Hapus semua log
          await sock.sendMessage(jid, { text: '🗑️ Semua riwayat chat telah dihapus.' });
          break;
        }

        // --- Menu Utama (Gaya aldy.js: Fake Document 10.000 TB + Interactive Single Select) ---
        case 'menu':
        case 'help': {
          console.log(`[BOT-EXEC] Mengirim menu interaktif ALDY Base ke ${jid}...`);
          const p2 = config.prefix;
          const pushname = msg.pushName || config.menuTitle || 'ALDY';
          const greeting = `*Hai ${pushname}* 👋`;

          const botInfo = [
            `╭───〔 *B O T  I N F O* 〕───`,
            `│ ⋄ *Creator* ☇ ${config.menuTitle || 'ALDY'}`,
            `│ ⋄ *Bot Name* ☇ ${config.botName || 'ALDY Base'}`,
            `│ ⋄ *Baileys* ☇ custom-baileys`,
            `│ ⋄ *Type* ☇ CommonJS`,
            `│ ⋄ *Status* ☇ 👑 Owner`,
            `│ ⋄ *Mode* ☇ 🔒 Self`,
            `│ ⋄ *Prefix* ☇ [ ${p2} ]`,
            `│ ⋄ *Runtime* ☇ ${formatRuntimeAldy(process.uptime())}`,
            `╰──────────────────────────`,
          ].join('\n');

          const menuRows = [
            {
              header: '',
              title: '📋 Semua Fitur (All Menu)',
              description: 'Tampilkan daftar lengkap semua fitur bot',
              id: `${p2}allmenu`,
            },
            {
              header: '',
              title: '⚡ Kecepatan Bot',
              description: 'Cek respons kecepatan, RAM & runtime bot',
              id: `${p2}ping`,
            },
            {
              header: '',
              title: '🎭 React Sticker Menu',
              description: 'Koleksi addstc, bom reactstc & auto-react',
              id: `${p2}reactstcmenu`,
            },
            {
              header: '',
              title: '🎵 Audio Sticker (ALDY)',
              description: 'Buat stiker bersuara dari audio / VN',
              id: `${p2}astc`,
            },
            {
              header: '',
              title: '🎸 Guitar Hero (Game)',
              description: 'Mainkan mini-game interaktif Guitar Hero',
              id: `${p2}gh`,
            },
            {
              header: '',
              title: '🎬 TikTok Downloader HD',
              description: 'Unduh video & slide foto TikTok tanpa watermark',
              id: `${p2}tthd`,
            },
            {
              header: '',
              title: '👁️ Read View Once (RVO)',
              description: 'Buka & simpan media sekali lihat',
              id: `${p2}rvo`,
            },
            {
              header: '',
              title: '⚡ WhatsApp Bypass Menu',
              description: 'Tagall, ghosttag, fakequote, edit, pin & del',
              id: `${p2}bypassmenu`,
            },
            {
              header: '',
              title: '🌐 Get URL & Screenshot Web',
              description: 'Ambil data tautan atau tangkapan layar website',
              id: `${p2}ssweb`,
            },
            {
              header: '',
              title: '📸 Status HD & Tools Lain',
              description: 'Upload Story HD, konversi stiker & katalog',
              id: `${p2}toolsmenu`,
            },
          ];

          try {
            const thumbBuf = await getMenuThumbBuffer();
            const docFileName = `${config.botName || 'ALDY Base'} - 10000 TB.pdf`;
            const media = await prepareWAMessageMedia(
              {
                document: Buffer.alloc(128),
                mimetype: 'application/pdf',
                fileName: docFileName,
              },
              { upload: sock.waUploadToServer }
            );

            if (media.documentMessage) {
              media.documentMessage.fileLength = '10995116277760000';
              media.documentMessage.pageCount = 10000;
              media.documentMessage.fileName = docFileName;
              if (thumbBuf) {
                media.documentMessage.jpegThumbnail = thumbBuf;
              }
            }

            const interactiveMsg = {
              body: { text: greeting },
              footer: { text: botInfo },
              header: {
                hasMediaAttachment: true,
                documentMessage: media.documentMessage,
              },
              nativeFlowMessage: {
                buttons: [
                  {
                    name: 'single_select',
                    buttonParamsJson: JSON.stringify({
                      title: 'Pilih Menu',
                      sections: [
                        {
                          title: config.botName || 'ALDY Base',
                          highlight_label: '🔥',
                          rows: menuRows,
                        },
                      ],
                    }),
                  },
                  {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                      display_text: '⚡ Ping',
                      id: `${p2}ping`,
                    }),
                  },
                ],
                messageParamsJson: '{}',
              },
            };

            const botUserJid = jidNormalizedUser(sock.user?.id || '') || jid;
            const generatedMsg = generateWAMessageFromContent(
              jid,
              {
                viewOnceMessage: {
                  message: {
                    messageContextInfo: {
                      deviceListMetadata: {},
                      deviceListMetadataVersion: 2,
                    },
                    interactiveMessage: interactiveMsg,
                  },
                },
              },
              { userJid: botUserJid, upload: sock.waUploadToServer }
            );

            await sock.relayMessage(jid, generatedMsg.message, {
              messageId: generatedMsg.key.id,
            });
            console.log(`[BOT-EXEC] Menu interaktif ALDY Base sukses terkirim!`);
          } catch (menuErr) {
            console.error('Error saat kirim menu:', menuErr);
            await sock.sendMessage(
              jid,
              {
                text: `${greeting}\n\n${botInfo}\n\n_Ketik *${p2}allmenu* untuk melihat seluruh daftar fitur._`,
              },
              { quoted: msg }
            );
          }
          break;
        }

        // --- All Menu (Daftar Lengkap Fitur bergaya aldy.js) ---
        case 'allmenu': {
          const p = config.prefix;
          const pushname = msg.pushName || config.menuTitle || 'ALDY';
          const allMenuText = [
            `*Hai ${pushname}* 👋`,
            ``,
            `╭───〔 *B O T  I N F O* 〕───`,
            `│ ⋄ *Creator* ☇ ${config.menuTitle || 'ALDY'}`,
            `│ ⋄ *Bot Name* ☇ ${config.botName || 'ALDY Base'}`,
            `│ ⋄ *Mode* ☇ 🔒 Self`,
            `│ ⋄ *Prefix* ☇ [ ${p} ]`,
            `│ ⋄ *Runtime* ☇ ${formatRuntimeAldy(process.uptime())}`,
            `╰──────────────────────────`,
            ``,
            `╭───〔 *R E A C T  S T I C K E R* 〕───`,
            `│ ⋄ *${p}addstc* ☇ Simpan stiker ke database`,
            `│ ⋄ *${p}reactstc <jml|all>* ☇ Atur jumlah stiker / reply bom react`,
            `│ ⋄ *${p}setreactstc <jml|all>* ☇ Set berapa stiker yang diterapkan`,
            `│ ⋄ *${p}liststc* ☇ Lihat daftar koleksi stiker`,
            `│ ⋄ *${p}delstc <jml|#no>* ☇ Hapus stiker dari koleksi`,
            `│ ⋄ *${p}clearstc* ☇ Kosongkan semua stiker`,
            `│ ⋄ *${p}stopreact* ☇ Hentikan reactstc berjalan`,
            `│ ⋄ *${p}autoaddstc <on|off>* ☇ Auto simpan stiker`,
            `│ ⋄ *${p}autoreactstc <on|off> [jml]* ☇ Auto react pesan sendiri`,
            `╰──────────────────────────`,
            ``,
            `╭───〔 *M E D I A  &  S T I C K E R* 〕───`,
            `│ ⋄ *${p}sticker* / *${p}s* ☇ Gambar menjadi stiker WebP`,
            `│ ⋄ *${p}toimg* ☇ Stiker menjadi gambar`,
            `│ ⋄ *${p}astc [nama]* ☇ Reply audio/VN jadi Audio Sticker`,
            `│ ⋄ *${p}setastc [desc|reset]* ☇ Atur cover & nama Audio Sticker`,
            `╰──────────────────────────`,
            ``,
            `╭───〔 *W H A T S A P P  B Y P A S S* 〕───`,
            `│ ⋄ *${p}rvo* ☇ Buka & simpan media sekali lihat`,
            `│ ⋄ *${p}tagall [teks]* ☇ Tag semua member grup`,
            `│ ⋄ *${p}ghosttag <no> [teks]* ☇ Mention tersembunyi`,
            `│ ⋄ *${p}fakequote [teks]* ☇ Palsukan balasan chat`,
            `│ ⋄ *${p}forward* / *${p}fwd* ☇ Teruskan tanpa label`,
            `│ ⋄ *${p}vn* ☇ Reply audio jadi Voice Note (PTT)`,
            `│ ⋄ *${p}edit <teks>* ☇ Edit pesan terkirim`,
            `│ ⋄ *${p}pin [detik]* ☇ Sematkan pesan durasi bebas`,
            `│ ⋄ *${p}unpin* ☇ Lepas sematan pesan`,
            `│ ⋄ *${p}del* ☇ Hapus pesan untuk semua orang`,
            `╰──────────────────────────`,
            ``,
            `╭───〔 *D O W N L O A D E R  &  W E B* 〕───`,
            `│ ⋄ *${p}tt <url>* ☇ Unduh TikTok standar`,
            `│ ⋄ *${p}tthd <url>* ☇ Unduh TikTok HD / Slide`,
            `│ ⋄ *${p}get <url>* ☇ Ambil data HTTP GET`,
            `│ ⋄ *${p}ssweb <url> [full]* ☇ Screenshot website`,
            `╰──────────────────────────`,
            ``,
            `╭───〔 *S T A T U S ,  T O O L S  &  G A M E* 〕───`,
            `│ ⋄ *${p}statushd [caption]* ☇ Upload Story WA kualitas HD`,
            `│ ⋄ *${p}addkatalog <Nama> <Harga> <Desk>* ☇ Tambah katalog`,
            `│ ⋄ *${p}getkatalog* ☇ Lihat produk katalog bisnis`,
            `│ ⋄ *${p}riwayat [jml]* ☇ Lihat log riwayat chat`,
            `│ ⋄ *${p}hapuslog* ☇ Bersihkan semua riwayat chat`,
            `│ ⋄ *${p}gh* ☇ Main mini-game Guitar Hero`,
            `│ ⋄ *${p}ping* / *${p}owner* / *${p}sc* ☇ Info bot & script`,
            `╰──────────────────────────`,
          ].join('\n');
          await sock.sendMessage(jid, { text: allMenuText }, { quoted: msg });
          break;
        }

        // --- Submenu Panduan React Sticker ---
        case 'reactstcmenu': {
          const p = config.prefix;
          const helpStc = [
            `╭───〔 *FITUR REACT STICKER* 〕───`,
            `│ Koleksi stiker tersimpan maksimal 5 untuk ditampilkan`,
            `╰──────────────────────────────`,
            ``,
            `🎭 *Daftar Perintah:*`,
            `⋄ \`${p}addstc\` — Balas stiker untuk disimpan ke database`,
            `⋄ \`${p}liststc\` — Lihat daftar koleksi stiker (maks 5 tampil)`,
            `⋄ \`${p}reactstc <jml|all>\` — _(tanpa reply)_ Atur berapa stiker yang diterapkan`,
            `⋄ \`${p}reactstc [jml]\` — _(reply pesan)_ Bom react stiker ke pesan target`,
            `⋄ \`${p}setreactstc <jml|all>\` — Atur jumlah stiker bawaan (1-20 / all)`,
            `⋄ \`${p}delstc <jml|#no>\` — Hapus stiker (misal \`${p}delstc 1\` atau \`${p}delstc #2\`)`,
            `⋄ \`${p}clearstc\` — Hapus seluruh koleksi stiker`,
            `⋄ \`${p}stopreact\` — Hentikan proses reactstc yang berjalan`,
            `⋄ \`${p}autoaddstc <on|off>\` — Simpan otomatis stiker yang kamu kirim`,
            `⋄ \`${p}autoreactstc <on|off> [jml|all]\` — Auto-react khusus pesanmu sendiri`,
          ].join('\n');
          await sock.sendMessage(jid, { text: helpStc }, { quoted: msg });
          break;
        }

        // --- Submenu Panduan WhatsApp Bypass ---
        case 'bypassmenu': {
          const p = config.prefix;
          const helpBypass = [
            `╭───〔 *FITUR WHATSAPP BYPASS* 〕───`,
            `│ Fitur eksklusif berbasis Custom Baileys`,
            `╰──────────────────────────────`,
            ``,
            `⚡ *Daftar Perintah:*`,
            `⋄ \`${p}rvo\` — Balas pesan sekali lihat untuk membuka & menyimpan`,
            `⋄ \`${p}tagall [pesan]\` — Tag semua anggota di dalam grup`,
            `⋄ \`${p}ghosttag <nomor> [pesan]\` — Mention bunyi tanpa teks tag`,
            `⋄ \`${p}fakequote [balasan]\` — Buat kutipan balasan palsu`,
            `⋄ \`${p}forward\` — Teruskan pesan tanpa label *Diteruskan*`,
            `⋄ \`${p}vn\` — Balas file audio agar terkirim sebagai Voice Note`,
            `⋄ \`${p}edit <teks baru>\` — Balas pesan sendiri untuk diedit`,
            `⋄ \`${p}pin [detik]\` / \`${p}unpin\` — Sematkan / lepas sematan pesan`,
            `⋄ \`${p}del\` — Balas pesan untuk dihapus bagi semua orang`,
          ].join('\n');
          await sock.sendMessage(jid, { text: helpBypass }, { quoted: msg });
          break;
        }

        // --- Submenu Panduan Status HD, Media & Katalog ---
        case 'toolsmenu': {
          const p = config.prefix;
          const helpTools = [
            `╭───〔 *STATUS HD, MEDIA & KATALOG* 〕───`,
            `│ Peralatan media, status, riwayat & WA Business`,
            `╰──────────────────────────────`,
            ``,
            `🛠️ *Daftar Perintah:*`,
            `⋄ \`${p}statushd [caption]\` — Balas/kirim foto atau video ke Story HD`,
            `⋄ \`${p}sticker\` / \`${p}toimg\` — Konversi gambar ↔ stiker WebP`,
            `⋄ \`${p}astc [nama]\` — Balas audio/VN jadi Audio Sticker (ALDY)`,
            `⋄ \`${p}setastc [desc <nama>|reset]\` — Atur cover & deskripsi Audio Sticker`,
            `⋄ \`${p}get <url>\` — Ambil isi response dari URL`,
            `⋄ \`${p}ssweb <url> [full]\` — Ambil tangkapan layar website`,
            `⋄ \`${p}addkatalog <Nama> <Harga> <Desk>\` — Tambah produk katalog`,
            `⋄ \`${p}getkatalog\` — Lihat daftar katalog WA Business`,
            `⋄ \`${p}riwayat [jml]\` / \`${p}hapuslog\` — Kelola log riwayat chat`,
          ].join('\n');
          await sock.sendMessage(jid, { text: helpTools }, { quoted: msg });
          break;
        }

        // --- Source Script (Gaya aldy.js: Interactive Image + CTA URL) ---
        case 'sc':
        case 'script':
        case 'getsc': {
          const pushname = msg.pushName || config.menuTitle || 'ALDY';
          const scTitle = `> *halo ${pushname}, apakah kamu ingin base script ini?*`;
          const scFooter = [
            `jika kamu menginginkan base script ini silahkan klik tombol di bawah ini`,
            ``,
            `\`rulles\``,
            `- dilarang keras menghapus credits minimal taro di tqto`,
            `- dilarang memperjual belikan base ini karena 100% free`,
            `- boleh di jual dengan syarat sudah di tambah fitur`,
            `- dilarang mengklaim script ini 100%`,
          ].join('\n');
          const scUrl = config.scriptUrl || 'https://github.com/ALDY711/bot-waa';

          try {
            const thumbBuf = await getMenuThumbBuffer();
            if (!thumbBuf) throw new Error('Thumbnail tidak ditemukan');

            const media = await prepareWAMessageMedia(
              { image: thumbBuf, mimetype: 'image/jpeg' },
              { upload: sock.waUploadToServer }
            );
            const interactiveMsg = {
              body: { text: scTitle },
              footer: { text: scFooter },
              header: {
                hasMediaAttachment: true,
                imageMessage: media.imageMessage,
              },
              nativeFlowMessage: {
                buttons: [
                  {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({
                      display_text: 'get sc',
                      url: scUrl,
                      merchant_url: 'https://www.google.com',
                    }),
                  },
                ],
                messageParamsJson: '{}',
              },
            };

            const botUserJid = jidNormalizedUser(sock.user?.id || '') || jid;
            const generatedMsg = generateWAMessageFromContent(
              jid,
              {
                viewOnceMessage: {
                  message: {
                    messageContextInfo: {
                      deviceListMetadata: {},
                      deviceListMetadataVersion: 2,
                    },
                    interactiveMessage: interactiveMsg,
                  },
                },
              },
              { userJid: botUserJid, upload: sock.waUploadToServer }
            );

            await sock.relayMessage(jid, generatedMsg.message, {
              messageId: generatedMsg.key.id,
            });
          } catch (scErr) {
            console.error('Error saat kirim sc:', scErr);
            await sock.sendMessage(
              jid,
              {
                text: `${scTitle}\n\n${scFooter}\n\n🔗 *Link:* ${scUrl}`,
              },
              { quoted: msg }
            );
          }
          break;
        }

        default:
          // Command tidak dikenali — abaikan saja
          break;
      }
    } catch (err) {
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
  await closeBrowser();
  process.exit(0);
});

startBot();
