// plugin/menu.js
// Plugin menu utama interaktif, allmenu, submenu panduan & source script (.sc).

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const config = require('../config');
const { baileys, baileysMeta, assertAldyBaileysSocket } = require('../baileys-guard');
const {
  jidNormalizedUser,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
} = baileys;

const ROOT_DIR = path.resolve(__dirname, '..');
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
 * Memuat & me-resize thumbnail menu 300x300 JPEG relatif terhadap root proyek.
 */
async function getMenuThumbBuffer() {
  if (cachedMenuThumb) return cachedMenuThumb;
  const rawCandidates = [
    config.menuImage,
    './assets/thumb_aldy.jpg',
    './assets/banner.jpg',
  ].filter(Boolean);
  const resolvedCandidates = rawCandidates.map((filePath) =>
    path.isAbsolute(filePath) ? filePath : path.resolve(ROOT_DIR, filePath)
  );
  const found = resolvedCandidates.find((filePath) => fs.existsSync(filePath));
  if (!found) return null;
  cachedMenuThumb = await sharp(found)
    .resize(300, 300)
    .jpeg({ quality: 80 })
    .toBuffer();
  return cachedMenuThumb;
}

/**
 * .menu / .help — Menu Utama (Fake Document 10.000 TB + Interactive Single Select).
 */
async function handleMenu(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'menu');
  console.log(`[BOT-EXEC] Mengirim menu interaktif ALDY Base ke ${jid}...`);
  const p2 = config.prefix;
  const pushname = msg.pushName || config.menuTitle || 'ALDY';
  const greeting = `*Hai ${pushname}* 👋`;

  const botInfo = [
    `╭───〔 *B O T  I N F O* 〕───`,
    `│ ⋄ *Creator* ☇ ${config.menuTitle || 'ALDY'}`,
    `│ ⋄ *Bot Name* ☇ ${config.botName || 'ALDY Base'}`,
    `│ ⋄ *Baileys* ☇ ${baileysMeta.name} v${baileysMeta.version}`,
    `│ ⋄ *Type* ☇ CommonJS (Plugin)`,
    `│ ⋄ *Status* ☇ 👑 Owner`,
    `│ ⋄ *Mode* ☇ 🔒 Self`,
    `│ ⋄ *Prefix* ☇ [ ${p2} ]`,
    `│ ⋄ *Runtime* ☇ ${formatRuntimeAldy(process.uptime())}`,
    `╰──────────────────────────`,
  ].join('\n');

  const mainMenuRows = [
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
      title: '🔗 Auto Link Preview (aldyy.web.id)',
      description: 'Auto preview aldyy.web.id di chat sendiri & .web',
      id: `${p2}autopreview`,
    },
    {
      header: '',
      title: '🎵 Audio Sticker (ALDY)',
      description: 'Ubah stiker biasa / audio / VN jadi stiker bersuara',
      id: `${p2}astc`,
    },
    {
      header: '',
      title: '👁️ Read View Once (RVO)',
      description: 'Buka & simpan media sekali lihat',
      id: `${p2}rvo`,
    },
  ];

  const extraMenuRows = [
    {
      header: '',
      title: '⚡ WhatsApp Bypass Menu',
      description: 'Tagall, ghosttag, fakequote, edit, pin & del',
      id: `${p2}bypassmenu`,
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
                  rows: mainMenuRows,
                },
                {
                  title: 'Web, Bypass & Game',
                  rows: extraMenuRows,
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
}

/**
 * .allmenu — Daftar lengkap semua fitur bot.
 */
async function handleAllMenu(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'allmenu');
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
    `│ ⋄ *${p}astc [nama|tts <teks>]* ☇ Ubah stiker biasa / audio / VN jadi Audio Sticker`,
    `│ ⋄ *${p}setastc [desc|reset]* ☇ Simpan stiker/gambar/audio sementara & nama Audio Sticker`,
    `╰──────────────────────────`,
    ``,
    `╭───〔 *W H A T S A P P  B Y P A S S* 〕───`,
    `│ ⋄ *${p}rvo [list|no|self]* ☇ Buka & auto-capture media sekali lihat`,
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
    `│ ⋄ *${p}autopreview <on|off|mode>* ☇ Auto link preview aldyy.web.id`,
    `│ ⋄ *${p}web <teks>* ☇ Kirim pesan langsung ber-preview aldyy.web.id`,
    `╰──────────────────────────`,
    ``,
    `╭───〔 *S T A T U S ,  T O O L S  &  G A M E* 〕───`,
    `│ ⋄ *${p}statushd [caption]* ☇ Upload Story WA kualitas HD`,
    `│ ⋄ *${p}addkatalog <Nama> <Harga> <Desk>* ☇ Tambah katalog`,
    `│ ⋄ *${p}getkatalog* ☇ Lihat produk katalog bisnis`,
    `│ ⋄ *${p}riwayat [jml]* ☇ Lihat log riwayat chat`,
    `│ ⋄ *${p}hapuslog* ☇ Bersihkan semua riwayat chat`,
    `│ ⋄ *${p}gh* ☇ Main mini-game Guitar Hero`,
    `│ ⋄ *${p}setpairing <kode8|off>* ☇ Atur Custom Pairing Code`,
    `│ ⋄ *${p}plugins* ☇ Lihat daftar plugin di folder ./plugin`,
    `│ ⋄ *${p}ping* / *${p}owner* / *${p}sc* ☇ Info bot & script`,
    `╰──────────────────────────`,
  ].join('\n');
  await sock.sendMessage(jid, { text: allMenuText }, { quoted: msg });
}

/**
 * .reactstcmenu — Submenu panduan React Sticker.
 */
async function handleReactStcMenu(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'reactstcmenu');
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
}

/**
 * .bypassmenu — Submenu panduan WhatsApp Bypass.
 */
async function handleBypassMenu(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'bypassmenu');
  const p = config.prefix;
  const helpBypass = [
    `╭───〔 *FITUR WHATSAPP BYPASS* 〕───`,
    `│ Fitur eksklusif berbasis ${baileysMeta.name}`,
    `╰──────────────────────────────`,
    ``,
    `⚡ *Daftar Perintah:*`,
    `⋄ \`${p}rvo [list|<no>|self]\` — Buka pesan sekali lihat (reply atau dari cache otomatis)`,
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
}

/**
 * .toolsmenu — Submenu panduan Status HD, Media & Katalog.
 */
async function handleToolsMenu(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'toolsmenu');
  const p = config.prefix;
  const helpTools = [
    `╭───〔 *STATUS HD, MEDIA & KATALOG* 〕───`,
    `│ Peralatan media, status, riwayat & WA Business`,
    `╰──────────────────────────────`,
    ``,
    `🛠️ *Daftar Perintah:*`,
    `⋄ \`${p}statushd [caption]\` — Balas/kirim foto atau video ke Story HD`,
    `⋄ \`${p}sticker\` / \`${p}toimg\` — Konversi gambar ↔ stiker WebP`,
    `⋄ \`${p}astc [nama|tts <teks>]\` — Ubah stiker biasa, audio, VN, atau video jadi Stiker Bersuara (ALDY)`,
    `⋄ \`${p}setastc [desc <nama>|reset]\` — Simpan stiker/gambar cover, audio sementara, atau deskripsi Audio Sticker`,
    `⋄ \`${p}get <url>\` — Ambil isi response dari URL`,
    `⋄ \`${p}ssweb <url> [full]\` — Ambil tangkapan layar website`,
    `⋄ \`${p}autopreview [on|off|mode|url]\` — Auto link preview *aldyy.web.id* di setiap chat sendiri`,
    `⋄ \`${p}web <teks>\` — Kirim pesan langsung dengan kartu preview *aldyy.web.id*`,
    `⋄ \`${p}addkatalog <Nama> <Harga> <Desk>\` — Tambah produk katalog`,
    `⋄ \`${p}getkatalog\` — Lihat daftar katalog WA Business`,
    `⋄ \`${p}riwayat [jml]\` / \`${p}hapuslog\` — Kelola log riwayat chat`,
    `⋄ \`${p}setpairing [kode8|off|nomor]\` — Atur Custom Pairing Code (8 karakter)`,
    `⋄ \`${p}plugins\` — Lihat daftar seluruh plugin aktif`,
  ].join('\n');
  await sock.sendMessage(jid, { text: helpTools }, { quoted: msg });
}

/**
 * .sc / .script / .getsc — Source Script (Interactive Image + CTA URL).
 */
async function handleScript(sock, jid, msg) {
  assertAldyBaileysSocket(sock, 'sc');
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
}

const plugin = {
  name: 'menu',
  category: 'Menu & Navigasi',
  description: 'Menu interaktif, daftar semua fitur, submenu panduan & info script',
  commands: [
    'menu',
    'help',
    'allmenu',
    'reactstcmenu',
    'bypassmenu',
    'toolsmenu',
    'sc',
    'script',
    'getsc',
  ],
  noPrefixCommands: [
    'menu',
    'help',
    'allmenu',
    'reactstcmenu',
    'bypassmenu',
    'toolsmenu',
    'sc',
    'script',
    'getsc',
  ],
  async execute({ sock, jid, msg, cmd }) {
    switch (cmd) {
      case 'menu':
      case 'help':
        return handleMenu(sock, jid, msg);
      case 'allmenu':
        return handleAllMenu(sock, jid, msg);
      case 'reactstcmenu':
        return handleReactStcMenu(sock, jid, msg);
      case 'bypassmenu':
        return handleBypassMenu(sock, jid, msg);
      case 'toolsmenu':
        return handleToolsMenu(sock, jid, msg);
      case 'sc':
      case 'script':
      case 'getsc':
        return handleScript(sock, jid, msg);
      default:
        return undefined;
    }
  },
};

module.exports = {
  plugin,
  formatRuntimeAldy,
  getMenuThumbBuffer,
  handleMenu,
  handleAllMenu,
  handleReactStcMenu,
  handleBypassMenu,
  handleToolsMenu,
  handleScript,
};
