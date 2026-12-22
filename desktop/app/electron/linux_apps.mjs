/**
 * @fileoverview Freedesktop XDG `.desktop` entry and icon-theme resolver for
 * Linux desktop applications (system packages, Flatpak, Snap, and user apps).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ICON_DATA_URI_CACHE = new Map();
const ICON_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
]);

let cachedUserIconDirs = null;

function sniffImageMime(buf, ext) {
  const byExt = ICON_MIME_BY_EXT.get(ext);
  if (byExt) return byExt;
  if (!buf || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  const head = buf.subarray(0, 256).toString('utf8').trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }
  return null;
}

function rankIconSubdir(name) {
  const lower = name.toLowerCase();
  if (lower === 'scalable') return 0;
  if (lower.startsWith('256')) return 1;
  if (lower.startsWith('192')) return 2;
  if (lower.startsWith('128')) return 3;
  if (lower.startsWith('512')) return 4;
  if (lower.startsWith('96')) return 5;
  if (lower.startsWith('64')) return 6;
  if (lower.startsWith('48')) return 7;
  if (lower === '0x0' || lower.startsWith('1024')) return 8;
  if (lower.startsWith('36') || lower.startsWith('32')) return 9;
  if (lower.startsWith('24') || lower.startsWith('22')) return 10;
  if (lower.startsWith('16')) return 11;
  if (lower.includes('symbolic')) return 30;
  return 15;
}

function rankThemeName(name) {
  const lower = name.toLowerCase();
  if (lower === 'hicolor') return 0;
  if (lower === 'papirus' || lower === 'papirus-dark') return 1;
  if (lower === 'adwaita') return 2;
  if (lower === 'breeze' || lower === 'yaru') return 3;
  return 5;
}

function getUserIconSearchDirs() {
  if (cachedUserIconDirs) return cachedUserIconDirs;
  const xdgDataHome =
    process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local/share');
  const extraXdg = (process.env.XDG_DATA_DIRS || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const roots = [
    ...new Set([
      xdgDataHome,
      '/usr/local/share',
      '/usr/share',
      '/var/lib/flatpak/exports/share',
      '/var/lib/snapd/desktop',
      ...extraXdg,
    ]),
  ];

  const iconRoots = [];
  const legacyHomeIcons = path.join(os.homedir(), '.icons');
  if (fs.existsSync(legacyHomeIcons)) iconRoots.push(legacyHomeIcons);
  for (const r of roots) {
    const ir = path.join(r, 'icons');
    if (fs.existsSync(ir)) iconRoots.push(ir);
  }

  const dirs = [];
  const symbolicDirs = [];
  const safeDirs = (p) => {
    try {
      return fs
        .readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== 'cursors')
        .map((d) => d.name);
    } catch {
      return [];
    }
  };

  for (const ir of iconRoots) {
    const themes = safeDirs(ir).sort(
      (a, b) => rankThemeName(a) - rankThemeName(b),
    );
    for (const theme of themes) {
      const tp = path.join(ir, theme);
      const sub1List = safeDirs(tp).sort(
        (a, b) => rankIconSubdir(a) - rankIconSubdir(b),
      );
      for (const sub1 of sub1List) {
        const p1 = path.join(tp, sub1);
        const isSym1 = sub1.toLowerCase().includes('symbolic');
        const sub2List = safeDirs(p1).sort(
          (a, b) => rankIconSubdir(a) - rankIconSubdir(b),
        );
        for (const sub2 of sub2List) {
          const p2 = path.join(p1, sub2);
          if (isSym1 || sub2.toLowerCase().includes('symbolic')) {
            symbolicDirs.push(p2);
          } else {
            dirs.push(p2);
          }
        }
        if (isSym1) symbolicDirs.push(p1);
        else dirs.push(p1);
      }
    }
    dirs.push(ir);
  }

  for (const r of roots) {
    const pix = path.join(r, 'pixmaps');
    if (fs.existsSync(pix)) dirs.push(pix);
  }
  dirs.push(...symbolicDirs);
  cachedUserIconDirs = dirs;
  return dirs;
}

function resolveDesktopIconPath(iconRaw) {
  const trimmed = String(iconRaw || '').trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) {
    try {
      return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()
        ? trimmed
        : null;
    } catch {
      return null;
    }
  }
  const ext = path.extname(trimmed).toLowerCase();
  const hasImgExt = ICON_MIME_BY_EXT.has(ext);
  const dirs = getUserIconSearchDirs();
  for (const dir of dirs) {
    if (hasImgExt) {
      const p = path.join(dir, trimmed);
      if (fs.existsSync(p)) return p;
    } else {
      for (const candidateExt of ['.png', '.svg', '.webp', '.ico']) {
        const p = path.join(dir, `${trimmed}${candidateExt}`);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  if (!hasImgExt && !trimmed.endsWith('-symbolic')) {
    for (const dir of dirs) {
      const p = path.join(dir, `${trimmed}-symbolic.svg`);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function tokenizeDesktopExec(execRaw) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (const ch of String(execRaw || '')) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseExecBasename(execRaw) {
  const tokens = tokenizeDesktopExec(execRaw);
  const ignored = new Set([
    'tst-desktop',
    'tst_daemon',
    'tstfaasaopwsw',
    'tstfaasaopwsw-desktop',
    'electron',
    'env',
    'sh',
    'bash',
    'dash',
    'zsh',
    'xdg-open',
    'gio',
    'gtk-launch',
    'dex',
  ]);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const base = path.basename(t).toLowerCase();
    if (base === 'env' || (t.includes('=') && !t.startsWith('/') && !t.startsWith('-'))) {
      continue;
    }
    if (t.startsWith('%')) continue;
    if (base === 'flatpak') {
      const cmdArg = tokens.slice(i + 1).find((a) => a.startsWith('--command='));
      if (cmdArg) {
        const cmdBase = path.basename(cmdArg.slice('--command='.length)).toLowerCase();
        if (cmdBase && !ignored.has(cmdBase)) return cmdBase;
      }
      const ref = [...tokens.slice(i + 1)]
        .reverse()
        .find((a) => !a.startsWith('-') && !a.startsWith('%') && a.includes('.'));
      if (ref) return ref.split('.').pop().toLowerCase();
      return null;
    }
    if (!base || ignored.has(base)) return null;
    return base;
  }
  return null;
}

function scanUserDesktopEntries() {
  const xdgDataHome =
    process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local/share');
  const appDirs = [
    path.join(xdgDataHome, 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
    '/var/lib/flatpak/exports/share/applications',
    '/var/lib/snapd/desktop/applications',
  ];
  const byId = new Map();
  for (const dir of appDirs) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.desktop')) continue;
      let text = '';
      try {
        text = fs.readFileSync(path.join(dir, f), 'utf8');
      } catch {
        continue;
      }
      let inEntry = false;
      let entryType = 'Application';
      let noDisplay = false;
      let hidden = false;
      let name = '';
      let exec = '';
      let icon = '';
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
          if (line === '[Desktop Entry]') {
            inEntry = true;
            continue;
          }
          if (inEntry) break;
          continue;
        }
        if (!inEntry) continue;
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim();
        if (k === 'Type' && v) entryType = v;
        else if (k === 'NoDisplay') noDisplay = v.toLowerCase() === 'true';
        else if (k === 'Hidden') hidden = v.toLowerCase() === 'true';
        else if (k === 'Name' && !name) name = v;
        else if (k === 'Exec' && !exec) exec = v;
        else if (k === 'Icon' && !icon) icon = v;
      }
      if (
        !inEntry ||
        entryType !== 'Application' ||
        noDisplay ||
        hidden ||
        !name ||
        !exec
      ) {
        continue;
      }
      const appId = parseExecBasename(exec);
      if (!appId || byId.has(appId)) continue;
      byId.set(appId, {
        app_id: appId,
        label: name,
        icon_path: resolveDesktopIconPath(icon),
      });
    }
  }
  return byId;
}

function resolveIconPayload(iconPath) {
  if (!iconPath || typeof iconPath !== 'string') {
    return { icon_url: null, icon_symbolic: false };
  }
  if (ICON_DATA_URI_CACHE.has(iconPath)) {
    return ICON_DATA_URI_CACHE.get(iconPath);
  }
  const empty = { icon_url: null, icon_symbolic: false };
  if (!path.isAbsolute(iconPath)) {
    ICON_DATA_URI_CACHE.set(iconPath, empty);
    return empty;
  }
  try {
    const stat = fs.statSync(iconPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 2 * 1024 * 1024) {
      ICON_DATA_URI_CACHE.set(iconPath, empty);
      return empty;
    }
    const buf = fs.readFileSync(iconPath);
    const ext = path.extname(iconPath).toLowerCase();
    const mime = sniffImageMime(buf, ext);
    if (!mime) {
      ICON_DATA_URI_CACHE.set(iconPath, empty);
      return empty;
    }
    const payload = {
      icon_url: `data:${mime};base64,${buf.toString('base64')}`,
      icon_symbolic: iconPath.endsWith('-symbolic.svg'),
    };
    ICON_DATA_URI_CACHE.set(iconPath, payload);
    return payload;
  } catch {
    ICON_DATA_URI_CACHE.set(iconPath, empty);
    return empty;
  }
}

/** Merges daemon-discovered apps with user-session XDG entries & base64 icons. */
export function buildMergedInstalledApps(daemonApps = []) {
  const userSessionMap = scanUserDesktopEntries();
  const merged = new Map();

  for (const item of daemonApps) {
    const sessionEntry = userSessionMap.get(item.app_id);
    const bestIconPath = item.icon_path || sessionEntry?.icon_path || null;
    merged.set(item.app_id, {
      app_id: item.app_id,
      label: item.label,
      ...resolveIconPayload(bestIconPath),
    });
  }
  for (const [appId, entry] of userSessionMap.entries()) {
    if (!merged.has(appId)) {
      merged.set(appId, {
        app_id: entry.app_id,
        label: entry.label,
        ...resolveIconPayload(entry.icon_path),
      });
    }
  }
  return [...merged.values()].sort((a, b) =>
    a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
  );
}
