/**
 * @fileoverview Vite configuration for the TSTFAASAOPWSW desktop frontend.
 */

import {defineConfig} from 'vite';

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
});
