/**
 * @fileoverview Vite configuration for the TSTFAASAOPWSW Electron (Chromium) frontend.
 */

import {defineConfig} from 'vite';

export default defineConfig({
  base: './',
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
});
