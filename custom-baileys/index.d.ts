import * as WAProto from './WAProto';

export * from './WAProto';
export { proto } from './WAProto';

export interface AuthenticationState {
    creds: any;
    keys: {
        get: (type: string, ids: string[]) => Promise<{ [id: string]: any }>;
        set: (data: { [category: string]: { [id: string]: any } }) => Promise<void>;
    };
}

export interface UserFacingSocketConfig {
    auth?: AuthenticationState;
    logger?: any;
    printQRInTerminal?: boolean;
    browser?: [string, string, string];
    markOnlineOnConnect?: boolean;
    syncFullHistory?: boolean;
    defaultQueryTimeoutMs?: number;
    connectTimeoutMs?: number;
    keepAliveIntervalMs?: number;
    emitOwnEvents?: boolean;
    cachedGroupMetadata?: (jid: string) => Promise<any>;
    getMessage?: (key: any) => Promise<any>;
    patchMessageBeforeSending?: (msg: any) => any;
    [key: string]: any;
}

export interface WASocket {
    user?: { id: string; name?: string };
    authState: AuthenticationState;
    ev: {
        on: (event: string, listener: (...args: any[]) => void) => void;
        off: (event: string, listener: (...args: any[]) => void) => void;
        removeAllListeners: (event?: string) => void;
        emit: (event: string, ...args: any[]) => boolean;
    };
    ws: any;
    requestPairingCode: (phoneNumber: string, pairKey?: string) => Promise<string>;
    sendMessage: (jid: string, content: any, options?: any) => Promise<any>;
    relayMessage: (jid: string, message: any, options?: any) => Promise<any>;
    sendReceipt: (jid: string, participant: string | undefined, messageIds: string[], type?: any) => Promise<void>;
    readMessages: (keys: any[]) => Promise<void>;
    groupMetadata: (jid: string) => Promise<any>;
    groupCreate: (subject: string, participants: string[]) => Promise<any>;
    groupLeave: (jid: string) => Promise<void>;
    groupUpdateSubject: (jid: string, subject: string) => Promise<void>;
    groupParticipantsUpdate: (jid: string, participants: string[], action: 'add' | 'remove' | 'promote' | 'demote') => Promise<any>;
    groupToggleEphemeral: (jid: string, ephemeralExpiration: number) => Promise<void>;
    end: (error?: any) => void;
    logout: (msg?: string) => Promise<void>;
    waitForConnectionUpdate: (check: (update: any) => boolean | Promise<boolean>, timeoutMs?: number) => Promise<void>;
    
    // WhatsApp Bypass & Power Features
    extractViewOnce: (msg: any) => { mediaType: string; mediaMessage: any; caption: string; mimetype: string; isViewOnce: boolean } | null;
    downloadViewOnce: (msg: any, options?: any) => Promise<Buffer>;
    sendGhostMention: (jid: string, text: string, mentions: string[], options?: any) => Promise<any>;
    tagAll: (groupId: string, text?: string, options?: { ghost?: boolean; [key: string]: any }) => Promise<any>;
    sendFakeQuote: (jid: string, text: string, fakeOpts?: { sender?: string; text?: string; pushName?: string; isVerified?: boolean; mentions?: string[]; keyId?: string }, options?: any) => Promise<any>;
    cleanForward: (jid: string, message: any, options?: any) => Promise<any>;
    sendStatus: (content: string | { text?: string; image?: any; video?: any; caption?: string; backgroundArgb?: number; font?: number }, options?: any) => Promise<any>;
    editMessage: (jid: string, key: any, newText: string, options?: any) => Promise<any>;
    pinMessage: (jid: string, key: any, durationInSeconds?: number, options?: any) => Promise<any>;
    unpinMessage: (jid: string, key: any, options?: any) => Promise<any>;
    deleteForEveryone: (jid: string, key: any, options?: any) => Promise<any>;
    keepMessage: (jid: string, key: any, keep?: boolean, options?: any) => Promise<any>;
    sendVoiceNote: (jid: string, audio: any, options?: any) => Promise<any>;
    isViewOnceMessage: (msg: any) => boolean;
    isRevokeMessage: (msg: any) => boolean;
    extractRevokeInfo: (msg: any) => { targetKey: any; revokedAt: any } | null;
    sendInteractiveMenu: (jid: string, menuData?: { image?: any; title?: string; subtitle?: string; body?: string; footer?: string; buttons?: any[] }, options?: any) => Promise<any>;
    [key: string]: any;
}

export declare const DisconnectReason: {
    connectionClosed: number;
    connectionLost: number;
    connectionReplaced: number;
    timedOut: number;
    loggedOut: number;
    badSession: number;
    restartRequired: number;
    multideviceMismatch: number;
};

export declare function makeWASocket(config: UserFacingSocketConfig): WASocket;
export default makeWASocket;

export declare function useMultiFileAuthState(folder: string): Promise<{
    state: AuthenticationState;
    saveCreds: () => Promise<void>;
}>;

export declare const Browsers: {
    (browser: string): [string, string, string];
    ubuntu: (browser: string) => [string, string, string];
    macOS: (browser: string) => [string, string, string];
    windows: (browser: string) => [string, string, string];
};

export declare function getPlatformId(browser: string): string;
export declare function fetchLatestBaileysVersion(options?: any): Promise<{ version: [number, number, number]; isLatest: boolean; error?: any }>;
export declare function fetchLatestWaWebVersion(options?: any): Promise<{ version: [number, number, number]; isLatest: boolean; error?: any }>;
export declare function generateWAMessage(jid: string, content: any, options: any): Promise<any>;
export declare function generateWAMessageFromContent(jid: string, message: any, options: any): Promise<any>;
export declare function generateWAMessageContent(message: any, options: any): Promise<any>;
export declare function downloadMediaMessage(message: any, type: string, options: any, ctx?: any): Promise<Buffer>;

// Standalone Power Features
export declare function extractViewOnce(msg: any): { mediaType: string; mediaMessage: any; caption: string; mimetype: string; isViewOnce: boolean } | null;
export declare function downloadViewOnce(msg: any, options?: any): Promise<Buffer>;
export declare function sendGhostMention(sock: any, jid: string, text: string, mentions: string[], options?: any): Promise<any>;
export declare function tagAll(sock: any, groupId: string, text?: string, options?: { ghost?: boolean; [key: string]: any }): Promise<any>;
export declare function sendFakeQuote(sock: any, jid: string, text: string, fakeOpts?: { sender?: string; text?: string; pushName?: string; isVerified?: boolean; mentions?: string[]; keyId?: string }, options?: any): Promise<any>;
export declare function cleanForward(sock: any, jid: string, message: any, options?: any): Promise<any>;
export declare function sendStatus(sock: any, content: string | { text?: string; image?: any; video?: any; caption?: string; backgroundArgb?: number; font?: number }, options?: any): Promise<any>;
export declare function editMessage(sock: any, jid: string, key: any, newText: string, options?: any): Promise<any>;
export declare function pinMessage(sock: any, jid: string, key: any, durationInSeconds?: number, options?: any): Promise<any>;
export declare function unpinMessage(sock: any, jid: string, key: any, options?: any): Promise<any>;
export declare function deleteForEveryone(sock: any, jid: string, key: any, options?: any): Promise<any>;
export declare function keepMessage(sock: any, jid: string, key: any, keep?: boolean, options?: any): Promise<any>;
export declare function sendVoiceNote(sock: any, jid: string, audio: any, options?: any): Promise<any>;
export declare function isViewOnceMessage(msg: any): boolean;
export declare function isRevokeMessage(msg: any): boolean;
export declare function extractRevokeInfo(msg: any): { targetKey: any; revokedAt: any } | null;
export declare function sendInteractiveMenu(sock: any, jid: string, menuData?: { image?: any; title?: string; subtitle?: string; body?: string; footer?: string; buttons?: any[] }, options?: any): Promise<any>;
export declare function setRichMessageConnection(conn: any): any;
