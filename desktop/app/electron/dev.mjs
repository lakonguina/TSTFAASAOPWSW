/**
 * 1-command local DEV launcher (`pnpm dev`):
 * 1. Compiles `tst_daemon` (debug)
 * 2. Starts Vite dev server on `http://localhost:1420`
 * 3. Launches Electron in DEV mode (`TSTFAASAOPWSW [DEV]`, ≤30s max delay)
 */

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '../..');

const cargo = spawnSync('cargo', ['build', '-p', 'tst_daemon'], {
  cwd: repoRoot,
  stdio: 'inherit',
});
if (cargo.status !== 0) {
  process.exit(cargo.status ?? 1);
}

const vite = spawn('npx', ['vite', '--port', '1420', '--strictPort'], {
  cwd: appDir,
  stdio: 'inherit',
});

function waitForVite(url, retries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (left <= 0) {
          reject(new Error('Vite dev server did not start in time'));
        } else {
          setTimeout(() => attempt(left - 1), 150);
        }
      });
    };
    attempt(retries);
  });
}

await waitForVite('http://localhost:1420');

const electronBin = path.join(appDir, 'node_modules', '.bin', 'electron');
const electron = spawn(electronBin, ['.'], {
  cwd: appDir,
  env: {
    ...process.env,
    TST_DEV_URL: 'http://localhost:1420',
  },
  stdio: 'inherit',
});

electron.on('exit', (code) => {
  vite.kill('SIGTERM');
  process.exit(code ?? 0);
});
