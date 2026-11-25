# Custom Baileys

WhatsApp Web API Multi-Device modern untuk Node.js dengan dukungan penuh tombol interaktif modern, Meta AI Canvas primitives, dan perlindungan sesi enkripsi.

## ✨ Fitur Utama

- 🔘 **Native Flow Buttons**: Dukungan tombol interaktif WhatsApp terbaru (`quick_reply`, `cta_url`, `cta_copy`, `single_select` dropdown) dengan injeksi XML `<biz>` otomatis.
- 🎨 **Meta AI HTML/Canvas Primitives**: Mendukung rendering HTML/CSS interaktif di chat (`richMessage.html`), `imgv2`, `hscroll`, `footerActionV2`, `inline_entities`, dan `editrich` (mini game, widget interaktif).
- 🖼️ **Native Album**: Kirim album foto & video berkelompok langsung via `sock.sendMessage(jid, { album: [...] })`.
- 📦 **Sticker Pack Native**: Kirim paket stiker lengkap langsung dengan tombol simpan stiker ke WhatsApp.
- 🛍️ **Order Status Card**: Kartu pelacakan pesanan toko e-commerce dengan status badge dan detail transaksi.
- 🔑 **Custom Pairing Code**: Dukungan custom pairing code 8 karakter (`sock.requestPairingCode(number, "MYCODE88")`).
- 🛡️ **Anti-Corrupt Session (Mutex Lock)**: Thread-safe auth storage menggunakan `async-mutex` untuk mencegah kerusakan file kredensial saat trafik tinggi.
- 🔄 **Message Retry & Auto Bad MAC Fix**: Manajemen otomatis untuk pengiriman ulang pesan dan perbaikan sesi enkripsi MAC rusak.
- 📞 **LID to JID Auto Resolution**: Otomatis mendeteksi nomor telepon (`sender_pn`) jika pengirim menggunakan identitas `@lid`.
- 🧹 **Bersih & Aman**: Bebas dari backdoor auto-follow channel dan bebas dari watermark banner terminal.

---

## 🚀 Instalasi & Penggunaan

### Digunakan Secara Lokal di Proyek Anda:
Di dalam `package.json` bot Anda:
```json
"dependencies": {
  "@whiskeysockets/baileys": "file:./custom-baileys"
}
```
Lalu jalankan:
```bash
npm install
```

### Cara Impor di Kode Bot:
```javascript
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: true
    });
    
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            console.log('✅ Bot WhatsApp Terhubung!');
        }
    });
}
startBot();
```

---

## 💡 Contoh Penggunaan Fitur Unggulan

### 1. Tombol Interaktif (Native Flow Buttons)
```javascript
await sock.sendMessage(jid, {
    text: "Pilih aksi di bawah:",
    footer: "Bot WhatsApp",
    interactiveButtons: [
        {
            name: "quick_reply",
            buttonParamsJson: JSON.stringify({ display_text: "Menu Utama", id: "menu" })
        },
        {
            name: "cta_url",
            buttonParamsJson: JSON.stringify({ display_text: "Website Kami", url: "https://example.com" })
        },
        {
            name: "cta_copy",
            buttonParamsJson: JSON.stringify({ display_text: "Salin Voucher", copy_code: "DISKON50" })
        }
    ]
});
```

### 2. Kirim Album Foto/Video
```javascript
await sock.sendMessage(jid, {
    album: [
        { image: { url: 'https://example.com/foto1.jpg' }, caption: 'Foto 1' },
        { image: { url: 'https://example.com/foto2.jpg' }, caption: 'Foto 2' },
        { video: { url: 'https://example.com/video1.mp4' }, caption: 'Video 1' }
    ],
    caption: 'Album Media'
});
```

### 3. Kirim Status Pesanan (Order Status)
```javascript
await sock.sendMessage(jid, {
    orderStatus: {
        title: "Pesanan #001",
        text: "Pesanan Anda sedang dalam pengiriman.",
        image: "path/to/product.jpg",
        referenceId: "ORDER-001",
        status: "PROCESSING",
        subtotalValue: 100000,
        taxValue: 10000,
        currency: "IDR"
    }
});
```

### 4. Kirim Paket Stiker WhatsApp (Sticker Pack)
```javascript
await sock.sendMessage(jid, {
    stickerPack: {
        name: "Pack Stiker",
        publisher: "Pembuat Stiker",
        cover: "path/to/cover.png",
        stickers: [
            { sticker: "path/to/1.webp", emojis: ["🔥"] },
            { sticker: "path/to/2.webp", emojis: ["⭐"] }
        ]
    }
});
```

---

## ⚡ WhatsApp Bypass & Power Features (Eksklusif Baileys)

Fitur-fitur ini telah dibatasi, dimatikan, atau dilarang di aplikasi WhatsApp resmi/standar, tetapi dapat dieksekusi dengan protokol Baileys ini:

### 1. Anti View-Once (Buka & Download Media Sekali Lihat)
Aplikasi WA resmi melarang screenshot dan langsung menghapus foto/video view-once setelah dilihat. Dengan ini, Anda bisa membaca dan mengambil file aslinya:
```javascript
// Periksa apakah pesan adalah view-once
if (sock.isViewOnceMessage(msg)) {
    // Ekstrak info media
    const mediaInfo = sock.extractViewOnce(msg);
    console.log('Tipe media:', mediaInfo.mediaType, 'Caption:', mediaInfo.caption);

    // Download buffer biner media (bisa disimpan ke file atau dikirim ulang)
    const buffer = await sock.downloadViewOnce(msg);
    fs.writeFileSync('./downloaded-viewonce.jpg', buffer);
}
```

### 2. Ghost Mention (Notifikasi Berdering Tanpa Teks Tag)
Di WA resmi, jika Anda mention seseorang, teks `@nomor` wajib muncul di teks pesan. Dengan fitur ini, HP target akan berdering/bergetar dengan notifikasi mention, namun teks pesan tetap bersih tanpa ada tag `@nomor`:
```javascript
await sock.sendGhostMention(
    groupId,
    "Pengumuman penting untuk seluruh member!",
    ["628123456789@s.whatsapp.net", "628987654321@s.whatsapp.net"]
);
```

### 3. Tag All Otomatis Seluruh Member Grup
Tag semua member grup sekaligus baik secara terang-terangan (visible) maupun tersembunyi (ghost):
```javascript
// Mode Ghost (Notif semua member tanpa mengotori chat dengan ribuan nomor)
await sock.tagAll(groupId, "Halo semua!", { ghost: true });

// Mode Visible (Tampilkan daftar mention @nama di bawah pesan)
await sock.tagAll(groupId, "Panggilan darurat!", { ghost: false });
```

### 4. Fake Quoted Message (Palsukan Balasan & Kontak)
WhatsApp resmi hanya mengizinkan Anda me-reply pesan nyata yang ada di ruang obrolan. Dengan fitur ini, Anda bisa memalsukan reply dari kontak mana pun (termasuk nomor resmi WhatsApp, centang hijau, atau nama siapa pun):
```javascript
await sock.sendFakeQuote(jid, "Halo, ada yang bisa saya bantu?", {
    sender: "0@s.whatsapp.net",
    pushName: "WhatsApp Support",
    text: "Pesan ini terverifikasi dari WhatsApp Pusat",
    isVerified: true
});
```

### 5. Clean Forward (Teruskan Pesan Tanpa Label "Diteruskan")
Di aplikasi WA resmi, jika meneruskan pesan, WhatsApp selalu menyematkan label "Diteruskan" (*Forwarded*). Dengan ini, pesan diteruskan 100% bersih seperti pesan baru yang diketik langsung:
```javascript
await sock.cleanForward(jid, targetMessage);
```

### 6. Kirim Audio Menjadi WhatsApp Voice Note (PTT)
Mengubah file MP3/WAV/audio apa pun menjadi rekaman suara WhatsApp resmi (Voice Note bundar hijau dengan gelombang suara):
```javascript
await sock.sendVoiceNote(jid, fs.readFileSync('./lagu.mp3'));
```

### 7. Kirim Status WhatsApp HD (Warna & Font Kustom)
Unggah status WhatsApp tanpa kompresi berat, dengan latar belakang ARGB hex kustom dan nomor font:
```javascript
// Status Teks dengan background warna kustom
await sock.sendStatus({
    text: "Status via Custom Baileys! 🚀",
    backgroundArgb: 0xff0f172a, // Hex ARGB warna slate dark
    font: 2
});

// Status Gambar / Video
await sock.sendStatus({
    image: { url: 'https://example.com/status.jpg' },
    caption: 'Foto Status HD'
});
```

### 8. Anti-Delete (Deteksi Pesan Ditarik / Revoked)
Mendeteksi saat pengirim menghapus pesan untuk semua orang (*Delete for Everyone*), sehingga bot Anda bisa melacak dan menyimpan pesan yang dihapus:
```javascript
sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
        if (sock.isRevokeMessage(msg)) {
            const revokeInfo = sock.extractRevokeInfo(msg);
            console.log('⚠️ Seseorang baru saja menghapus pesan dengan ID:', revokeInfo.targetKey.id);
        }
    }
});
```

### 9. Pin & Unpin Pesan dengan Durasi Kustom
Sematkan pesan di obrolan dengan durasi detik bebas (bukan hanya durasi default WA):
```javascript
// Sematkan pesan selama 24 jam (86400 detik)
await sock.pinMessage(jid, messageKey, 86400);

// Lepaskan sematan (Unpin)
await sock.unpinMessage(jid, messageKey);
```

### 10. Edit Message & Delete for Everyone
```javascript
// Edit pesan yang telah dikirim
await sock.editMessage(jid, messageKey, "Teks pesan telah direvisi!");

// Hapus pesan untuk semua orang (Revoke)
await sock.deleteForEveryone(jid, messageKey);
```

---

## 📦 Cara Upload ke NPM (Publikasi Mandiri)

Jika Anda ingin mempublikasikan paket ini ke registri publik NPM atas nama akun Anda sendiri:

1. **Ganti Nama Paket**:
   Buka `package.json` di folder ini dan ubah `"name"` menjadi nama yang unik di NPM, misalnya:
   ```json
   "name": "nama-anda-baileys"
   ```
   *(Atau gunakan scoped package jika punya akun npm: `"@username/baileys"`)*

2. **Login ke NPM**:
   Buka terminal di folder ini dan login ke akun npm:
   ```bash
   npm login
   ```

3. **Publikasikan**:
   ```bash
   npm publish --access public
   ```
   *(Tanda `--access public` wajib jika menggunakan nama berawalan `@username/`)*

4. Setelah ter-upload di npm, Anda dan siapapun bisa menginstalnya cukup dengan:
   ```bash
   npm install nama-anda-baileys
   ```
