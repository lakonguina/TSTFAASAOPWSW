/**
 * @fileoverview Vite configuration for the shared Chrome Material 3 WebUI.
 * Emits relative asset paths (`./`) so the exact same bundle loads via
 * Electron's `app://` protocol on Linux PC and `WebViewAssetLoader` on Android.
 */

import {defineConfig} from 'vite';

export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    sourcemap: 'hidden',
  },
});
