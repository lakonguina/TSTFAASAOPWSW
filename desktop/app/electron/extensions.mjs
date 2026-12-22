/**
 * @fileoverview Chrome Web Store 1-click CRX2/CRX3 installer, unpacked loader,
 * anti-bypass manifest sanitizer, and toolbar popup host for Desktop Electron.
 *
 * Uses pure Node.js built-ins (`fs`, `https`, `zlib.inflateRawSync`) with zero
 * external npm dependencies. Strips `"proxy"` and `"vpnProvider"` permissions
 * from every installed extension so no VPN/proxy extension can bypass
 * TSTFAASAOPWSW domain blocking.
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { BrowserWindow, dialog } from 'electron';

const EXT_ID_RE = /^[a-p]{32}$/;
const FORBIDDEN_PERMISSIONS = new Set(['proxy', 'vpnProvider']);
const MAX_CRX_BYTES = 85 * 1024 * 1024;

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
 * Sanitizes `manifest.json` in `extDir` to strip VPN/proxy bypass permissions
 * and extracts normalized UI metadata.
 */
function sanitizeAndInspectExtension(extDir) {
  const manifestPath = path.join(extDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Selected folder does not contain a manifest.json file');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let mutated = false;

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
    const verifiedPath = path.join(
      extDir,
      '_metadata',
      'verified_contents.json',
    );
    if (fs.existsSync(verifiedPath)) {
      fs.rmSync(verifiedPath, { force: true });
    }
  }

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
    this.activePopupWin = null;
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
    return extApi.loadExtension(dir, { allowFileAccess: false });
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
    const zipBuf = unwrapCrxToZip(crxBuf);

    const targetDir = path.join(this.rootDir, storeId);
    fs.rmSync(targetDir, { recursive: true, force: true });
    extractZipBuffer(zipBuf, targetDir);

    const meta = sanitizeAndInspectExtension(targetDir);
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

  openPopup(id, hostWin, browserSession) {
    if (this.activePopupWin && !this.activePopupWin.isDestroyed()) {
      const prevId = this.activePopupWin.__tstExtId;
      this.activePopupWin.close();
      this.activePopupWin = null;
      if (prevId === id) {
        return false;
      }
    }

    const rec = this.records.get(id);
    if (!rec || !rec.enabled || !rec.runtimeId) {
      return false;
    }
    const targetRel = rec.meta.popupPath || rec.meta.optionsPath;
    if (!targetRel) {
      return false;
    }

    const popupUrl = `chrome-extension://${rec.runtimeId}/${targetRel}`;
    const width = 380;
    const height = 520;
    let x;
    let y;
    if (hostWin && !hostWin.isDestroyed()) {
      const bounds = hostWin.getBounds();
      x = Math.max(0, bounds.x + bounds.width - width - 16);
      y = bounds.y + 88;
    }

    const popup = new BrowserWindow({
      width,
      height,
      x,
      y,
      parent: hostWin ?? undefined,
      frame: false,
      resizable: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        session: browserSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    popup.__tstExtId = id;
    this.activePopupWin = popup;

    popup.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) {
        void Promise.resolve(this.checkUrlBlocked(url)).then((blocked) => {
          if (!blocked) {
            this.onOpenTab?.(hostWin, url);
          }
        });
      }
      if (!popup.isDestroyed()) {
        popup.close();
      }
      return { action: 'deny' };
    });

    popup.once('ready-to-show', () => {
      if (!popup.isDestroyed()) {
        popup.show();
        popup.focus();
      }
    });
    popup.on('blur', () => {
      if (!popup.isDestroyed()) {
        popup.close();
      }
    });
    popup.on('closed', () => {
      if (this.activePopupWin === popup) {
        this.activePopupWin = null;
      }
    });

    void popup.loadURL(popupUrl).catch(() => {
      if (!popup.isDestroyed()) {
        popup.close();
      }
    });
    return true;
  }
}
