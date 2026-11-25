"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendInteractiveMenu = exports.extractRevokeInfo = exports.isRevokeMessage = exports.isViewOnceMessage = exports.sendVoiceNote = exports.keepMessage = exports.deleteForEveryone = exports.unpinMessage = exports.pinMessage = exports.editMessage = exports.sendStatus = exports.cleanForward = exports.sendFakeQuote = exports.tagAll = exports.sendGhostMention = exports.downloadViewOnce = exports.extractViewOnce = void 0;

const messages_media_1 = require("./messages-media");
const messages_1 = require("./messages");

/**
 * Mengekstrak media dari pesan Sekali Lihat (View Once),
 * baik pesan langsung, dari contextInfo, maupun dari pesan quoted/reply.
 * @param msg Objek pesan WAMessage atau protobuf Message
 */
const extractViewOnce = (msg) => {
    if (!msg) return null;
    const inner = msg.message || msg;

    const viewOnceMsg = (inner === null || inner === void 0 ? void 0 : inner.viewOnceMessage) ? inner.viewOnceMessage.message :
        (inner === null || inner === void 0 ? void 0 : inner.viewOnceMessageV2) ? inner.viewOnceMessageV2.message :
        (inner === null || inner === void 0 ? void 0 : inner.viewOnceMessageV2Extension) ? inner.viewOnceMessageV2Extension.message : null;

    let target = viewOnceMsg || inner;
    let isViewOnce = !!viewOnceMsg;
    let mediaType = null;
    let media = null;

    if (target === null || target === void 0 ? void 0 : target.imageMessage) {
        mediaType = 'image';
        media = target.imageMessage;
        if (target.imageMessage.viewOnce) isViewOnce = true;
    } else if (target === null || target === void 0 ? void 0 : target.videoMessage) {
        mediaType = 'video';
        media = target.videoMessage;
        if (target.videoMessage.viewOnce) isViewOnce = true;
    } else if (target === null || target === void 0 ? void 0 : target.audioMessage) {
        mediaType = 'audio';
        media = target.audioMessage;
        if (target.audioMessage.viewOnce) isViewOnce = true;
    }

    if (!media) {
        // Periksa quotedMessage jika ada
        const quoted = (inner === null || inner === void 0 ? void 0 : inner.extendedTextMessage) && inner.extendedTextMessage.contextInfo ?
            inner.extendedTextMessage.contextInfo.quotedMessage : null;
        if (quoted) {
            return (0, exports.extractViewOnce)(quoted);
        }
        return null;
    }

    return {
        mediaType,
        mediaMessage: media,
        caption: media.caption || '',
        mimetype: media.mimetype,
        isViewOnce
    };
};
exports.extractViewOnce = extractViewOnce;

/**
 * Mengunduh buffer file dari pesan Sekali Lihat (View Once) secara instan.
 * @param msg Objek pesan WAMessage atau protobuf Message
 * @param options Opsi axios atau media stream
 * @returns Promise<Buffer> Buffer biner file media asli
 */
const downloadViewOnce = async (msg, options = {}) => {
    const extracted = (0, exports.extractViewOnce)(msg);
    if (!extracted) {
        throw new Error('Tidak ditemukan media sekali lihat (view-once) pada pesan ini.');
    }
    const { mediaMessage, mediaType } = extracted;
    const stream = await (0, messages_media_1.downloadContentFromMessage)(mediaMessage, mediaType, options);
    return await (0, messages_media_1.toBuffer)(stream);
};
exports.downloadViewOnce = downloadViewOnce;

/**
 * Mengirim pesan dengan Mention Tersembunyi (Ghost Mention).
 * Notifikasi mention berbunyi di target tanpa memunculkan tag @nomor di teks pesan.
 */
const sendGhostMention = async (sock, jid, text, mentions = [], options = {}) => {
    return await sock.sendMessage(jid, {
        text,
        mentions
    }, options);
};
exports.sendGhostMention = sendGhostMention;

/**
 * Men-tag seluruh anggota grup secara otomatis.
 * @param sock Socket instance
 * @param groupId JID grup
 * @param text Teks pesan pengumuman
 * @param options Opsi (ghost: true untuk invisible tag, ghost: false untuk visible tag)
 */
const tagAll = async (sock, groupId, text = '', options = {}) => {
    const meta = await sock.groupMetadata(groupId);
    const participants = meta.participants.map(p => p.id);
    const isGhost = options.ghost !== false;
    let messageText = text;
    if (!isGhost) {
        const mentionText = participants.map(p => `@${p.split('@')[0]}`).join(' ');
        messageText = `${text ? text + '\n\n' : ''}${mentionText}`;
    }
    return await sock.sendMessage(groupId, {
        text: messageText,
        mentions: participants
    }, options);
};
exports.tagAll = tagAll;

/**
 * Membuat dan mengirim balasan/quote palsu (Fake Quote) dari nomor, teks, dan nama mana pun.
 */
const sendFakeQuote = async (sock, jid, text, fakeOpts = {}, options = {}) => {
    const {
        sender = '0@s.whatsapp.net',
        text: quotedText = '',
        pushName = 'WhatsApp',
        isVerified = false,
        keyId = 'FAKE_' + Date.now()
    } = fakeOpts;

    const fakeQuotedMessage = {
        key: {
            remoteJid: jid,
            fromMe: false,
            id: keyId,
            participant: sender
        },
        message: {
            conversation: quotedText
        },
        pushName
    };

    return await sock.sendMessage(jid, {
        text,
        contextInfo: {
            mentionedJid: fakeOpts.mentions || [],
            forwardingScore: isVerified ? 999 : 0,
            isForwarded: isVerified,
            ...(options.contextInfo || {})
        }
    }, {
        quoted: fakeQuotedMessage,
        ...options
    });
};
exports.sendFakeQuote = sendFakeQuote;

/**
 * Meneruskan (forward) pesan apa pun tanpa label "Diteruskan" (Clean Forward).
 */
const cleanForward = async (sock, jid, message, options = {}) => {
    const rawContent = message.message || message;
    const normalized = (0, messages_1.normalizeMessageContent)(rawContent);
    const cloned = JSON.parse(JSON.stringify(normalized));
    const [msgType] = Object.keys(cloned);
    if (cloned[msgType] && cloned[msgType].contextInfo) {
        cloned[msgType].contextInfo.isForwarded = false;
        cloned[msgType].contextInfo.forwardingScore = 0;
        delete cloned[msgType].contextInfo.forwardedAiBotMessageInfo;
        delete cloned[msgType].contextInfo.forwardOrigin;
    }
    return await sock.sendMessage(jid, {
        forward: { key: message.key, message: cloned },
        contextInfo: {
            isForwarded: false,
            forwardingScore: 0
        }
    }, options);
};
exports.cleanForward = cleanForward;

/**
 * Mengunggah status / story WhatsApp HD dengan opsi warna background & font custom.
 */
const sendStatus = async (sock, content, options = {}) => {
    const statusJid = 'status@broadcast';
    let msgContent = {};
    if (typeof content === 'string') {
        msgContent = {
            text: content,
            backgroundColor: options.backgroundArgb || 0xff1e1e2f,
            font: options.font || 1
        };
    } else if (content.text) {
        msgContent = {
            text: content.text,
            backgroundColor: content.backgroundArgb || options.backgroundArgb || 0xff1e1e2f,
            font: content.font || options.font || 1
        };
    } else if (content.image) {
        msgContent = {
            image: content.image,
            caption: content.caption || ''
        };
    } else if (content.video) {
        msgContent = {
            video: content.video,
            caption: content.caption || ''
        };
    }
    return await sock.sendMessage(statusJid, msgContent, {
        statusJidList: options.statusJidList,
        ...options
    });
};
exports.sendStatus = sendStatus;

/**
 * Mengedit pesan yang sudah terkirim sebelumnya.
 */
const editMessage = async (sock, jid, key, newText, options = {}) => {
    return await sock.sendMessage(jid, {
        text: newText,
        edit: key
    }, options);
};
exports.editMessage = editMessage;

/**
 * Menyematkan pesan (Pin) di obrolan dengan durasi kustom (dalam detik).
 */
const pinMessage = async (sock, jid, key, durationInSeconds = 86400, options = {}) => {
    return await sock.sendMessage(jid, {
        pin: {
            key,
            type: 1, // 1 = PIN
            time: durationInSeconds
        }
    }, options);
};
exports.pinMessage = pinMessage;

/**
 * Melepas sematan pesan (Unpin) di obrolan.
 */
const unpinMessage = async (sock, jid, key, options = {}) => {
    return await sock.sendMessage(jid, {
        pin: {
            key,
            type: 2 // 2 = UNPIN
        }
    }, options);
};
exports.unpinMessage = unpinMessage;

/**
 * Menghapus pesan untuk semua orang (Delete for Everyone / Revoke).
 */
const deleteForEveryone = async (sock, jid, key, options = {}) => {
    return await sock.sendMessage(jid, {
        delete: key
    }, options);
};
exports.deleteForEveryone = deleteForEveryone;

/**
 * Menahan pesan agar tidak hilang pada chat disappearing mode (Keep in Chat).
 */
const keepMessage = async (sock, jid, key, keep = true, options = {}) => {
    return await sock.sendMessage(jid, {
        keep: key,
        type: keep ? 1 : 2
    }, options);
};
exports.keepMessage = keepMessage;

/**
 * Mengirim file audio apapun (Buffer / URL / Stream) sebagai Voice Note WhatsApp (PTT / Voice Note dengan gelombang suara).
 * Di WhatsApp biasa, file audio yang dikirim akan menjadi pemutar file MP3 biasa.
 */
const sendVoiceNote = async (sock, jid, audio, options = {}) => {
    return await sock.sendMessage(jid, {
        audio,
        mimetype: 'audio/mp4; codecs=opus',
        ptt: true,
        waveform: options.waveform || new Uint8Array([0, 99, 0, 99, 0, 99, 0, 99])
    }, options);
};
exports.sendVoiceNote = sendVoiceNote;

/**
 * Memeriksa apakah suatu pesan adalah pesan Sekali Lihat (View-Once).
 */
const isViewOnceMessage = (msg) => {
    const extracted = (0, exports.extractViewOnce)(msg);
    return Boolean(extracted && extracted.isViewOnce);
};
exports.isViewOnceMessage = isViewOnceMessage;

/**
 * Memeriksa apakah pesan masuk merupakan event penarikan / pembatalan pesan oleh pengirim (Anti-Delete Helper).
 */
const isRevokeMessage = (msg) => {
    var _a, _b, _c;
    const protoMsg = ((_a = msg === null || msg === void 0 ? void 0 : msg.message) === null || _a === void 0 ? void 0 : _a.protocolMessage) ||
        ((_c = (_b = msg === null || msg === void 0 ? void 0 : msg.message) === null || _b === void 0 ? void 0 : _b.ephemeralMessage) === null || _c === void 0 ? void 0 : _c.message.protocolMessage);
    return (protoMsg === null || protoMsg === void 0 ? void 0 : protoMsg.type) === 0 || (protoMsg === null || protoMsg === void 0 ? void 0 : protoMsg.type) === 'REVOKE';
};
exports.isRevokeMessage = isRevokeMessage;

/**
 * Mengekstrak kunci pesan yang ditarik dari pesan revoke (Anti-Delete Helper).
 */
const extractRevokeInfo = (msg) => {
    var _a, _b, _c;
    if (!(0, exports.isRevokeMessage)(msg)) return null;
    const protoMsg = ((_a = msg === null || msg === void 0 ? void 0 : msg.message) === null || _a === void 0 ? void 0 : _a.protocolMessage) ||
        ((_c = (_b = msg === null || msg === void 0 ? void 0 : msg.message) === null || _b === void 0 ? void 0 : _b.ephemeralMessage) === null || _c === void 0 ? void 0 : _c.message.protocolMessage);
    return {
        targetKey: protoMsg.key,
        revokedAt: msg.messageTimestamp
    };
};
exports.extractRevokeInfo = extractRevokeInfo;

/**
 * Mengirim pesan Menu / Card Interaktif dengan Gambar Header, Title, Subtitle, Body, Footer, dan Tombol Native Flow.
 * Persis seperti tampilan menu WhatsApp modern (noxleyss style).
 */
const sendInteractiveMenu = async (sock, jid, menuData = {}, options = {}) => {
    var _a;
    const {
        image,
        title = 'noxXza',
        subtitle = 'Indonesia',
        body = 'Teks menu',
        footer = '© noxXza.exe',
        buttons = [
            {
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({ display_text: '☰ menu', id: '.menu' })
            },
            {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({ display_text: '⌕ script', url: 'https://github.com' })
            }
        ]
    } = menuData;

    let headerData = {
        title,
        subtitle,
        hasMediaAttachment: false
    };

    if (image) {
        try {
            let imageInput = image;
            if (typeof image === 'string' && !image.startsWith('http://') && !image.startsWith('https://')) {
                const fs = require('fs');
                if (fs.existsSync(image)) {
                    imageInput = fs.readFileSync(image);
                }
            }
            if (typeof sock.waUploadToServer === 'function') {
                const media = await (0, messages_1.prepareWAMessageMedia)(
                    { image: imageInput },
                    { upload: sock.waUploadToServer }
                );
                headerData = {
                    title,
                    subtitle,
                    hasMediaAttachment: true,
                    imageMessage: media.imageMessage
                };
            }
        } catch (mediaErr) {
            headerData = {
                title,
                subtitle,
                hasMediaAttachment: false
            };
        }
    }

    const WAProto_1 = require("../../WAProto");
    const interactiveMsg = {
        viewOnceMessage: {
            message: {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
                interactiveMessage: WAProto_1.proto.Message.InteractiveMessage.create({
                    header: headerData,
                    body: {
                        text: body
                    },
                    footer: {
                        text: footer
                    },
                    nativeFlowMessage: {
                        buttons: buttons
                    }
                })
            }
        }
    };

    const fullMsg = (0, messages_1.generateWAMessageFromContent)(jid, interactiveMsg, {
        userJid: (_a = sock.user) === null || _a === void 0 ? void 0 : _a.id,
        ...options
    });

    await sock.relayMessage(jid, fullMsg.message, {
        messageId: fullMsg.key.id,
        ...options
    });

    return fullMsg;
};
exports.sendInteractiveMenu = sendInteractiveMenu;
