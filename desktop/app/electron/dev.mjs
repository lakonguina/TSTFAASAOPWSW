/**
 * 1-command local DEV launcher (`pnpm --dir desktop/app dev`):
 * 1. Compiles `dorabora_daemon` (debug)
 * 2. Starts Vite HMR dev server on the shared `ui/` package (`http://127.0.0.1:5173`)
 * 3. Launches Electron in isolated DEV sandbox mode (`≤30s` max reflection delay)
 */

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '../..');
const uiDir = path.resolve(repoRoot, 'ui');

const cargo = spawnSync('cargo', ['build', '-p', 'dorabora_daemon'], {
  cwd: repoRoot,
  stdio: 'inherit',
});
if (cargo.status !== 0) {
  process.exit(cargo.status ?? 1);
}

const vite = spawn(
  'pnpm',
  ['--dir', uiDir, 'exec', 'vite', '--host', '127.0.0.1', '--port', '5173', '--strictPort'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
  },
);

function waitForVite(url, retries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (left <= 0) {
          reject(new Error('Shared UI Vite dev server did not start in time'));
        } else {
          setTimeout(() => attempt(left - 1), 150);
        }
      });
    };
    attempt(retries);
  });
}

await waitForVite('http://127.0.0.1:5173');

const electronBin = path.join(appDir, 'node_modules', '.bin', 'electron');
const electron = spawn(electronBin, ['.', '--ozone-platform-hint=auto'], {
  cwd: appDir,
  env: {
    ...process.env,
    ELECTRON_OZONE_PLATFORM_HINT: 'auto',
    DORABORA_DEV_URL: 'http://127.0.0.1:5173',
  },
  stdio: 'inherit',
});

electron.on('exit', (code) => {
  vite.kill('SIGTERM');
  process.exit(code ?? 0);
});
