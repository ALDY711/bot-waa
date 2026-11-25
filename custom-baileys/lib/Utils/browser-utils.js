"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getPlatformId = exports.Browsers = void 0;

const os = require("os");
const { proto } = require("../../WAProto/index.js"); 

const PLATFORM_MAP = {
    'aix': 'AIX',
    'darwin': 'Mac OS',
    'win32': 'Windows',
    'android': 'Android',
    'freebsd': 'FreeBSD',
    'openbsd': 'OpenBSD',
    'sunos': 'Solaris',
    'linux': undefined,  // Default ke Ubuntu untuk Linux
    'haiku': undefined,
    'cygwin': undefined,
    'netbsd': undefined
};

const Browsers = (browser = 'Chrome') => {
    const osName = PLATFORM_MAP[os.platform()] || 'Ubuntu';
    const osRelease = os.release();
    return [osName, browser, osRelease];
};
Browsers.ubuntu = (browser = 'Chrome') => ['Ubuntu', browser, '22.04.4'];
Browsers.macOS = (browser = 'Desktop') => ['Mac OS', browser, '14.4.1'];
Browsers.baileys = (browser = 'Chrome') => ['Baileys', browser, '6.5.0'];
Browsers.windows = (browser = 'Desktop') => ['Windows', browser, '10.0.22631'];
Browsers.appropriate = (browser = 'Chrome') => [PLATFORM_MAP[os.platform()] || 'Ubuntu', browser, os.release()];

exports.Browsers = Browsers;

const getPlatformId = (browser) => {
    const platformType = proto.DeviceProps.PlatformType[browser.toUpperCase()];
    return platformType ? platformType.toString() : '1'; // Default Chrome
};

exports.getPlatformId = getPlatformId;