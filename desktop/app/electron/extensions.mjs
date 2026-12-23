/**
 * @fileoverview Chrome Web Store 1-click CRX2/CRX3 installer, unpacked loader,
 * anti-bypass manifest sanitizer, and toolbar popup host for Desktop Electron.
 *
 * Uses pure Node.js built-ins (`fs`, `https`, `zlib.inflateRawSync`) with zero
 * external npm dependencies. Strips `"proxy"` and `"vpnProvider"` permissions
 * from every installed extension so no VPN/proxy extension can bypass
 * TSTFAASAOPWSW domain blocking.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { dialog, WebContentsView } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_PRELOAD_PATH = path.join(__dirname, 'extension_preload.cjs');
const EXT_ID_RE = /^[a-p]{32}$/;
const FORBIDDEN_PERMISSIONS = new Set(['proxy', 'vpnProvider']);
const MAX_CRX_BYTES = 85 * 1024 * 1024;

/** Computes the 32-char Chrome Extension ID (`a`..`p`) from DER RSA public key bytes. */
function computeExtensionIdFromPublicKey(pubKeyBytes) {
  const digest = crypto.createHash('sha256').update(pubKeyBytes).digest();
  let out = '';
  for (let i = 0; i < 16; i++) {
    const b = digest[i];
    out += String.fromCharCode(97 + ((b >> 4) & 0x0f));
    out += String.fromCharCode(97 + (b & 0x0f));
  }
  return out;
}

/** Reads a protobuf varint starting at `offset`, returning `[value, nextOffset]` or `null`. */
function readVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 35) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return [result >>> 0, pos];
    }
    shift += 7;
  }
  return null;
}

/**
 * Extracts the base64-encoded SubjectPublicKeyInfo RSA public key from a CRX2/CRX3
 * header so unpacked loading preserves the exact Chrome Web Store 32-char ID.
 */
function extractCrxPublicKeyBase64(buf, expectedStoreId) {
  if (buf.length < 16 || buf.subarray(0, 4).toString('ascii') !== 'Cr24') {
    return null;
  }
  const version = buf.readUInt32LE(4);
  if (version === 2) {
    const pubKeyLen = buf.readUInt32LE(8);
    if (16 + pubKeyLen <= buf.length && pubKeyLen > 0) {
      return buf.subarray(16, 16 + pubKeyLen).toString('base64');
    }
    return null;
  }
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    if (12 + headerLen > buf.length) return null;
    const header = buf.subarray(12, 12 + headerLen);
    let pos = 0;
    let firstCandidate = null;
    while (pos < header.length) {
      const tagRes = readVarint(header, pos);
      if (!tagRes) break;
      const [tag, afterTag] = tagRes;
      const wireType = tag & 0x07;
      if (wireType === 0) {
        const valRes = readVarint(header, afterTag);
        if (!valRes) break;
        pos = valRes[1];
      } else if (wireType === 2) {
        const lenRes = readVarint(header, afterTag);
        if (!lenRes) break;
        const [len, start] = lenRes;
        if (start + len > header.length) break;
        const proof = header.subarray(start, start + len);
        pos = start + len;
        // `AsymmetricKeyProof` has field 1 (`tag === 0x0a`) = `public_key` bytes.
        if (proof.length > 32 && proof[0] === 0x0a) {
          const pkLenRes = readVarint(proof, 1);
          if (pkLenRes && pkLenRes[1] + pkLenRes[0] <= proof.length) {
            const pk = proof.subarray(pkLenRes[1], pkLenRes[1] + pkLenRes[0]);
            if (!firstCandidate) firstCandidate = pk;
            if (
              expectedStoreId &&
              computeExtensionIdFromPublicKey(pk) === expectedStoreId
            ) {
              return pk.toString('base64');
            }
          }
        }
      } else {
        break;
      }
    }
    return firstCandidate ? firstCandidate.toString('base64') : null;
  }
  return null;
}

/** Downloads a binary buffer over HTTPS following up to 5 redirects. */
function downloadBinaryBuffer(urlStr, timeoutMs = 45000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      {
        headers: {
          'User-Agent': `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`,
          Accept: 'application/x-chrome-extension,*/*',
        },
      },
      (res) => {
        const code = res.statusCode ?? 0;
        if (
          [301, 302, 303, 307, 308].includes(code) &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          resolve(downloadBinaryBuffer(nextUrl, timeoutMs, redirectsLeft - 1));
          return;
        }
        if (code === 204) {
          res.resume();
          reject(
            new Error(
              'Extension CRX not offered by Chrome Web Store for this platform',
            ),
          );
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          reject(new Error(`Chrome Web Store HTTP ${code}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_CRX_BYTES) {
            req.destroy(new Error('Extension package exceeds 85 MB limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Chrome Web Store download timed out'));
    });
    req.on('error', reject);
  });
}

/** Strips CRX2/CRX3 envelope headers and returns the inner PKZIP slice. */
export function unwrapCrxToZip(buf) {
  if (buf.length < 16) {
    throw new Error('Invalid CRX archive (file too small)');
  }
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic === 'Cr24') {
    const version = buf.readUInt32LE(4);
    if (version === 2) {
      const pubKeyLen = buf.readUInt32LE(8);
      const sigLen = buf.readUInt32LE(12);
      const offset = 16 + pubKeyLen + sigLen;
      if (offset >= buf.length) {
        throw new Error('Corrupt CRX2 header');
      }
      return buf.subarray(offset);
    }
    if (version === 3) {
      const headerLen = buf.readUInt32LE(8);
      const offset = 12 + headerLen;
      if (offset >= buf.length) {
        throw new Error('Corrupt CRX3 header');
      }
      return buf.subarray(offset);
    }
    throw new Error(`Unsupported CRX version: ${version}`);
  }
  if (buf.readUInt32LE(0) === 0x04034b50) {
    return buf;
  }
  throw new Error('Unrecognized extension archive format');
}

/** Extracts a PKZIP buffer safely into `destDir` via the Central Directory. */
export function extractZipBuffer(zipBuf, destDir) {
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP payload inside CRX (missing EOCD)');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const resolvedRoot = path.resolve(destDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory entry');
    }
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const rawName = zipBuf
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const normalizedRel = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedRel) continue;
    const outPath = path.resolve(resolvedRoot, normalizedRel);
    if (
      outPath !== resolvedRoot &&
      !outPath.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      continue;
    }

    if (normalizedRel.endsWith('/')) {
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }

    if (
      localOffset + 30 > zipBuf.length ||
      zipBuf.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      throw new Error('Corrupt ZIP local file header');
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawData = zipBuf.subarray(dataStart, dataStart + compSize);

    let fileBytes;
    if (method === 0) {
      fileBytes = rawData;
    } else if (method === 8) {
      fileBytes = zlib.inflateRawSync(rawData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method}`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, fileBytes);
  }
}

/** Resolves `__MSG_key__` strings from `_locales/<locale>/messages.json`. */
function resolveLocalizedString(extDir, manifest, rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.startsWith('__MSG_')) {
    return String(rawValue ?? '');
  }
  const msgKey = rawValue.replace(/^__MSG_|__$/g, '');
  const candidateLocales = [
    manifest.default_locale,
    'en',
    'en_US',
    'fr',
  ].filter(Boolean);
  for (const loc of candidateLocales) {
    const msgPath = path.join(extDir, '_locales', loc, 'messages.json');
    if (!fs.existsSync(msgPath)) continue;
    try {
      const messages = JSON.parse(fs.readFileSync(msgPath, 'utf8'));
      const direct = messages[msgKey]?.message;
      if (direct) return String(direct);
      const lowerKey = msgKey.toLowerCase();
      for (const [k, v] of Object.entries(messages)) {
        if (k.toLowerCase() === lowerKey && v?.message) {
          return String(v.message);
        }
      }
    } catch {}
  }
  return rawValue;
}

/** Reads the sharpest available extension icon as a `data:` URI for the WebUI. */
function readExtensionIconDataUrl(extDir, manifest) {
  const iconMaps = [
    manifest.icons,
    manifest.action?.default_icon,
    manifest.browser_action?.default_icon,
  ];
  let relIcon = null;
  for (const map of iconMaps) {
    if (!map) continue;
    if (typeof map === 'string') {
      relIcon = map;
      break;
    }
    if (typeof map === 'object') {
      relIcon =
        map['128'] ||
        map['64'] ||
        map['48'] ||
        map['32'] ||
        map['16'] ||
        Object.values(map)[0] ||
        null;
      if (relIcon) break;
    }
  }
  if (!relIcon) return null;
  const fullPath = path.resolve(extDir, String(relIcon).replace(/^\/+/, ''));
  if (!fullPath.startsWith(`${path.resolve(extDir)}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(fullPath)) return null;
  try {
    const bytes = fs.readFileSync(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const mime =
      ext === '.svg'
        ? 'image/svg+xml'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : 'image/png';
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Generates an idempotent MV3 API compatibility shim that fills only missing
 * Chrome Extension namespaces/methods in Electron 35 (service workers & pages)
 * while preserving 100% of Electron's native implementations.
 */
export function buildMv3CompatShimSource() {
  return `(function __tstInitMv3Compat() {
  const g = typeof globalThis !== 'undefined' ? globalThis : self;
  if (!g.chrome || g.__tstMv3Shimmed) return;
  g.__tstMv3Shimmed = true;
  const c = g.chrome;

  const ev = () => {
    const set = new Set();
    return {
      addListener(fn) { if (typeof fn === 'function') set.add(fn); },
      removeListener(fn) { set.delete(fn); },
      hasListener(fn) { return set.has(fn); },
      hasListeners() { return set.size > 0; },
    };
  };

  const out = (val, cb) => {
    const p = Promise.resolve(val);
    if (typeof cb === 'function') {
      p.then((v) => cb(v));
      return undefined;
    }
    return p;
  };

  const fill = (target, defaults) => {
    for (const [k, v] of Object.entries(defaults)) {
      if (target[k] === undefined) target[k] = v;
    }
    return target;
  };

  const mockWin = {
    id: 1,
    focused: true,
    alwaysOnTop: false,
    incognito: false,
    type: 'normal',
    state: 'normal',
  };

  c.permissions = fill(c.permissions || {}, {
    onAdded: ev(),
    onRemoved: ev(),
    contains: (_p, cb) => out(true, cb),
    getAll: (cb) => out({ permissions: [], origins: ['<all_urls>'] }, cb),
    request: (_p, cb) => out(true, cb),
    remove: (_p, cb) => out(true, cb),
  });

  c.windows = fill(c.windows || {}, {
    WINDOW_ID_NONE: -1,
    WINDOW_ID_CURRENT: -2,
    onCreated: ev(),
    onRemoved: ev(),
    onFocusChanged: ev(),
    onBoundsChanged: ev(),
    get: (_id, o, cb) => out(mockWin, typeof o === 'function' ? o : cb),
    getCurrent: (o, cb) => out(mockWin, typeof o === 'function' ? o : cb),
    getLastFocused: (o, cb) => out(mockWin, typeof o === 'function' ? o : cb),
    getAll: (o, cb) => out([mockWin], typeof o === 'function' ? o : cb),
    create: (_d, cb) => out(mockWin, cb),
    update: (_id, _i, cb) => out(mockWin, cb),
    remove: (_id, cb) => out(undefined, cb),
  });

  c.commands = fill(c.commands || {}, {
    onCommand: ev(),
    getAll: (cb) => out([], cb),
  });

  c.contextMenus = fill(c.contextMenus || {}, {
    onClicked: ev(),
    create: (_p, cb) => { if (typeof cb === 'function') cb(); return 'menu'; },
    update: (_id, _p, cb) => out(undefined, cb),
    remove: (_id, cb) => out(undefined, cb),
    removeAll: (cb) => out(undefined, cb),
  });

  c.alarms = fill(c.alarms || {}, {
    onAlarm: ev(),
    create: (_n, _i, cb) => out(undefined, typeof _i === 'function' ? _i : cb),
    get: (_n, cb) => out(undefined, typeof _n === 'function' ? _n : cb),
    getAll: (cb) => out([], cb),
    clear: (_n, cb) => out(true, typeof _n === 'function' ? _n : cb),
    clearAll: (cb) => out(true, cb),
  });

  c.declarativeNetRequest = fill(c.declarativeNetRequest || {}, {
    MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
    MAX_NUMBER_OF_SESSION_RULES: 5000,
    MAX_NUMBER_OF_REGEX_RULES: 1000,
    DYNAMIC_RULESET_ID: '_dynamic',
    SESSION_RULESET_ID: '_session',
    onRuleMatchedDebug: ev(),
    getDynamicRules: (f, cb) => out([], typeof f === 'function' ? f : cb),
    getSessionRules: (f, cb) => out([], typeof f === 'function' ? f : cb),
    updateDynamicRules: (_o, cb) => out(undefined, cb),
    updateSessionRules: (_o, cb) => out(undefined, cb),
    getEnabledRulesets: (cb) => out([], cb),
    updateEnabledRulesets: (_o, cb) => out(undefined, cb),
    updateStaticRules: (_o, cb) => out(undefined, cb),
    getDisabledRuleIds: (_o, cb) => out([], cb),
    getAvailableStaticRuleCount: (cb) => out(300000, cb),
    isRegexSupported: (_o, cb) => out({ isSupported: true }, cb),
    setExtensionActionOptions: (_o, cb) => out(undefined, cb),
    getMatchedRules: (f, cb) => out({ rulesMatchedInfo: [] }, typeof f === 'function' ? f : cb),
  });

  c.webNavigation = fill(c.webNavigation || {}, {
    onBeforeNavigate: ev(),
    onCommitted: ev(),
    onDOMContentLoaded: ev(),
    onCompleted: ev(),
    onErrorOccurred: ev(),
    onCreatedNavigationTarget: ev(),
    onReferenceFragmentUpdated: ev(),
    onTabReplaced: ev(),
    onHistoryStateUpdated: ev(),
    getFrame: (_d, cb) => out(null, cb),
    getAllFrames: (_d, cb) => out([], cb),
  });

  c.notifications = fill(c.notifications || {}, {
    onClicked: ev(),
    onButtonClicked: ev(),
    onClosed: ev(),
    create: (id, _o, cb) => out(typeof id === 'string' ? id : 'n1', typeof _o === 'function' ? _o : cb),
    update: (_id, _o, cb) => out(true, cb),
    clear: (_id, cb) => out(true, cb),
    getAll: (cb) => out({}, cb),
  });

  c.sidePanel = fill(c.sidePanel || {}, {
    setOptions: (_o, cb) => out(undefined, cb),
    getOptions: (_o, cb) => out({ enabled: false }, typeof _o === 'function' ? _o : cb),
    setPanelBehavior: (_b, cb) => out(undefined, cb),
    getPanelBehavior: (cb) => out({ openPanelOnActionClick: false }, cb),
    open: (_o, cb) => out(undefined, cb),
  });

  c.offscreen = fill(c.offscreen || {}, {
    Reason: {
      AUDIO_PLAYBACK: 'AUDIO_PLAYBACK',
      BLOBS: 'BLOBS',
      CLIPBOARD: 'CLIPBOARD',
      DOM_PARSER: 'DOM_PARSER',
      DOM_SCRAPING: 'DOM_SCRAPING',
      IFRAME_SCRIPTING: 'IFRAME_SCRIPTING',
      LOCAL_STORAGE: 'LOCAL_STORAGE',
      MATCH_MEDIA: 'MATCH_MEDIA',
      TESTING: 'TESTING',
      USER_MEDIA: 'USER_MEDIA',
      WEB_RTC: 'WEB_RTC',
      WORKERS: 'WORKERS',
    },
    createDocument: (_p, cb) => out(undefined, cb),
    closeDocument: (cb) => out(undefined, cb),
    hasDocument: (cb) => out(false, cb),
  });

  c.idle = fill(c.idle || {}, {
    onStateChanged: ev(),
    queryState: (_i, cb) => out('active', cb),
    setDetectionInterval: () => {},
  });

  c.cookies = fill(c.cookies || {}, {
    onChanged: ev(),
    get: (_d, cb) => out(null, cb),
    getAll: (_d, cb) => out([], cb),
    set: (_d, cb) => out(null, cb),
    remove: (_d, cb) => out(null, cb),
    getAllCookieStores: (cb) => out([{ id: '0', tabIds: [] }], cb),
  });

  c.action = fill(c.action || {}, {
    onClicked: ev(),
    setBadgeText: (_d, cb) => out(undefined, cb),
    getBadgeText: (_d, cb) => out('', cb),
    setBadgeBackgroundColor: (_d, cb) => out(undefined, cb),
    setBadgeTextColor: (_d, cb) => out(undefined, cb),
    setIcon: (_d, cb) => out(undefined, cb),
    setTitle: (_d, cb) => out(undefined, cb),
    getTitle: (_d, cb) => out('', cb),
    setPopup: (_d, cb) => out(undefined, cb),
    getPopup: (_d, cb) => out('', cb),
    enable: (_id, cb) => out(undefined, typeof _id === 'function' ? _id : cb),
    disable: (_id, cb) => out(undefined, typeof _id === 'function' ? _id : cb),
    isEnabled: (_id, cb) => out(true, typeof _id === 'function' ? _id : cb),
  });

  c.scripting = fill(c.scripting || {}, {
    getRegisteredContentScripts: (f, cb) => out([], typeof f === 'function' ? f : cb),
    registerContentScripts: (_s, cb) => out(undefined, cb),
    unregisterContentScripts: (f, cb) => out(undefined, typeof f === 'function' ? f : cb),
    updateContentScripts: (_s, cb) => out(undefined, cb),
    insertCSS: (_i, cb) => out(undefined, cb),
    removeCSS: (_i, cb) => out(undefined, cb),
    executeScript: (_i, cb) => out([], cb),
  });

  if (c.storage) {
    const makeMemArea = () => {
      const mem = new Map();
      return {
        onChanged: ev(),
        get(keys, cb) {
          const obj = {};
          if (keys == null) {
            for (const [k, v] of mem.entries()) obj[k] = v;
          } else if (typeof keys === 'string') {
            if (mem.has(keys)) obj[keys] = mem.get(keys);
          } else if (Array.isArray(keys)) {
            for (const k of keys) if (mem.has(k)) obj[k] = mem.get(k);
          } else if (typeof keys === 'object') {
            for (const [k, def] of Object.entries(keys)) {
              obj[k] = mem.has(k) ? mem.get(k) : def;
            }
          }
          return out(obj, typeof keys === 'function' ? keys : cb);
        },
        set(items, cb) {
          if (items && typeof items === 'object') {
            for (const [k, v] of Object.entries(items)) mem.set(k, v);
          }
          return out(undefined, cb);
        },
        remove(keys, cb) {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) mem.delete(k);
          return out(undefined, cb);
        },
        clear(cb) {
          mem.clear();
          return out(undefined, cb);
        },
        getBytesInUse(_k, cb) {
          return out(0, typeof _k === 'function' ? _k : cb);
        },
        setAccessLevel(_o, cb) {
          return out(undefined, cb);
        },
      };
    };
    if (!c.storage.session) c.storage.session = makeMemArea();
    if (!c.storage.managed) c.storage.managed = makeMemArea();
    if (!c.storage.sync && c.storage.local) c.storage.sync = c.storage.local;
  }

  if (c.tabs) {
    fill(c.tabs, {
      getCurrent: (cb) => out(undefined, cb),
      create: (p, cb) => out({ id: 1, windowId: 1, index: 0, active: true, url: p?.url || '' }, cb),
      remove: (_ids, cb) => out(undefined, cb),
      discard: (_id, cb) => out(undefined, typeof _id === 'function' ? _id : cb),
      duplicate: (_id, cb) => out(undefined, cb),
    });
    if (typeof c.tabs.query === 'function' && !c.tabs.query.__tstWrapped) {
      const origQ = c.tabs.query.bind(c.tabs);
      const wrappedQ = (q, cb) => {
        const p = origQ({}).then((all) => {
          const web = (Array.isArray(all) ? all : []).filter(
            (t) => !String(t?.url || '').startsWith('chrome-extension://') && !String(t?.url || '').startsWith('devtools://'),
          );
          const norm = web.map((t, i) => ({
            ...t,
            windowId: 1,
            index: i,
            active: i === 0,
            highlighted: i === 0,
            selected: i === 0,
          }));
          return q && typeof q.active === 'boolean'
            ? norm.filter((t) => t.active === q.active)
            : norm;
        });
        return out(p, cb);
      };
      wrappedQ.__tstWrapped = true;
      c.tabs.query = wrappedQ;
    }
  }
})();`;
}

function patchServiceWorkerWithMv3Shim(extDir, manifest) {
  const swRel = manifest.background?.service_worker;
  if (typeof swRel !== 'string' || !swRel.trim()) return;
  const root = path.resolve(extDir);
  const swPath = path.resolve(root, swRel.replace(/^\/+/, ''));
  if (!swPath.startsWith(`${root}${path.sep}`) || !fs.existsSync(swPath)) {
    return;
  }
  const shimName = 'tst-mv3-compat.js';
  const shimPath = path.join(root, shimName);
  fs.writeFileSync(shimPath, `${buildMv3CompatShimSource()}\n`);

  const existing = fs.readFileSync(swPath, 'utf8');
  if (existing.includes(shimName)) return;

  const isModule = manifest.background?.type === 'module';
  const header = isModule
    ? `import '/${shimName}';\n`
    : `importScripts('/${shimName}');\n`;
  fs.writeFileSync(swPath, `${header}${existing}`);
}
function sanitizeAndInspectExtension(extDir, crxPublicKeyBase64 = null) {
  const manifestPath = path.join(extDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Selected folder does not contain a manifest.json file');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let mutated = false;

  if (crxPublicKeyBase64 && !manifest.key) {
    manifest.key = crxPublicKeyBase64;
    mutated = true;
  }

  for (const field of ['permissions', 'optional_permissions']) {
    if (Array.isArray(manifest[field])) {
      const filtered = manifest[field].filter(
        (p) => typeof p !== 'string' || !FORBIDDEN_PERMISSIONS.has(p),
      );
      if (filtered.length !== manifest[field].length) {
        manifest[field] = filtered;
        mutated = true;
      }
    }
  }

  if (mutated) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  // Always strip `_metadata` (`verified_contents.json` / `computed_hashes.json`) on
  // unpacked directories so Chromium's ContentVerifier never blocks popup.js / sw.js.
  const metadataDir = path.join(extDir, '_metadata');
  if (fs.existsSync(metadataDir)) {
    fs.rmSync(metadataDir, { recursive: true, force: true });
  }

  // Inject non-destructive MV3 namespace polyfill into background service worker
  // so extensions using chrome.permissions / chrome.windows / chrome.storage.session boot cleanly.
  try {
    patchServiceWorkerWithMv3Shim(extDir, manifest);
  } catch {}

  const popupRel =
    manifest.action?.default_popup ||
    manifest.browser_action?.default_popup ||
    null;
  const optionsRel =
    manifest.options_ui?.page || manifest.options_page || null;

  return {
    name:
      resolveLocalizedString(extDir, manifest, manifest.name) || 'Extension',
    version: String(manifest.version || '1.0'),
    description: resolveLocalizedString(
      extDir,
      manifest,
      manifest.description || '',
    ),
    iconDataUrl: readExtensionIconDataUrl(extDir, manifest),
    popupPath: popupRel ? String(popupRel).replace(/^\/+/, '') : null,
    optionsPath: optionsRel ? String(optionsRel).replace(/^\/+/, '') : null,
  };
}

/** Manages installed Chrome Extensions across restarts for a Chromium session. */
export class ExtensionManager {
  constructor({ userDataDir, checkUrlBlocked, onOpenTab, onChanged }) {
    this.rootDir = path.join(userDataDir, 'extensions');
    this.registryPath = path.join(this.rootDir, 'registry.json');
    this.checkUrlBlocked = checkUrlBlocked;
    this.onOpenTab = onOpenTab;
    this.onChanged = onChanged;
    /** @type {Map<string, { id: string, dir: string, enabled: boolean, source: 'webstore' | 'unpacked', runtimeId: string | null, meta: object }>} */
    this.records = new Map();
    this.activePopup = null;
    this.lastActiveGuestId = null;
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  loadRegistryFromDisk() {
    if (!fs.existsSync(this.registryPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  saveRegistryToDisk() {
    const serialized = [...this.records.values()].map((r) => ({
      id: r.id,
      dir: r.dir,
      enabled: r.enabled,
      source: r.source,
    }));
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.registryPath, JSON.stringify(serialized, null, 2));
  }

  async loadIntoSession(browserSession, dir) {
    const extApi = browserSession.extensions ?? browserSession;
    const loaded = await extApi.loadExtension(dir, { allowFileAccess: true });
    if (loaded?.id) {
      this.wakeExtensionServiceWorker(browserSession, loaded.id);
    }
    return loaded;
  }

  wakeExtensionServiceWorker(browserSession, runtimeId) {
    try {
      const sw = browserSession.serviceWorkers;
      if (sw && typeof sw.startWorkerForScope === 'function') {
        void sw
          .startWorkerForScope(`chrome-extension://${runtimeId}/`)
          .catch(() => {});
      }
    } catch {}
  }

  unloadFromSession(browserSession, runtimeId) {
    if (!runtimeId) return;
    try {
      const extApi = browserSession.extensions ?? browserSession;
      extApi.removeExtension(runtimeId);
    } catch {}
  }

  async init(browserSession) {
    const entries = this.loadRegistryFromDisk();
    for (const entry of entries) {
      if (!entry?.id || !entry?.dir || !fs.existsSync(entry.dir)) continue;
      try {
        const meta = sanitizeAndInspectExtension(entry.dir);
        let runtimeId = null;
        if (entry.enabled !== false) {
          const loaded = await this.loadIntoSession(browserSession, entry.dir);
          runtimeId = loaded?.id ?? null;
        }
        this.records.set(entry.id, {
          id: entry.id,
          dir: entry.dir,
          enabled: entry.enabled !== false && runtimeId !== null,
          source: entry.source === 'unpacked' ? 'unpacked' : 'webstore',
          runtimeId,
          meta,
        });
      } catch {}
    }
    this.saveRegistryToDisk();
  }

  listExtensions() {
    return [...this.records.values()].map((r) => ({
      id: r.id,
      runtimeId: r.runtimeId,
      name: r.meta.name,
      version: r.meta.version,
      description: r.meta.description,
      iconUrl: r.meta.iconDataUrl,
      enabled: r.enabled,
      source: r.source,
      hasPopup: Boolean(r.meta.popupPath),
      hasOptions: Boolean(r.meta.optionsPath),
    }));
  }

  async installFromWebStore(rawId, browserSession) {
    const storeId = String(rawId ?? '')
      .trim()
      .toLowerCase();
    if (!EXT_ID_RE.test(storeId)) {
      throw new Error('Invalid Chrome Web Store extension ID');
    }

    const existing = this.records.get(storeId);
    if (existing?.runtimeId) {
      this.unloadFromSession(browserSession, existing.runtimeId);
    }

    const crxQuery = encodeURIComponent(
      `id=${storeId}&installsource=ondemand&uc`,
    );
    const crxUrl = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${process.versions.chrome}&acceptformat=crx2,crx3&x=${crxQuery}`;
    const crxBuf = await downloadBinaryBuffer(crxUrl);
    const crxPubKey = extractCrxPublicKeyBase64(crxBuf, storeId);
    const zipBuf = unwrapCrxToZip(crxBuf);

    const targetDir = path.join(this.rootDir, storeId);
    fs.rmSync(targetDir, { recursive: true, force: true });
    extractZipBuffer(zipBuf, targetDir);

    const meta = sanitizeAndInspectExtension(targetDir, crxPubKey);
    const loaded = await this.loadIntoSession(browserSession, targetDir);

    this.records.set(storeId, {
      id: storeId,
      dir: targetDir,
      enabled: true,
      source: 'webstore',
      runtimeId: loaded.id,
      meta,
    });
    this.saveRegistryToDisk();
    const list = this.listExtensions();
    this.onChanged?.(list);
    return list;
  }

  async installUnpacked(hostWin, browserSession) {
    const { canceled, filePaths } = await dialog.showOpenDialog(
      hostWin ?? undefined,
      {
        title: 'Select unpacked extension folder (with manifest.json)',
        properties: ['openDirectory'],
      },
    );
    if (canceled || !filePaths?.[0]) {
      return this.listExtensions();
    }
    const srcDir = filePaths[0];
    if (!fs.existsSync(path.join(srcDir, 'manifest.json'))) {
      throw new Error('Folder does not contain manifest.json');
    }

    const slug = path
      .basename(srcDir)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '');
    const id = `unpacked-${slug || Date.now()}`;
    const existing = this.records.get(id);
    if (existing?.runtimeId) {
      this.unloadFromSession(browserSession, existing.runtimeId);
    }

    const destDir = path.join(this.rootDir, id);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(srcDir, destDir, { recursive: true });

    const meta = sanitizeAndInspectExtension(destDir);
    const loaded = await this.loadIntoSession(browserSession, destDir);

    this.records.set(id, {
      id,
      dir: destDir,
      enabled: true,
      source: 'unpacked',
      runtimeId: loaded.id,
      meta,
    });
    this.saveRegistryToDisk();
    const list = this.listExtensions();
    this.onChanged?.(list);
    return list;
  }

  async setEnabled(id, enabled, browserSession) {
    const rec = this.records.get(id);
    if (!rec) return this.listExtensions();
    if (enabled && !rec.enabled) {
      const loaded = await this.loadIntoSession(browserSession, rec.dir);
      rec.runtimeId = loaded.id;
      rec.enabled = true;
    } else if (!enabled && rec.enabled) {
      this.unloadFromSession(browserSession, rec.runtimeId);
      rec.runtimeId = null;
      rec.enabled = false;
    }
    this.saveRegistryToDisk();
    const list = this.listExtensions();
    this.onChanged?.(list);
    return list;
  }

  remove(id, browserSession) {
    const rec = this.records.get(id);
    if (!rec) return this.listExtensions();
    if (rec.runtimeId) {
      this.unloadFromSession(browserSession, rec.runtimeId);
    }
    this.records.delete(id);
    if (
      rec.dir.startsWith(`${path.resolve(this.rootDir)}${path.sep}`) &&
      fs.existsSync(rec.dir)
    ) {
      fs.rmSync(rec.dir, { recursive: true, force: true });
    }
    this.saveRegistryToDisk();
    const list = this.listExtensions();
    this.onChanged?.(list);
    return list;
  }

  closePopup() {
    const cur = this.activePopup;
    if (!cur) return;
    this.activePopup = null;
    try {
      if (cur.hostWin && !cur.hostWin.isDestroyed()) {
        cur.hostWin.contentView.removeChildView(cur.view);
      }
    } catch {}
    try {
      if (!cur.view.webContents.isDestroyed()) {
        cur.view.webContents.close();
      }
    } catch {}
  }

  resizeActivePopup(width, height) {
    const cur = this.activePopup;
    if (!cur || !cur.hostWin || cur.hostWin.isDestroyed()) return;
    const winBounds = cur.hostWin.getContentBounds();
    const w = Math.min(Math.max(280, Math.round(width)), Math.max(300, winBounds.width - 24));
    const h = Math.min(Math.max(150, Math.round(height)), Math.max(200, winBounds.height - 96));
    const anchorRight = cur.anchorX ?? winBounds.width - 16;
    const anchorTop = cur.anchorY ?? 84;
    const x = Math.max(12, Math.min(winBounds.width - w - 12, anchorRight - w));
    const y = Math.max(44, Math.min(winBounds.height - h - 12, anchorTop));
    cur.view.setBounds({ x, y, width: w, height: h });
  }

  openPopup(id, hostWin, browserSession, { activeGuestId = null, anchor = null } = {}) {
    if (activeGuestId) {
      this.lastActiveGuestId = Number(activeGuestId);
    }
    if (this.activePopup) {
      const prevId = this.activePopup.extId;
      this.closePopup();
      if (prevId === id) {
        return false;
      }
    }

    const rec = this.records.get(id);
    if (!rec || !rec.enabled || !rec.runtimeId) {
      return false;
    }

    this.wakeExtensionServiceWorker(browserSession, rec.runtimeId);

    if (!rec.meta.popupPath) {
      if (rec.meta.optionsPath && hostWin && !hostWin.isDestroyed()) {
        this.onOpenTab?.(
          hostWin,
          `chrome-extension://${rec.runtimeId}/${rec.meta.optionsPath}`,
        );
        return false;
      }
      return false;
    }

    if (!hostWin || hostWin.isDestroyed()) {
      return false;
    }

    const popupUrl = `chrome-extension://${rec.runtimeId}/${rec.meta.popupPath}`;
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        preload: EXT_PRELOAD_PATH,
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    hostWin.contentView.addChildView(view);

    this.activePopup = {
      extId: id,
      hostWin,
      view,
      anchorX: Number.isFinite(anchor?.x) ? Math.round(anchor.x) : null,
      anchorY: Number.isFinite(anchor?.y) ? Math.round(anchor.y) : null,
    };
    this.resizeActivePopup(340, 220);

    view.webContents.setWindowOpenHandler(({ url }) => {
      if (
        url.startsWith('http://') ||
        url.startsWith('https://') ||
        url.startsWith('chrome-extension://')
      ) {
        void Promise.resolve(this.checkUrlBlocked(url)).then((blocked) => {
          if (!blocked) {
            this.onOpenTab?.(hostWin, url);
          }
        });
      }
      this.closePopup();
      return { action: 'deny' };
    });

    view.webContents.on('will-navigate', (ev, targetUrl) => {
      if (!targetUrl.startsWith(`chrome-extension://${rec.runtimeId}/`)) {
        ev.preventDefault();
        if (
          targetUrl.startsWith('http://') ||
          targetUrl.startsWith('https://')
        ) {
          void Promise.resolve(this.checkUrlBlocked(targetUrl)).then(
            (blocked) => {
              if (!blocked) {
                this.onOpenTab?.(hostWin, targetUrl);
              }
            },
          );
        }
        this.closePopup();
      }
    });

    view.webContents.on('before-input-event', (ev, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        ev.preventDefault();
        this.closePopup();
      }
    });

    void view.webContents.loadURL(popupUrl).catch(() => {
      this.closePopup();
    });
    return true;
  }
}
