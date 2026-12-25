/**
 * @fileoverview Persistent Unix-socket RPC client and isolated `dorabora_daemon`
 * sidecar lifecycle manager for Desktop Linux.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SYSTEM_SOCKET = '/run/dorabora/daemon.sock';

class PersistentUnixClient {
  constructor() {
    this.socketPath = null;
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.connecting = null;
  }

  reset() {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
    }
    this.socket = null;
    this.socketPath = null;
    this.buffer = '';
    this.connecting = null;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      item.reject(new Error('daemon connection reset'));
    }
  }

  async ensureConnected(targetPath) {
    if (this.socket && !this.socket.destroyed && this.socketPath === targetPath) {
      return;
    }
    if (this.connecting && this.socketPath === targetPath) {
      await this.connecting;
      return;
    }
    this.reset();
    this.socketPath = targetPath;
    this.connecting = new Promise((resolve, reject) => {
      if (!targetPath || !fs.existsSync(targetPath)) {
        this.connecting = null;
        reject(new Error(`socket not found: ${targetPath}`));
        return;
      }
      const sock = net.createConnection(targetPath);
      const onConnectError = (err) => {
        this.connecting = null;
        reject(err);
      };
      sock.once('error', onConnectError);
      sock.once('connect', () => {
        sock.removeListener('error', onConnectError);
        this.socket = sock;
        this.connecting = null;
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('error', () => this.reset());
        sock.on('close', () => this.reset());
        resolve();
      });
    });
    await this.connecting;
  }

  onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      const pending = this.queue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        try {
          pending.resolve(JSON.parse(line));
        } catch (err) {
          pending.reject(err);
        }
      }
      nl = this.buffer.indexOf('\n');
    }
  }

  async request(targetPath, reqObj, timeoutMs = 3000) {
    await this.ensureConnected(targetPath);
    if (!this.socket || this.socket.destroyed) {
      throw new Error('daemon socket unavailable');
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((q) => q.timer === timer);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        // Tear down the socket on timeout so a late response never desynchronizes future IPC calls.
        this.reset();
        reject(new Error('daemon socket timeout'));
      }, timeoutMs);
      const entry = { resolve, reject, timer };
      this.queue.push(entry);
      try {
        this.socket.write(`${JSON.stringify(reqObj)}\n`);
      } catch (err) {
        clearTimeout(timer);
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        this.reset();
        reject(err);
      }
    });
  }
}

const MAX_FETCH_BYTES = 15 * 1024 * 1024; // 15 MiB

function isBlockedFetchHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

export function fetchUrlText(targetUrl, timeoutMs = 15000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      reject(new Error('Invalid URL'));
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new Error('Only HTTP(S) URLs are allowed'));
      return;
    }
    if (isBlockedFetchHost(parsed.hostname)) {
      reject(new Error('Blocked private or loopback host'));
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      parsed.toString(),
      {
        timeout: timeoutMs,
        headers: { 'User-Agent': 'Mozilla/5.0 Chrome/135.0.0.0' },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many redirects'));
            return;
          }
          fetchUrlText(
            new URL(res.headers.location, parsed.toString()).toString(),
            timeoutMs,
            redirectsLeft - 1,
          )
            .then(resolve)
            .catch(reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (c) => {
          totalBytes += c.length;
          if (totalBytes > MAX_FETCH_BYTES) {
            req.destroy();
            reject(new Error('Response exceeds 15 MiB limit'));
            return;
          }
          chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
    req.on('error', reject);
  });
}

export function probeSocketOnce(socketPath, reqObj = { op: 'ping' }, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!socketPath || !fs.existsSync(socketPath)) {
      resolve(null);
      return;
    }
    const client = net.createConnection(socketPath);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      resolve(null);
    }, timeoutMs);
    client.on('connect', () => client.write(`${JSON.stringify(reqObj)}\n`));
    client.on('data', (c) => {
      buf += c.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        client.end();
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch {
          resolve(null);
        }
      }
    });
    client.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

export function systemCandidateSockets() {
  if (process.env.DORABORA_SOCKET_PATH) {
    return [process.env.DORABORA_SOCKET_PATH];
  }
  const out = [SYSTEM_SOCKET];
  if (process.env.XDG_RUNTIME_DIR) {
    out.push(path.join(process.env.XDG_RUNTIME_DIR, 'dorabora.sock'));
  }
  return out;
}

function resolveDaemonBinary() {
  const candidates = [
    process.env.DORABORA_DAEMON_BIN,
    path.resolve(__dirname, '../../../target/debug/dorabora_daemon'),
    path.resolve(__dirname, '../../../target/release/dorabora_daemon'),
    path.join(process.resourcesPath || '', 'dorabora_daemon'),
    '/usr/bin/dorabora_daemon',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Manages connection to either system `dorabora_daemon` or a local sidecar. */
export class DaemonConnectionManager {
  constructor({ isDev }) {
    this.isDev = isDev;
    this.devUseSystemDaemon =
      isDev &&
      (process.env.DORABORA_USE_SYSTEM_DAEMON === '1' ||
        Boolean(process.env.DORABORA_SOCKET_PATH));
    this.client = new PersistentUnixClient();
    this.localProc = null;
    this.localSocketPath = null;
    this.cachedActiveTarget = null;
    this.cachedCosmeticScript = '';
    this.sidecarStartPromise = null;
  }

  ensureLocalSidecar() {
    if (this.localSocketPath && fs.existsSync(this.localSocketPath) && this.localProc) {
      return Promise.resolve(this.localSocketPath);
    }
    if (!this.sidecarStartPromise) {
      this.sidecarStartPromise = this.#startLocalSidecarOnce().finally(() => {
        this.sidecarStartPromise = null;
      });
    }
    return this.sidecarStartPromise;
  }

  async #startLocalSidecarOnce() {
    const bin = resolveDaemonBinary();
    if (!bin) {
      throw new Error('dorabora_daemon binary not found');
    }

    const stateDir = path.join(os.homedir(), '.local', 'share', 'dorabora');
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(
      stateDir,
      this.isDev ? 'dev-state.json' : 'state.json',
    );
    const runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    const sock = path.join(
      runtimeDir,
      this.isDev
        ? `dorabora-dev-${process.pid}.sock`
        : `dorabora-local-${process.pid}.sock`,
    );
    try {
      fs.unlinkSync(sock);
    } catch {}

    this.localProc = spawn(bin, [], {
      env: {
        ...process.env,
        DORABORA_STATE_PATH: stateFile,
        DORABORA_SOCKET_PATH: sock,
        DORABORA_DRY_RUN: '1',
        DORABORA_DEV_SANDBOX: this.isDev ? '1' : '0',
        DORABORA_PARENT_PID: String(process.pid),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.localProc.stderr?.on('data', () => {});
    this.localProc.on('exit', () => {
      this.localProc = null;
    });
    this.localSocketPath = sock;

    for (let i = 0; i < 40; i++) {
      const pong = await probeSocketOnce(sock);
      if (pong && pong.status === 'pong') {
        return sock;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('local dorabora_daemon sidecar failed to start');
  }

  async resolveActiveSocket(forceProbe = false) {
    if (
      this.cachedActiveTarget &&
      !forceProbe &&
      fs.existsSync(this.cachedActiveTarget.socket)
    ) {
      return this.cachedActiveTarget;
    }
    const wantSystem = !this.isDev || this.devUseSystemDaemon;
    if (wantSystem) {
      for (const sock of systemCandidateSockets()) {
        const pong = await probeSocketOnce(sock);
        if (pong && pong.status === 'pong') {
          this.cachedActiveTarget = { socket: sock, mode: 'daemon' };
          return this.cachedActiveTarget;
        }
      }
    }
    const localSock = await this.ensureLocalSidecar();
    this.cachedActiveTarget = { socket: localSock, mode: 'local' };
    return this.cachedActiveTarget;
  }

  async dispatch(reqObj, timeoutMs = 3000) {
    let effectiveReq = reqObj;
    if (this.isDev && this.devUseSystemDaemon) {
      if (reqObj.op === 'request_delay') {
        effectiveReq = { op: 'request_delay', minutes: 0 };
      } else if (reqObj.op === 'request_list_delay') {
        effectiveReq = {
          op: 'request_list_delay',
          list_id: reqObj.list_id,
          minutes: reqObj.minutes === null ? null : 0,
        };
      }
    }

    let target = await this.resolveActiveSocket(false);
    let resp;
    try {
      resp = await this.client.request(target.socket, effectiveReq, timeoutMs);
    } catch {
      target = await this.resolveActiveSocket(true);
      resp = await this.client.request(target.socket, effectiveReq, timeoutMs);
    }
    if (resp.status === 'error') {
      throw new Error(resp.message || 'daemon error');
    }
    return resp;
  }

  async refreshCosmeticScriptCache() {
    try {
      const resp = await this.dispatch({ op: 'get_cosmetic_script' });
      if (resp.status === 'cosmetic_script') {
        this.cachedCosmeticScript = resp.script || '';
      }
    } catch {}
  }

  async setDevSystemDaemon(enabled) {
    this.devUseSystemDaemon = Boolean(enabled);
    this.cachedActiveTarget = null;
    this.client.reset();
    await this.refreshCosmeticScriptCache();
  }

  shutdown() {
    this.client.reset();
    if (this.localProc) {
      try {
        this.localProc.kill('SIGTERM');
      } catch {}
    }
    if (this.localSocketPath) {
      try {
        fs.unlinkSync(this.localSocketPath);
      } catch {}
    }
  }
}
