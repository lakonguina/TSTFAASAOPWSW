/**
 * Synchronous `document-start` Chrome Extension popup & options compatibility layer
 * for Electron 35:
 * 1. Bridges `chrome.tabs.query` to TSTFAASAOPWSW's active `<webview>` tab (`active: true`)
 *    and implements `chrome.tabs.create` / `remove` / `getCurrent` (honoring URL blocking).
 * 2. Polyfills `chrome.windows`, `chrome.permissions`, `chrome.commands`, and `chrome.alarms`
 *    so Web Store MV3 React/Vue popups never crash on missing Electron namespaces.
 * 3. Observes intrinsic popup DOM dimensions and auto-sizes the anchored `WebContentsView`.
 */
const { ipcRenderer } = require('electron');

function makeChromeEvent() {
  const listeners = new Set();
  return {
    addListener(fn) {
      if (typeof fn === 'function') listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListener(fn) {
      return listeners.has(fn);
    },
    hasListeners() {
      return listeners.size > 0;
    },
  };
}

function deliverResult(promise, cb) {
  if (typeof cb === 'function') {
    promise.then(
      (res) => cb(res),
      (err) => {
        if (window.chrome?.runtime) {
          window.chrome.runtime.lastError = {
            message: err?.message || String(err),
          };
        }
        cb(undefined);
        if (window.chrome?.runtime) {
          window.chrome.runtime.lastError = undefined;
        }
      },
    );
    return undefined;
  }
  return promise;
}

process.once('document-start', () => {
  if (
    typeof window === 'undefined' ||
    window.location.protocol !== 'chrome-extension:' ||
    !window.chrome
  ) {
    return;
  }

  const chromeObj = window.chrome;

  // 1. Patch `chrome.tabs` so `query({ active: true, currentWindow: true })` resolves
  //    the active webpage `<webview>` instead of Electron's default empty `[]`.
  if (chromeObj.tabs && typeof chromeObj.tabs.query === 'function') {
    const origQuery = chromeObj.tabs.query.bind(chromeObj.tabs);

    chromeObj.tabs.query = function patchedTabsQuery(queryInfo, cb) {
      const q = queryInfo && typeof queryInfo === 'object' ? queryInfo : {};
      const promise = Promise.all([
        origQuery({}).catch(() => []),
        ipcRenderer.invoke('tst:ext-context').catch(() => ({ activeGuestId: null })),
      ]).then(([allTabs, ctx]) => {
        const webTabs = (Array.isArray(allTabs) ? allTabs : []).filter((t) => {
          const u = String(t?.url || '');
          return !u.startsWith('chrome-extension://') && !u.startsWith('devtools://');
        });
        const targetId = Number(ctx?.activeGuestId) || null;
        let activeIdx = webTabs.findIndex((t) => t.id === targetId);
        if (activeIdx === -1 && webTabs.length > 0) {
          activeIdx = 0;
        }

        const normalized = webTabs.map((t, idx) => ({
          ...t,
          windowId: 1,
          index: idx,
          active: idx === activeIdx,
          highlighted: idx === activeIdx,
          selected: idx === activeIdx,
          status: t.status || 'complete',
        }));

        return normalized.filter((t) => {
          if (typeof q.active === 'boolean' && t.active !== q.active) {
            return false;
          }
          if (typeof q.highlighted === 'boolean' && t.highlighted !== q.highlighted) {
            return false;
          }
          if (typeof q.pinned === 'boolean' && Boolean(t.pinned) !== q.pinned) {
            return false;
          }
          if (typeof q.audible === 'boolean' && Boolean(t.audible) !== q.audible) {
            return false;
          }
          if (typeof q.url === 'string' && !String(t.url || '').includes(q.url.replace(/\*/g, ''))) {
            return false;
          }
          return true;
        });
      });

      return deliverResult(promise, cb);
    };

    if (typeof chromeObj.tabs.getCurrent !== 'function') {
      chromeObj.tabs.getCurrent = function getCurrent(cb) {
        return deliverResult(Promise.resolve(undefined), cb);
      };
    }

    if (typeof chromeObj.tabs.create !== 'function') {
      chromeObj.tabs.create = function createTab(props, cb) {
        const targetUrl = String(props?.url || 'about:blank');
        const active = props?.active !== false;
        const promise = ipcRenderer
          .invoke('tst:ext-open-tab', {
            url: targetUrl,
            active,
            extOrigin: window.location.origin,
          })
          .then((res) => ({
            id: Number(res?.id) || 1,
            windowId: 1,
            index: 0,
            url: res?.url || targetUrl,
            title: res?.url || targetUrl,
            active,
            highlighted: active,
            pinned: false,
            incognito: false,
          }));
        return deliverResult(promise, cb);
      };
    }

    if (typeof chromeObj.tabs.remove !== 'function') {
      chromeObj.tabs.remove = function removeTabs(tabIds, cb) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        return deliverResult(
          ipcRenderer.invoke('tst:ext-close-tabs', { tabIds: ids }).then(() => undefined),
          cb,
        );
      };
    }
  }

  // 2. Polyfill `chrome.windows` (missing in Electron 35 by default).
  if (!chromeObj.windows) {
    const mockWin = {
      id: 1,
      focused: true,
      alwaysOnTop: false,
      incognito: false,
      type: 'normal',
      state: 'normal',
    };
    chromeObj.windows = {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      onCreated: makeChromeEvent(),
      onRemoved: makeChromeEvent(),
      onFocusChanged: makeChromeEvent(),
      get(_id, optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        return deliverResult(Promise.resolve(mockWin), cb);
      },
      getCurrent(optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        return deliverResult(Promise.resolve(mockWin), cb);
      },
      getLastFocused(optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        return deliverResult(Promise.resolve(mockWin), cb);
      },
      getAll(optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        return deliverResult(Promise.resolve([mockWin]), cb);
      },
      create(createData, cb) {
        if (createData?.url) {
          const firstUrl = Array.isArray(createData.url)
            ? createData.url[0]
            : createData.url;
          void ipcRenderer.invoke('tst:ext-open-tab', {
            url: String(firstUrl),
            active: true,
            extOrigin: window.location.origin,
          });
        }
        return deliverResult(Promise.resolve(mockWin), cb);
      },
      update(_id, _info, cb) {
        return deliverResult(Promise.resolve(mockWin), cb);
      },
    };
  }

  // 3. Safe non-throwing fallbacks for optional extension namespaces probed by popups.
  if (!chromeObj.permissions) {
    chromeObj.permissions = {
      onAdded: makeChromeEvent(),
      onRemoved: makeChromeEvent(),
      contains(_perms, cb) {
        return deliverResult(Promise.resolve(true), cb);
      },
      getAll(cb) {
        return deliverResult(Promise.resolve({ permissions: [], origins: ['<all_urls>'] }), cb);
      },
      request(_perms, cb) {
        return deliverResult(Promise.resolve(true), cb);
      },
      remove(_perms, cb) {
        return deliverResult(Promise.resolve(true), cb);
      },
    };
  }

  if (!chromeObj.commands) {
    chromeObj.commands = {
      onCommand: makeChromeEvent(),
      getAll(cb) {
        return deliverResult(Promise.resolve([]), cb);
      },
    };
  }

  if (!chromeObj.alarms) {
    chromeObj.alarms = {
      onAlarm: makeChromeEvent(),
      create() {},
      get(_name, cb) {
        return deliverResult(Promise.resolve(undefined), cb);
      },
      getAll(cb) {
        return deliverResult(Promise.resolve([]), cb);
      },
      clear(_name, cb) {
        return deliverResult(Promise.resolve(true), cb);
      },
      clearAll(cb) {
        return deliverResult(Promise.resolve(true), cb);
      },
    };
  }

  if (!chromeObj.declarativeNetRequest) {
    chromeObj.declarativeNetRequest = {
      MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
      MAX_NUMBER_OF_SESSION_RULES: 5000,
      MAX_NUMBER_OF_REGEX_RULES: 1000,
      DYNAMIC_RULESET_ID: '_dynamic',
      SESSION_RULESET_ID: '_session',
      onRuleMatchedDebug: makeChromeEvent(),
      getDynamicRules: (f, cb) =>
        deliverResult(Promise.resolve([]), typeof f === 'function' ? f : cb),
      getSessionRules: (f, cb) =>
        deliverResult(Promise.resolve([]), typeof f === 'function' ? f : cb),
      updateDynamicRules: (_o, cb) =>
        deliverResult(Promise.resolve(undefined), cb),
      updateSessionRules: (_o, cb) =>
        deliverResult(Promise.resolve(undefined), cb),
      getEnabledRulesets: (cb) => deliverResult(Promise.resolve([]), cb),
      updateEnabledRulesets: (_o, cb) =>
        deliverResult(Promise.resolve(undefined), cb),
      updateStaticRules: (_o, cb) =>
        deliverResult(Promise.resolve(undefined), cb),
      getDisabledRuleIds: (_o, cb) => deliverResult(Promise.resolve([]), cb),
      getAvailableStaticRuleCount: (cb) =>
        deliverResult(Promise.resolve(300000), cb),
      isRegexSupported: (_o, cb) =>
        deliverResult(Promise.resolve({ isSupported: true }), cb),
      setExtensionActionOptions: (_o, cb) =>
        deliverResult(Promise.resolve(undefined), cb),
      getMatchedRules: (f, cb) =>
        deliverResult(
          Promise.resolve({ rulesMatchedInfo: [] }),
          typeof f === 'function' ? f : cb,
        ),
    };
  }

  if (chromeObj.storage) {
    const makeMemArea = () => {
      const mem = new Map();
      return {
        onChanged: makeChromeEvent(),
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
          return deliverResult(
            Promise.resolve(obj),
            typeof keys === 'function' ? keys : cb,
          );
        },
        set(items, cb) {
          if (items && typeof items === 'object') {
            for (const [k, v] of Object.entries(items)) mem.set(k, v);
          }
          return deliverResult(Promise.resolve(undefined), cb);
        },
        remove(keys, cb) {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) mem.delete(k);
          return deliverResult(Promise.resolve(undefined), cb);
        },
        clear(cb) {
          mem.clear();
          return deliverResult(Promise.resolve(undefined), cb);
        },
        getBytesInUse(_k, cb) {
          return deliverResult(
            Promise.resolve(0),
            typeof _k === 'function' ? _k : cb,
          );
        },
        setAccessLevel(_o, cb) {
          return deliverResult(Promise.resolve(undefined), cb);
        },
      };
    };
    if (!chromeObj.storage.session) chromeObj.storage.session = makeMemArea();
    if (!chromeObj.storage.managed) chromeObj.storage.managed = makeMemArea();
    if (!chromeObj.storage.sync && chromeObj.storage.local) {
      chromeObj.storage.sync = chromeObj.storage.local;
    }
  }
});

// 4. Auto-measure popup document dimensions so the anchored WebContentsView fits snugly.
window.addEventListener('DOMContentLoaded', () => {
  let lastKey = '';
  const reportSize = () => {
    const docEl = document.documentElement;
    const body = document.body;
    if (!docEl || !body) return;
    const rawW = Math.max(
      body.scrollWidth,
      body.offsetWidth,
      docEl.scrollWidth,
      280,
    );
    const rawH = Math.max(
      body.scrollHeight,
      body.offsetHeight,
      docEl.scrollHeight,
      140,
    );
    const width = Math.min(760, Math.max(300, Math.ceil(rawW)));
    const height = Math.min(580, Math.max(160, Math.ceil(rawH)));
    const key = `${width}x${height}`;
    if (key !== lastKey) {
      lastKey = key;
      ipcRenderer.send('tst:ext-popup-autoresize', { width, height });
    }
  };
  reportSize();
  setTimeout(reportSize, 80);
  setTimeout(reportSize, 260);
  try {
    const ro = new ResizeObserver(reportSize);
    if (document.documentElement) ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
  } catch (_) {}
});
