/**
 * @fileoverview Tier 2 Google Chrome Side Panel (Desktop right drawer /
 * Android sliding bottom sheet) hosting Focus & Lists, Bookmarks, History,
 * and Downloads while keeping the active web page live alongside it.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {RuleList, SidePanelSection, Snapshot} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  assignedListForFacet,
  buildUnifiedServices,
  formatCountdown,
  formatDelay,
  formatFacetLabel,
  formatScheduleSummary,
  isFacetActive,
  type UnifiedServiceItem,
} from '../utils/format.ts';
import {faviconUrl} from '../utils/url.ts';

export function renderSidePanel(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap || !store.sidePanelOpen) {
    return html`${nothing}`;
  }

  return html`
    <aside class="cr-side-panel" aria-label="Side panel">
      <header class="cr-side-header">
        <select
          class="cr-side-select"
          aria-label="Side panel section"
          @change=${(e: Event) => {
            const next = (e.target as HTMLSelectElement)
              .value as SidePanelSection;
            store.openSidePanel(next);
          }}
        >
          <option value="focus" ?selected=${store.sidePanelSection === 'focus'}>
            Focus &amp; Lists
          </option>
          <option
            value="bookmarks"
            ?selected=${store.sidePanelSection === 'bookmarks'}
          >
            Bookmarks (${snap.bookmarks.length})
          </option>
          <option
            value="history"
            ?selected=${store.sidePanelSection === 'history'}
          >
            History
          </option>
          <option
            value="downloads"
            ?selected=${store.sidePanelSection === 'downloads'}
          >
            Downloads (${snap.downloads.length})
          </option>
        </select>

        <button
          type="button"
          class="cr-icon-btn"
          title="Open full Settings"
          @click=${() => store.openSettingsTab('commitment')}
        >
          ${CHROME_ICONS.settings}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Close side panel"
          @click=${() => store.closeSidePanel()}
        >
          ${CHROME_ICONS.close}
        </button>
      </header>

      <div class="cr-side-body">
        ${store.sidePanelSection === 'focus'
          ? renderFocusSection(store, snap)
          : store.sidePanelSection === 'bookmarks'
            ? renderBookmarksSection(store, snap)
            : store.sidePanelSection === 'history'
              ? renderHistorySection(store, snap)
              : renderDownloadsSection(store, snap)}
      </div>
    </aside>
  `;
}

function renderFocusSection(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  if (store.openedListId !== null) {
    const opened = snap.rule_lists.find((l) => l.id === store.openedListId);
    if (opened) {
      return renderListDetail(store, snap, opened);
    }
  }

  const services = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    store.focusSearchQuery,
  );

  return html`
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <button
        type="button"
        class="cr-btn cr-btn-tonal"
        style="flex:1"
        @click=${() => store.openDialog({kind: 'new-list'})}
      >
        ${CHROME_ICONS.add}
        <span>New list</span>
      </button>
      <button
        type="button"
        class="cr-btn cr-btn-outline"
        style="flex:1"
        @click=${() => store.openDialog({kind: 'import-blocklist'})}
      >
        ${CHROME_ICONS.download}
        <span>Blocklist</span>
      </button>
    </div>

    <div style="font-size:11.5px;font-weight:600;color:var(--cr-text-muted);margin:2px 2px -4px">
      LISTS
    </div>
    <div class="cr-card">
      ${snap.rule_lists.map((list) => renderListSummaryRow(store, snap, list))}
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin:4px 2px -4px">
      <span style="font-size:11.5px;font-weight:600;color:var(--cr-text-muted)">
        SERVICES, APPS &amp; SITES
      </span>
      <button
        type="button"
        style="font-size:12px;color:var(--cr-primary);font-weight:600"
        @click=${() =>
          store.openDialog({kind: 'add-path-rule', initialDomain: ''})}
      >
        + Custom URL
      </button>
    </div>

    <div class="cr-search-box">
      <span style="color:var(--cr-text-muted)">${CHROME_ICONS.search}</span>
      <input
        type="text"
        placeholder="Filter services, apps, or type domain…"
        .value=${store.focusSearchQuery}
        @input=${(e: Event) => {
          store.setFocusSearchQuery((e.target as HTMLInputElement).value);
        }}
      />
    </div>

    <div class="cr-card">
      ${services.length > 0
        ? services.map((svc) => renderServiceRow(store, snap, svc))
        : html`<div class="cr-row">
            <span class="cr-row-subtitle">No matching service or app.</span>
          </div>`}
    </div>
  `;
}

export function renderListSummaryRow(
  store: StoreController,
  snap: Snapshot,
  list: RuleList,
): TemplateResult {
  const isImported = list.source_url !== null;
  const count = isImported
    ? (snap.list_import_counts[list.id] ?? 0)
    : (snap.list_members[list.id]?.length ?? 0);
  const countLabel = isImported
    ? `${count} domains`
    : `${count} ${count === 1 ? 'rule' : 'rules'}`;
  const listKey = `list:${list.id}`;
  const schedule = formatScheduleSummary(
    snap.windows[listKey],
    snap.quotas[listKey],
  );
  const pendingRemoval = snap.pending_list_removals[list.id];

  return html`
    <div
      class="cr-row clickable"
      @click=${() => {
        store.openedListId = list.id;
        store.openSidePanel('focus', list.id);
      }}
    >
      <span class="cr-avatar">${(list.name[0] ?? 'L').toUpperCase()}</span>
      <div class="cr-row-body">
        <div class="cr-row-title">${list.name}</div>
        <div class="cr-row-subtitle">
          ${pendingRemoval !== undefined
            ? html`<span class="cr-pending-chip">
                Removes in ${formatCountdown(pendingRemoval, store.nowMs)}
              </span>`
            : `${countLabel} · ${schedule}`}
        </div>
      </div>
      ${CHROME_ICONS.chevronRight}
    </div>
  `;
}

function renderListDetail(
  store: StoreController,
  snap: Snapshot,
  list: RuleList,
): TemplateResult {
  const isImported = list.source_url !== null;
  const listKey = `list:${list.id}`;
  const members = snap.list_members[list.id] ?? [];
  let usedSeconds = 0;
  for (const m of members) {
    usedSeconds += snap.usage_seconds[m] ?? 0;
  }
  const scheduleText = formatScheduleSummary(
    snap.windows[listKey],
    snap.quotas[listKey],
    usedSeconds,
  );
  const ownDelay = snap.list_delays[list.id];
  const delayLabel =
    ownDelay !== undefined
      ? formatDelay(ownDelay, store.isDevSandbox)
      : `Inherit (${formatDelay(snap.delay_minutes, store.isDevSandbox)})`;
  const pendingDelayAt = snap.pending_list_delays[list.id];
  const pendingRemovalAt = snap.pending_list_removals[list.id];

  return html`
    <div style="display:flex;align-items:center;gap:6px">
      <button
        type="button"
        class="cr-icon-btn"
        title="Back to lists"
        @click=${() => {
          store.openedListId = null;
          store.openSidePanel('focus');
        }}
      >
        ${CHROME_ICONS.back}
      </button>
      <div style="flex:1;min-width:0;font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
        ${list.name}
      </div>
      ${!list.is_default && !isImported
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Rename list"
              @click=${() =>
                store.openDialog({
                  kind: 'rename-list',
                  listId: list.id,
                  currentName: list.name,
                })}
            >
              ${CHROME_ICONS.edit}
            </button>
            <button
              type="button"
              class="cr-icon-btn"
              title="Delete list"
              @click=${() => void store.deleteList(list.id)}
            >
              ${CHROME_ICONS.trash}
            </button>
          `
        : nothing}
    </div>

    ${isImported
      ? html`
          <div class="cr-card">
            <div class="cr-row">
              <div class="cr-row-body">
                <div class="cr-row-title">
                  ${snap.list_import_counts[list.id] ?? 0} blocked domains
                </div>
                <div class="cr-row-subtitle" style="word-break:break-all">
                  ${list.source_url}
                </div>
              </div>
            </div>
            <div class="cr-row">
              ${pendingRemovalAt !== undefined
                ? html`<span class="cr-pending-chip">
                    Removal matures in
                    ${formatCountdown(pendingRemovalAt, store.nowMs)}
                  </span>`
                : html`
                    <button
                      type="button"
                      class="cr-btn cr-btn-danger"
                      @click=${() => void store.removeImportedList(list.id)}
                    >
                      ${CHROME_ICONS.trash}
                      <span>Remove blocklist</span>
                    </button>
                  `}
            </div>
          </div>
        `
      : html`
          <div class="cr-card">
            <div
              class="cr-row clickable"
              @click=${() =>
                store.openDialog({
                  kind: 'schedule',
                  key: listKey,
                  title: `Schedule · ${list.name}`,
                })}
            >
              <div class="cr-row-body">
                <div class="cr-row-title">Allowed hours &amp; shared quota</div>
                <div class="cr-row-subtitle">${scheduleText}</div>
              </div>
              ${CHROME_ICONS.chevronRight}
            </div>

            <div
              class="cr-row clickable"
              @click=${() =>
                store.openDialog({
                  kind: 'delay',
                  listId: list.id,
                  title: `Reflection delay · ${list.name}`,
                })}
            >
              <div class="cr-row-body">
                <div class="cr-row-title">Reflection delay</div>
                <div class="cr-row-subtitle">
                  ${pendingDelayAt !== undefined
                    ? html`<span class="cr-pending-chip">
                        Lowering in
                        ${formatCountdown(pendingDelayAt, store.nowMs)}
                      </span>`
                    : delayLabel}
                </div>
              </div>
              ${CHROME_ICONS.chevronRight}
            </div>
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;margin-top:4px">
            <span style="font-size:11.5px;font-weight:600;color:var(--cr-text-muted)">
              RULES IN THIS LIST (${members.length})
            </span>
            <button
              type="button"
              style="font-size:12px;color:var(--cr-primary);font-weight:600"
              @click=${() =>
                store.openDialog({kind: 'add-list-rules', listId: list.id})}
            >
              + Add rules
            </button>
          </div>

          <div class="cr-card">
            ${members.length === 0
              ? html`<div class="cr-row">
                  <span class="cr-row-subtitle">No rules assigned yet.</span>
                </div>`
              : members.map((facet) => {
                  const info = formatFacetLabel(
                    facet,
                    snap,
                    store.installedApps,
                  );
                  const active = isFacetActive(facet, snap);
                  return html`
                    <div class="cr-row">
                      <div class="cr-row-body">
                        <div class="cr-row-title">${info.label}</div>
                        <div class="cr-row-subtitle">${info.kind}</div>
                      </div>
                      <button
                        type="button"
                        class="md-switch"
                        role="switch"
                        aria-checked=${String(active)}
                        @click=${() => {
                          if (facet.startsWith('app:')) {
                            void store.setAppBlocked(facet.slice(4), !active);
                          } else if (facet.startsWith('web:')) {
                            void store.setWebBlocked(facet.slice(4), !active);
                          } else if (facet.startsWith('elem:')) {
                            void store.setElementEnabled(
                              facet.slice(5),
                              !active,
                            );
                          }
                        }}
                      ></button>
                      ${!list.is_default
                        ? html`
                            <button
                              type="button"
                              class="cr-icon-btn"
                              title="Move back to Default"
                              @click=${() =>
                                void store.assignFacetToList(facet, 'default')}
                            >
                              ${CHROME_ICONS.close}
                            </button>
                          `
                        : nothing}
                    </div>
                  `;
                })}
          </div>
        `}
  `;
}

function renderServiceRow(
  store: StoreController,
  snap: Snapshot,
  svc: UnifiedServiceItem,
): TemplateResult {
  const expanded = store.expandedServiceIds.has(svc.id);
  const elements = svc.domain
    ? store.meta.element_catalog.filter((e) => e.site === svc.domain)
    : [];
  const webBlocked = svc.domain ? snap.blocked_web.includes(svc.domain) : false;
  const appBlocked =
    svc.appIds.length > 0 &&
    svc.appIds.every((id) => snap.blocked_apps.includes(id));
  const activeElemCount = elements.filter((e) =>
    snap.enabled_elements.includes(`${e.site}|${e.name}`),
  ).length;

  const summaryParts: string[] = [];
  if (appBlocked) summaryParts.push('App blocked');
  if (webBlocked) summaryParts.push('Site blocked');
  if (activeElemCount > 0) summaryParts.push(`${activeElemCount} hidden`);
  if (svc.customPathRules.length > 0) {
    summaryParts.push(`${svc.customPathRules.length} path rules`);
  }

  const editableLists = snap.rule_lists.filter((l) => l.source_url === null);

  return html`
    <div>
      <div
        class="cr-row clickable"
        @click=${() => store.toggleServiceExpanded(svc.id)}
      >
        ${svc.domain
          ? html`<img
              class="cr-service-icon"
              src=${faviconUrl(svc.domain)}
              alt=""
            />`
          : html`<span class="cr-avatar">
              ${(svc.label[0] ?? '?').toUpperCase()}
            </span>`}
        <div class="cr-row-body">
          <div class="cr-row-title">${svc.label}</div>
          <div class="cr-row-subtitle">
            ${summaryParts.length > 0
              ? summaryParts.join(' · ')
              : svc.domain ?? svc.appIds[0] ?? 'Allowed'}
          </div>
        </div>
        ${expanded ? CHROME_ICONS.chevronUp : CHROME_ICONS.chevronDown}
      </div>

      ${expanded
        ? html`
            <div style="background:var(--cr-omnibox-bg);padding:8px 12px;border-top:1px solid var(--cr-divider);display:flex;flex-direction:column;gap:8px">
              ${svc.appIds.map((appId) => {
                const blocked = snap.blocked_apps.includes(appId);
                const pendingAt = snap.pending_unblocks[appId];
                const appFacet = `app:${appId}`;
                return html`
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                    <div>
                      <div style="font-weight:500">Block app (${appId})</div>
                      ${pendingAt !== undefined
                        ? html`<span class="cr-pending-chip">
                            Unblocks in ${formatCountdown(pendingAt, store.nowMs)}
                          </span>`
                        : nothing}
                    </div>
                    <div style="display:flex;align-items:center;gap:6px">
                      <button
                        type="button"
                        class="cr-icon-btn"
                        title="App schedule"
                        @click=${() =>
                          store.openDialog({
                            kind: 'schedule',
                            key: appFacet,
                            title: `App schedule · ${svc.label}`,
                          })}
                      >
                        ${CHROME_ICONS.schedule}
                      </button>
                      <button
                        type="button"
                        class="md-switch"
                        role="switch"
                        aria-checked=${String(blocked)}
                        @click=${() => void store.setAppBlocked(appId, !blocked)}
                      ></button>
                    </div>
                  </div>
                `;
              })}

              ${svc.domain
                ? html`
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                      <div>
                        <div style="font-weight:500">
                          Block website (${svc.domain})
                        </div>
                        ${snap.pending_web_removals[svc.domain] !== undefined
                          ? html`<span class="cr-pending-chip">
                              Unblocks in
                              ${formatCountdown(
                                snap.pending_web_removals[svc.domain],
                                store.nowMs,
                              )}
                            </span>`
                          : nothing}
                      </div>
                      <div style="display:flex;align-items:center;gap:6px">
                        <select
                          class="cr-side-select"
                          style="width:96px;height:26px;font-size:11.5px"
                          @change=${(e: Event) =>
                            void store.assignFacetToList(
                              `web:${svc.domain}`,
                              (e.target as HTMLSelectElement).value,
                            )}
                        >
                          ${editableLists.map(
                            (l) => html`
                              <option
                                value=${l.id}
                                ?selected=${l.id ===
                                assignedListForFacet(`web:${svc.domain}`, snap)}
                              >
                                ${l.name}
                              </option>
                            `,
                          )}
                        </select>
                        <button
                          type="button"
                          class="cr-icon-btn"
                          title="Website schedule"
                          @click=${() =>
                            store.openDialog({
                              kind: 'schedule',
                              key: `web:${svc.domain}`,
                              title: `Schedule · ${svc.domain}`,
                            })}
                        >
                          ${CHROME_ICONS.schedule}
                        </button>
                        <button
                          type="button"
                          class="md-switch"
                          role="switch"
                          aria-checked=${String(webBlocked)}
                          @click=${() =>
                            void store.setWebBlocked(svc.domain!, !webBlocked)}
                        ></button>
                      </div>
                    </div>
                  `
                : nothing}

              ${elements.map((elem) => {
                const elemId = `${elem.site}|${elem.name}`;
                const enabled = snap.enabled_elements.includes(elemId);
                const pendingAt = snap.pending_elements[elemId];
                return html`
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                    <div>
                      <div>Hide ${elem.name}</div>
                      ${pendingAt !== undefined
                        ? html`<span class="cr-pending-chip">
                            Unhides in ${formatCountdown(pendingAt, store.nowMs)}
                          </span>`
                        : nothing}
                    </div>
                    <button
                      type="button"
                      class="md-switch"
                      role="switch"
                      aria-checked=${String(enabled)}
                      @click=${() =>
                        void store.setElementEnabled(elemId, !enabled)}
                    ></button>
                  </div>
                `;
              })}

              ${svc.customPathRules.map((rule) => {
                const active = snap.blocked_web.includes(rule);
                return html`
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                    <div style="font-family:monospace;font-size:12px">${rule}</div>
                    <div style="display:flex;align-items:center;gap:4px">
                      <button
                        type="button"
                        class="md-switch"
                        role="switch"
                        aria-checked=${String(active)}
                        @click=${() => void store.setWebBlocked(rule, !active)}
                      ></button>
                      <button
                        type="button"
                        class="cr-icon-btn"
                        title="Delete rule"
                        @click=${() => void store.deletePathRule(rule)}
                      >
                        ${CHROME_ICONS.trash}
                      </button>
                    </div>
                  </div>
                `;
              })}

              ${svc.domain
                ? html`
                    <button
                      type="button"
                      style="align-self:flex-start;font-size:12px;color:var(--cr-primary);font-weight:600;padding:4px 0"
                      @click=${() =>
                        store.openDialog({
                          kind: 'add-path-rule',
                          initialDomain: svc.domain!,
                        })}
                    >
                      + Block subpath on ${svc.domain}
                    </button>
                  `
                : nothing}
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderBookmarksSection(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  return html`
    <div class="cr-card">
      ${snap.bookmarks.length === 0
        ? html`<div class="cr-row">
            <span class="cr-row-subtitle">
              Click the star in the address bar to save bookmarks here.
            </span>
          </div>`
        : snap.bookmarks.map(
            (bm) => html`
              <div class="cr-row">
                <img class="cr-service-icon" src=${faviconUrl(bm.url)} alt="" />
                <button
                  type="button"
                  class="cr-row-body"
                  style="text-align:left"
                  @click=${() => void store.navigateActiveTab(bm.url)}
                >
                  <div class="cr-row-title">${bm.title || bm.url}</div>
                  <div class="cr-row-subtitle">${bm.url}</div>
                </button>
                <button
                  type="button"
                  class="cr-icon-btn"
                  title="Remove bookmark"
                  @click=${() => void store.removeBookmark(bm.url)}
                >
                  ${CHROME_ICONS.trash}
                </button>
              </div>
            `,
          )}
    </div>
  `;
}

function renderHistorySection(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  return html`
    ${snap.history.length > 0
      ? html`
          <button
            type="button"
            class="cr-btn cr-btn-outline"
            style="align-self:flex-end"
            @click=${() => void store.clearHistory()}
          >
            ${CHROME_ICONS.trash}
            <span>Clear browsing history</span>
          </button>
        `
      : nothing}
    <div class="cr-card">
      ${snap.history.length === 0
        ? html`<div class="cr-row">
            <span class="cr-row-subtitle">No browsing history yet.</span>
          </div>`
        : snap.history.map(
            (url) => html`
              <div
                class="cr-row clickable"
                @click=${() => void store.navigateActiveTab(url)}
              >
                <img class="cr-service-icon" src=${faviconUrl(url)} alt="" />
                <div class="cr-row-body">
                  <div class="cr-row-title">${url}</div>
                </div>
              </div>
            `,
          )}
    </div>
  `;
}

function renderDownloadsSection(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  return html`
    <div style="display:flex;gap:8px">
      <button
        type="button"
        class="cr-btn cr-btn-tonal"
        style="flex:1"
        @click=${() => void store.bridge.openDownloadsFolder()}
      >
        ${CHROME_ICONS.folder}
        <span>Open folder</span>
      </button>
      ${snap.downloads.length > 0
        ? html`
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              @click=${() => void store.clearDownloads()}
            >
              ${CHROME_ICONS.trash}
              <span>Clear</span>
            </button>
          `
        : nothing}
    </div>
    <div class="cr-card">
      ${snap.downloads.length === 0
        ? html`<div class="cr-row">
            <span class="cr-row-subtitle">No downloads yet.</span>
          </div>`
        : snap.downloads.map(
            (d) => html`
              <div
                class="cr-row clickable"
                @click=${() => void store.bridge.openDownloadsFolder()}
              >
                <span>${CHROME_ICONS.download}</span>
                <div class="cr-row-body">
                  <div class="cr-row-title">${d.name}</div>
                  <div class="cr-row-subtitle">${d.url}</div>
                </div>
              </div>
            `,
          )}
    </div>
  `;
}
