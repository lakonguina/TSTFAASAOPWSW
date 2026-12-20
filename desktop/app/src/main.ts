/**
 * @fileoverview Main desktop UI controller for TSTFAASAOPWSW (Tauri v2).
 */

import './styles.css';

import {
  api,
  type BackendMode,
  type BrowserNavAction,
  type ElementRule,
  type Snapshot,
} from './api';

type Tab = 'browser' | 'services' | 'lists' | 'general';

const DEFAULT_BROWSER_URL = 'https://www.youtube.com';
const DEFAULT_DELAY_CHOICES: readonly number[] = [
  0, 5, 10, 20, 30, 60, 120, 360, 720, 1440,
];
const REFRESH_INTERVAL_MS = 5_000;
const MIN_VIEWPORT_PX = 10;

let currentTab: Tab = 'browser';
let backendMode: BackendMode = 'local';
let snapshot: Snapshot | null = null;
let elementCatalog: ElementRule[] = [];
let delayChoices: readonly number[] = DEFAULT_DELAY_CHOICES;
let currentUrl = DEFAULT_BROWSER_URL;
let blockedUrlMessage: string | null = null;

function formatDelay(min: number): string {
  if (min <= 0) {
    return 'aucun';
  }
  if (min < 60) {
    return `${min} min`;
  }
  if (min % 60 === 0) {
    return `${min / 60} h`;
  }
  return `${Math.floor(min / 60)} h ${min % 60}`;
}

function formatCountdown(targetMs: number): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  if (diffSec < 60) {
    return `${diffSec}s`;
  }
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  if (min < 60) {
    return `${min}m ${sec}s`;
  }
  const hours = Math.floor(min / 60);
  return `${hours}h ${min % 60}m`;
}

function escapeHtml(text: string): string {
  return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return currentUrl;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes('.') && !trimmed.includes(' ')) {
    return `https://${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

async function syncBrowserViewport(): Promise<void> {
  const el = document.getElementById('browser-viewport');
  if (currentTab !== 'browser' || !el || blockedUrlMessage) {
    await api.browserHide().catch(() => {});
    return;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= MIN_VIEWPORT_PX || rect.height <= MIN_VIEWPORT_PX) {
    return;
  }
  await api
      .browserResize({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
      .catch(() => {});
}

async function openUrlInBrowser(raw: string): Promise<void> {
  const url = normalizeUrl(raw);
  currentUrl = url;
  blockedUrlMessage = null;
  const input = document.getElementById('url-input') as HTMLInputElement | null;
  if (input) {
    input.value = url;
  }

  const el = document.getElementById('browser-viewport');
  if (!el) {
    return;
  }
  const rect = el.getBoundingClientRect();
  const allowed = await api.browserOpen(url, {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
  if (!allowed) {
    blockedUrlMessage = url;
    render();
  }
}

async function refresh(): Promise<void> {
  snapshot = await api.getSnapshot();
  render();
}

function renderBrowserPanel(): string {
  const body = blockedUrlMessage
    ? `<div class="blocked-banner">
         <h2>Site bloqué</h2>
         <p>${escapeHtml(blockedUrlMessage)}</p>
       </div>`
    : '<span class="muted">Chargement du navigateur embarqué…</span>';

  return `
    <div class="panel browser-panel">
      <form class="browser-toolbar" id="nav-form">
        <button type="button" class="btn" data-nav="back">←</button>
        <button type="button" class="btn" data-nav="forward">→</button>
        <button type="button" class="btn" data-nav="reload">↻</button>
        <input id="url-input" type="text" value="${escapeHtml(currentUrl)}"
               placeholder="Entrer une URL ou un domaine..." />
        <button type="submit" class="btn primary">Aller</button>
      </form>
      <div class="browser-shortcuts">
        <button type="button" class="btn"
                data-quick-url="https://www.youtube.com">YouTube</button>
        <button type="button" class="btn"
                data-quick-url="https://x.com/home">X / Twitter</button>
        <button type="button" class="btn"
                data-quick-url="https://www.reddit.com">Reddit</button>
        <button type="button" class="btn"
                data-quick-url="https://duckduckgo.com">DuckDuckGo</button>
      </div>
      <div class="browser-viewport" id="browser-viewport">${body}</div>
    </div>
  `;
}

function renderServicesPanel(snap: Snapshot): string {
  const blockedWeb = new Set(snap.blocked_web);
  const enabledElem = new Set(snap.enabled_elements);

  const serviceCards = snap.services
      .map((svc) => {
        const domain = svc.domain;
        const isSiteBlocked = domain ? blockedWeb.has(domain) : false;
        const pendingWeb = domain
          ? snap.pending_web_removals[domain]
          : undefined;
        const elements = domain
          ? elementCatalog.filter((e) => e.site === domain)
          : [];

        const elemRows = elements
            .map((el) => {
              const id = `${el.site}|${el.name}`;
              const active = enabledElem.has(id);
              const pending = snap.pending_elements[id];
              const badge = pending
                ? `<span class="badge pending">Déblocage dans ` +
                    `${formatCountdown(pending)}</span>`
                : '';
              return `
                <div class="row">
                  <div>
                    <span>Masquer : ${escapeHtml(el.name)}</span>
                    ${badge}
                  </div>
                  <button class="btn ${active ? 'danger' : 'primary'}"
                          data-toggle-elem="${escapeHtml(id)}"
                          data-active="${active}">
                    ${active ? 'Masqué' : 'Autoriser'}
                  </button>
                </div>
              `;
            })
            .join('');

        const webControl = domain
          ? `<div style="display:flex;gap:8px;align-items:center">
               ${
              pendingWeb
                ? `<span class="badge pending">Déblocage dans ` +
                    `${formatCountdown(pendingWeb)}</span>`
                : ''
          }
               <button class="btn ${isSiteBlocked ? 'danger' : 'primary'}"
                       data-toggle-web="${escapeHtml(domain)}"
                       data-blocked="${isSiteBlocked}">
                 ${isSiteBlocked ? 'Site bloqué' : 'Bloquer le site'}
               </button>
             </div>`
          : '';

        return `
          <div class="card">
            <div class="card-header">
              <div>
                <h3>${escapeHtml(svc.label)}</h3>
                <span class="muted">
                  ${domain ? escapeHtml(domain) : 'App locale'}
                </span>
              </div>
              ${webControl}
            </div>
            ${elemRows}
          </div>
        `;
      })
      .join('');

  const userRulesRows = snap.user_rules
      .map((rule) => {
        const pending = snap.pending_web_removals[rule];
        const badge = pending
          ? `<span class="badge pending">Suppression dans ` +
              `${formatCountdown(pending)}</span>`
          : '';
        return `
          <div class="row">
            <div>
              <code>${escapeHtml(rule)}</code>
              ${badge}
            </div>
            <button class="btn danger"
                    data-del-rule="${escapeHtml(rule)}">Supprimer</button>
          </div>
        `;
      })
      .join('');

  const blockedAppsRows = snap.blocked_apps
      .map((app) => {
        const pending = snap.pending_unblocks[app];
        const badge = pending
          ? `<span class="badge pending">Déblocage dans ` +
              `${formatCountdown(pending)}</span>`
          : '';
        return `
          <div class="row">
            <div>
              <code>${escapeHtml(app)}</code>
              ${badge}
            </div>
            <button class="btn danger"
                    data-unblock-app="${escapeHtml(app)}">Débloquer</button>
          </div>
        `;
      })
      .join('');

  return `
    <div class="panel">
      <h2 class="section-title">Règles URL personnalisées</h2>
      <form class="inline-form" id="add-rule-form">
        <input id="new-rule-input" type="text"
               placeholder="ex: https://x.com/explore ou reddit.com/r/popular" />
        <button type="submit" class="btn primary">Bloquer URL</button>
      </form>
      <div class="card">
        ${userRulesRows || '<span class="muted">Aucune règle URL personnalisée.</span>'}
      </div>

      <h2 class="section-title">Applications Linux bloquées (daemon)</h2>
      <form class="inline-form" id="add-app-form">
        <input id="new-app-input" type="text"
               placeholder="Nom du processus (ex: discord, steam, telegram-desktop)" />
        <button type="submit" class="btn primary">Bloquer app</button>
      </form>
      <div class="card">
        ${blockedAppsRows || '<span class="muted">Aucune application Linux bloquée.</span>'}
      </div>

      <h2 class="section-title">Services &amp; masquage cosmétique</h2>
      ${serviceCards}
    </div>
  `;
}

function renderListsPanel(snap: Snapshot): string {
  const cards = snap.rule_lists
      .map((list) => {
        const members = snap.list_members[list.id] ?? [];
        const importCount = snap.list_import_counts[list.id] ?? 0;
        const ownDelay = snap.list_delays[list.id];
        const pendingDel = snap.pending_list_removals[list.id];
        const listKey = `list:${list.id}`;
        const quota = snap.quotas[listKey];

        const summary = list.source_url
          ? `Blocklist importée (${importCount} domaines)`
          : `${members.length} règle(s)`;
        const delayLabel = ownDelay !== undefined
          ? formatDelay(ownDelay)
          : `hérité (${formatDelay(snap.delay_minutes)})`;
        const quotaLabel = quota ? ` · Quota : ${quota} min/j` : '';
        const pendingBadge = pendingDel
          ? `<span class="badge pending">Suppression dans ` +
              `${formatCountdown(pendingDel)}</span>`
          : '';
        const removeButton = !list.is_default
          ? `<button class="btn danger"
                     data-remove-list="${escapeHtml(list.id)}"
                     data-imported="${Boolean(list.source_url)}">
               Supprimer
             </button>`
          : '';
        const membersHtml = members.length
          ? `<div class="muted">${
                members.map((m) => `<code>${escapeHtml(m)}</code>`).join(' · ')
            }</div>`
          : '';

        return `
          <div class="card">
            <div class="card-header">
              <div>
                <h3>
                  ${escapeHtml(list.name)}
                  ${list.is_default ? '<span class="badge">Défaut</span>' : ''}
                </h3>
                <span class="muted">
                  ${summary} · Délai : ${delayLabel}${quotaLabel}
                </span>
              </div>
              <div style="display:flex;gap:8px;align-items:center">
                ${pendingBadge}
                ${removeButton}
              </div>
            </div>
            ${membersHtml}
          </div>
        `;
      })
      .join('');

  return `
    <div class="panel">
      <h2 class="section-title">Listes de règles</h2>
      <form class="inline-form" id="create-list-form">
        <input id="new-list-input" type="text"
               placeholder="Nom de la nouvelle liste (ex: Travail, Réseaux)" />
        <button type="submit" class="btn primary">Créer</button>
      </form>
      ${cards}
    </div>
  `;
}

function renderGeneralPanel(snap: Snapshot): string {
  const chips = delayChoices
      .map((min) => {
        const selected = snap.delay_minutes === min ? 'selected' : '';
        return `<button class="chip ${selected}" data-delay="${min}">` +
            `${formatDelay(min)}</button>`;
      })
      .join('');

  const pendingDelayBanner = snap.pending_delay
    ? `<p class="muted" style="margin-top:10px">
         <span class="badge pending">
           Baisse vers ${formatDelay(snap.pending_delay[0])} dans
           ${formatCountdown(snap.pending_delay[1])}
         </span>
       </p>`
    : '';

  return `
    <div class="panel">
      <h2 class="section-title">Engagement one-way &amp; paramètres</h2>
      <div class="card">
        <div class="card-header">
          <h3>Délai de réflexion général</h3>
          <span class="badge active">${formatDelay(snap.delay_minutes)}</span>
        </div>
        <p class="muted">
          Durcir une règle ou augmenter le délai est <strong>immédiat</strong>.
          Assouplir une règle ou baisser le délai attend la fin du compte à
          rebours.
        </p>
        <div class="chips">${chips}</div>
        ${pendingDelayBanner}
      </div>

      <div class="card">
        <div class="row">
          <div>
            <strong>Règles cosmétiques distantes (cosmetics.json)</strong>
            <div class="muted">
              Injecte les sélecteurs communautaires sur les sites visités.
            </div>
          </div>
          <button class="btn ${snap.remote_cosmetics_enabled ? 'primary' : ''}"
                  id="toggle-remote-cosmetics">
            ${snap.remote_cosmetics_enabled ? 'Activé' : 'Désactivé'}
          </button>
        </div>
      </div>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root || !snapshot) {
    return;
  }

  let content: string;
  switch (currentTab) {
    case 'browser':
      content = renderBrowserPanel();
      break;
    case 'services':
      content = renderServicesPanel(snapshot);
      break;
    case 'lists':
      content = renderListsPanel(snapshot);
      break;
    case 'general':
      content = renderGeneralPanel(snapshot);
      break;
  }

  const engineLabel =
      backendMode === 'daemon' ? 'Daemon systemd' : 'Mode autonome';
  const activeRuleCount =
      snapshot.blocked_web.length + snapshot.enabled_elements.length;

  root.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <h1>TSTFAASAOPWSW</h1>
          <small>Core Rust · Linux</small>
        </div>
        <button class="nav-btn ${currentTab === 'browser' ? 'active' : ''}"
                data-tab="browser">
          <span>Navigateur</span>
        </button>
        <button class="nav-btn ${currentTab === 'services' ? 'active' : ''}"
                data-tab="services">
          <span>Services &amp; Règles</span>
          <span class="badge">${activeRuleCount}</span>
        </button>
        <button class="nav-btn ${currentTab === 'lists' ? 'active' : ''}"
                data-tab="lists">
          <span>Listes</span>
          <span class="badge">${snapshot.rule_lists.length}</span>
        </button>
        <button class="nav-btn ${currentTab === 'general' ? 'active' : ''}"
                data-tab="general">
          <span>Général</span>
        </button>
        <div class="sidebar-footer">
          Moteur : <strong>${engineLabel}</strong><br/>
          Délai actif : <strong>${formatDelay(snapshot.delay_minutes)}</strong><br/>
          Sites bloqués : <strong>${snapshot.effective_blocked_web.length}</strong><br/>
          Feeds masqués : <strong>${snapshot.effective_enabled_elements.length}</strong>
        </div>
      </aside>
      <main class="main">${content}</main>
    </div>
  `;

  bindEvents();
  void syncBrowserViewport();
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      const tab = btn.dataset.tab as Tab | undefined;
      if (!tab) {
        return;
      }
      currentTab = tab;
      render();
      if (currentTab === 'browser' && !blockedUrlMessage) {
        void openUrlInBrowser(currentUrl);
      }
    };
  });

  const navForm = document.getElementById('nav-form');
  if (navForm) {
    navForm.onsubmit = (e) => {
      e.preventDefault();
      const input =
          document.getElementById('url-input') as HTMLInputElement | null;
      if (input) {
        void openUrlInBrowser(input.value);
      }
    };
  }

  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.onclick = () => {
      const action = btn.dataset.nav as BrowserNavAction | undefined;
      if (action) {
        void api.browserNavAction(action);
      }
    };
  });

  document
      .querySelectorAll<HTMLButtonElement>('[data-quick-url]')
      .forEach((btn) => {
        btn.onclick = () => {
          const url = btn.dataset.quickUrl;
          if (url) {
            void openUrlInBrowser(url);
          }
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-toggle-web]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const domain = btn.dataset.toggleWeb;
          if (!domain) {
            return;
          }
          const isBlocked = btn.dataset.blocked === 'true';
          snapshot = isBlocked
            ? await api.unblockWeb(domain)
            : await api.blockWeb(domain);
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-toggle-elem]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.toggleElem;
          if (!id) {
            return;
          }
          const active = btn.dataset.active === 'true';
          snapshot = active
            ? await api.disableElement(id)
            : await api.enableElement(id);
          render();
        };
      });

  const addRuleForm = document.getElementById('add-rule-form');
  if (addRuleForm) {
    addRuleForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('new-rule-input') as HTMLInputElement | null;
      const pattern = input?.value.trim();
      if (!pattern) {
        return;
      }
      snapshot = await api.addUserRule(pattern);
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-del-rule]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const rule = btn.dataset.delRule;
          if (!rule) {
            return;
          }
          snapshot = await api.deleteUserRule(rule);
          render();
        };
      });

  const addAppForm = document.getElementById('add-app-form');
  if (addAppForm) {
    addAppForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('new-app-input') as HTMLInputElement | null;
      const appName = input?.value.trim();
      if (!appName) {
        return;
      }
      snapshot = await api.blockApp(appName);
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-unblock-app]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const appName = btn.dataset.unblockApp;
          if (!appName) {
            return;
          }
          snapshot = await api.unblockApp(appName);
          render();
        };
      });

  const createListForm = document.getElementById('create-list-form');
  if (createListForm) {
    createListForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('new-list-input') as HTMLInputElement | null;
      const name = input?.value.trim();
      if (!name) {
        return;
      }
      snapshot = await api.createList(name);
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-remove-list]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.removeList;
          if (!id) {
            return;
          }
          const imported = btn.dataset.imported === 'true';
          snapshot = imported
            ? await api.removeImportedList(id)
            : await api.deleteList(id);
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-delay]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const raw = btn.dataset.delay;
          if (raw === undefined) {
            return;
          }
          snapshot = await api.requestDelay(Number(raw));
          render();
        };
      });

  const remoteBtn = document.getElementById('toggle-remote-cosmetics');
  if (remoteBtn && snapshot) {
    const current = snapshot.remote_cosmetics_enabled;
    remoteBtn.onclick = async () => {
      snapshot = await api.setRemoteCosmetics(!current);
      render();
    };
  }
}

async function init(): Promise<void> {
  [backendMode, snapshot, elementCatalog, delayChoices] = await Promise.all([
    api.getBackendMode().catch((): BackendMode => 'local'),
    api.getSnapshot(),
    api.getElementCatalog(),
    api.getDelayChoices(),
  ]);

  await api.onBlockedNav(({url}) => {
    blockedUrlMessage = url;
    render();
  });

  await api.onUrlChanged((url) => {
    currentUrl = url;
    const input =
        document.getElementById('url-input') as HTMLInputElement | null;
    if (input && document.activeElement !== input) {
      input.value = url;
    }
  });

  window.addEventListener('resize', () => {
    void syncBrowserViewport();
  });

  setInterval(() => {
    if (currentTab !== 'browser') {
      void refresh();
    }
  }, REFRESH_INTERVAL_MS);

  render();
  if (currentTab === 'browser') {
    void openUrlInBrowser(currentUrl);
  }
}

void init();
