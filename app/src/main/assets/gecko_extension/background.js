/**
 * Built-in Android WebExtension background bridge.
 * Maintains a persistent native port to `GeckoEngineRuntime` so `enabledElements`
 * and `remoteCosmetics` updates from `dorabora_core` (Rust) propagate immediately
 * to `cosmetics_content.js` across all open tabs (100% parity with PC `sw.js`).
 */
(() => {
  const NATIVE_APP = 'dorabora_android';
  let port = null;
  let reconnectTimer = null;

  function connect() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      port = browser.runtime.connectNative(NATIVE_APP);
      port.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'sync_cosmetics') {
          const enabledElements = Array.isArray(msg.enabledElements)
            ? msg.enabledElements
            : [];
          const remoteCosmetics = Boolean(msg.remoteCosmetics);
          browser.storage.local
            .set({ enabledElements, remoteCosmetics })
            .catch(() => {});
        }
      });
      port.onDisconnect.addListener(() => {
        port = null;
        reconnectTimer = setTimeout(connect, 500);
      });
      port.postMessage({ type: 'ready' });
    } catch {
      port = null;
      reconnectTimer = setTimeout(connect, 1000);
    }
  }

  connect();
})();
