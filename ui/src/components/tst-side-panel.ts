/**
 * @fileoverview Tier 2 Google Chrome Side Panel (Desktop right drawer /
 * Android sliding bottom sheet) hosting Focus & Lists, Bookmarks, History,
 * and Downloads with spacious Material 3 hierarchy, real OS app icons, and
 * smooth independent scrolling.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {
  InstalledApp,
  RuleList,
  SidePanelSection,
  Snapshot,
} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  assignedListForFacet,
  buildUnifiedServices,
  formatCountdown,
  formatDelay,
  formatFacetLabel,
  formatScheduleSummary,
  isFacetActive,
  minutesToHhMm,
  type UnifiedServiceItem,
} from '../utils/format.ts';
import {faviconUrl} from '../utils/url.ts';

/** Renders a 36x36 rounded icon frame for an installed OS app with clean fallback. */
export function renderAppIconTile(app: InstalledApp): TemplateResult {
  if (app.icon_url) {
    return html`
      <span class="cr-icon-tile surface">
        <img
          src=${app.icon_url}
          alt=""
          loading="lazy"
          @error=${(e: Event) => {
            const img = e.currentTarget as HTMLImageElement;
            img.style.display = 'none';
            const fb = img.nextElementSibling as HTMLElement | null;
            if (fb) fb.style.display = 'grid';
          }}
        />
        <span style="display:none;place-items:center">${CHROME_ICONS.apps}</span>
      </span>
    `;
  }
  return html`<span class="cr-icon-tile surface">${CHROME_ICONS.apps}</span>`;
}

/** Renders a 36x36 rounded icon frame for a web domain favicon. */
export function renderWebsiteIconTile(domain: string | null): TemplateResult {
  if (!domain) {
    return html`<span class="cr-icon-tile surface">${CHROME_ICONS.globe}</span>`;
  }
  return html`
    <span class="cr-icon-tile surface">
      <img
        src=${faviconUrl(domain)}
        alt=""
        loading="lazy"
        @error=${(e: Event) => {
          const img = e.currentTarget as HTMLImageElement;
          img.style.display = 'none';
          const fb = img.nextElementSibling as HTMLElement | null;
          if (fb) fb.style.display = 'grid';
        }}
      />
      <span style="display:none;place-items:center">${CHROME_ICONS.globe}</span>
    </span>
  `;
}

/** Renders a Material 3 Search Field with proper spacing and clear button. */
function renderMaterialSearchField(
  placeholder: string,
  value: string,
  onInput: (next: string) => void,
): TemplateResult {
  return html`
    <div class="cr-search-box">
      <span style="color:var(--cr-text-muted)">${CHROME_ICONS.search}</span>
      <input
        type="text"
        placeholder=${placeholder}
        .value=${value}
        @input=${(e: Event) => onInput((e.target as HTMLInputElement).value)}
      />
      ${value
        ? html`
            <button
              type="button"
              class="cr-search-clear"
              title="Clear search"
              @click=${() => onInput('')}
            >
              ${CHROME_ICONS.close}
            </button>
          `
        : nothing}
    </div>
  `;
}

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

  const sub = store.focusSubTab;

  return html`
    <div class="cr-segmented" role="tablist" aria-label="Focus categories">
      <button
        type="button"
        role="tab"
        aria-selected=${String(sub === 'lists')}
        class="cr-seg-btn ${sub === 'lists' ? 'active' : ''}"
        @click=${() => store.setFocusSubTab('lists')}
      >
        ${CHROME_ICONS.lists}
        <span>Lists</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected=${String(sub === 'websites')}
        class="cr-seg-btn ${sub === 'websites' ? 'active' : ''}"
        @click=${() => store.setFocusSubTab('websites')}
      >
        ${CHROME_ICONS.globe}
        <span>Websites</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected=${String(sub === 'apps')}
        class="cr-seg-btn ${sub === 'apps' ? 'active' : ''}"
        @click=${() => store.setFocusSubTab('apps')}
      >
        ${CHROME_ICONS.apps}
        <span>Apps</span>
      </button>
    </div>

    ${sub === 'lists'
      ? renderListsSubTab(store, snap)
      : sub === 'websites'
        ? renderWebsitesSubTab(store, snap)
        : renderAppsSubTab(store, snap)}
  `;
}

function renderListsSubTab(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const userLists = snap.rule_lists.filter((l) => l.source_url === null);
  const importedLists = snap.rule_lists.filter((l) => l.source_url !== null);

  return html`
    <div class="cr-section-bar">
      <span class="cr-section-label">Rule lists</span>
      <button
        type="button"
        class="cr-btn cr-btn-tonal"
        style="height:30px;padding:0 12px;font-size:12px"
        @click=${() => store.openDialog({kind: 'new-list'})}
      >
        ${CHROME_ICONS.add}
        <span>New list</span>
      </button>
    </div>

    <div class="cr-card">
      ${userLists.map((list) => renderListSummaryRow(store, snap, list))}
    </div>

    <div class="cr-section-bar" style="margin-top:4px">
      <span class="cr-section-label">Domain blocklists</span>
      <button
        type="button"
        class="cr-btn cr-btn-outline"
        style="height:30px;padding:0 12px;font-size:12px"
        @click=${() => store.openDialog({kind: 'import-blocklist'})}
      >
        ${CHROME_ICONS.download}
        <span>Import</span>
      </button>
    </div>

    <div class="cr-card">
      ${importedLists.length > 0
        ? importedLists.map((list) => renderListSummaryRow(store, snap, list))
        : html`
            <div class="cr-row">
              <div class="cr-row-body">
                <div class="cr-row-subtitle">
                  Import a hosts list (e.g. No porn, No gambling) to block thousands of domains across DNS &amp; browser.
                </div>
              </div>
            </div>
          `}
    </div>
  `;
}

function renderWebsitesSubTab(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const allServices = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    store.focusSearchQuery,
  );
  const webServices = allServices.filter((s) => s.domain !== null);

  return html`
    ${renderMaterialSearchField(
      'Search websites or type a domain…',
      store.focusSearchQuery,
      (q) => store.setFocusSearchQuery(q),
    )}

    <div class="cr-section-bar">
      <span class="cr-section-label">Websites &amp; feed filters</span>
      <button
        type="button"
        style="font-size:12.5px;color:var(--cr-primary);font-weight:600"
        @click=${() =>
          store.openDialog({kind: 'add-path-rule', initialDomain: ''})}
      >
        + Add URL rule
      </button>
    </div>

    <div class="cr-card">
      ${webServices.length > 0
        ? webServices.map((svc) => renderWebsiteServiceRow(store, snap, svc))
        : html`<div class="cr-row">
            <span class="cr-row-subtitle">No matching website.</span>
          </div>`}
    </div>
  `;
}

function renderAppsSubTab(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const q = store.focusSearchQuery.trim().toLowerCase();
  const apps = store.installedApps.filter(
    (a) =>
      !q ||
      a.label.toLowerCase().includes(q) ||
      a.app_id.toLowerCase().includes(q),
  );

  return html`
    ${renderMaterialSearchField(
      'Search installed apps…',
      store.focusSearchQuery,
      (val) => store.setFocusSearchQuery(val),
    )}

    <div class="cr-section-bar">
      <span class="cr-section-label">
        Installed apps (${apps.length})
      </span>
    </div>

    <div class="cr-card">
      ${apps.length === 0
        ? html`<div class="cr-row">
            <span class="cr-row-subtitle">No matching applications found.</span>
          </div>`
        : apps.map((app) => {
            const blocked = snap.blocked_apps.includes(app.app_id);
            const pendingAt = snap.pending_unblocks[app.app_id];
            const facet = `app:${app.app_id}`;
            const win = snap.windows[facet];
            const quota = snap.quotas[facet];

            let statusSubtitle = '';
            if (blocked && pendingAt === undefined) {
              statusSubtitle = 'Blocked';
            } else if (win !== undefined || quota !== undefined) {
              statusSubtitle = formatScheduleSummary(
                win,
                quota,
                snap.usage_seconds[facet] ?? 0,
              );
            }

            return html`
              <div class="cr-row">
                ${renderAppIconTile(app)}
                <div class="cr-row-body">
                  <div class="cr-row-title">${app.label}</div>
                  ${pendingAt !== undefined
                    ? html`<div class="cr-row-subtitle">
                        <span class="cr-pending-chip">
                          Unblocks in ${formatCountdown(pendingAt, store.nowMs)}
                        </span>
                      </div>`
                    : statusSubtitle
                      ? html`<div class="cr-row-subtitle">${statusSubtitle}</div>`
                      : nothing}
                </div>
                <button
                  type="button"
                  class="cr-icon-btn"
                  title="Allowed hours & daily quota"
                  @click=${() =>
                    store.openDialog({
                      kind: 'schedule',
                      key: facet,
                      title: `Schedule · ${app.label}`,
                    })}
                >
                  ${CHROME_ICONS.schedule}
                </button>
                <button
                  type="button"
                  class="md-switch"
                  role="switch"
                  aria-label=${`Block ${app.label}`}
                  aria-checked=${String(blocked)}
                  @click=${() => void store.setAppBlocked(app.app_id, !blocked)}
                ></button>
              </div>
            `;
          })}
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

  const listKey = `list:${list.id}`;
  const win = snap.windows[listKey];
  const quota = snap.quotas[listKey];

  const metaParts: string[] = [
    isImported
      ? `${count.toLocaleString()} domains`
      : `${count} ${count === 1 ? 'rule' : 'rules'}`,
  ];
  if (win) {
    metaParts.push(
      `${minutesToHhMm(win.start_min)}–${minutesToHhMm(win.end_min)}`,
    );
  }
  if (quota !== undefined) {
    metaParts.push(`${quota} min/day`);
  }

  const pendingRemoval = snap.pending_list_removals[list.id];
  const displayName =
    list.is_default && list.name.toLowerCase() === 'my rules'
      ? 'Default rules'
      : list.name;

  const tileClass = isImported
    ? 'emerald'
    : list.is_default
      ? 'blue'
      : 'indigo';
  const tileIcon = isImported
    ? CHROME_ICONS.shieldCheck
    : list.is_default
      ? CHROME_ICONS.playlistCheck
      : CHROME_ICONS.layers;

  return html`
    <div
      class="cr-row clickable"
      @click=${() => {
        store.openedListId = list.id;
        store.openSidePanel('focus', list.id);
      }}
    >
      <span class="cr-icon-tile ${tileClass}">${tileIcon}</span>
      <div class="cr-row-body">
        <div class="cr-row-title">${displayName}</div>
        <div class="cr-row-subtitle">
          ${pendingRemoval !== undefined
            ? html`<span class="cr-pending-chip">
                Removes in ${formatCountdown(pendingRemoval, store.nowMs)}
              </span>`
            : metaParts.join(' · ')}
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
  const displayName =
    list.is_default && list.name.toLowerCase() === 'my rules'
      ? 'Default rules'
      : list.name;

  return html`
    <div style="display:flex;align-items:center;gap:8px">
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
        ${displayName}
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
              <span class="cr-icon-tile emerald">
                ${CHROME_ICONS.shieldCheck}
              </span>
              <div class="cr-row-body">
                <div class="cr-row-title">
                  ${(snap.list_import_counts[list.id] ?? 0).toLocaleString()}
                  blocked domains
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
                  title: `Schedule · ${displayName}`,
                })}
            >
              <span class="cr-icon-tile blue">${CHROME_ICONS.schedule}</span>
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
                  title: `Reflection delay · ${displayName}`,
                })}
            >
              <span class="cr-icon-tile surface">${CHROME_ICONS.lock}</span>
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

          <div class="cr-section-bar">
            <span class="cr-section-label">
              Rules in this list (${members.length})
            </span>
            <button
              type="button"
              style="font-size:12.5px;color:var(--cr-primary);font-weight:600"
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

function renderWebsiteServiceRow(
  store: StoreController,
  snap: Snapshot,
  svc: UnifiedServiceItem,
): TemplateResult {
  const domain = svc.domain!;
  const expanded = store.expandedServiceIds.has(svc.id);
  const elements = store.meta.element_catalog.filter((e) => e.site === domain);
  const webBlocked = snap.blocked_web.includes(domain);
  const appBlocked =
    svc.appIds.length > 0 &&
    svc.appIds.every((id) => snap.blocked_apps.includes(id));
  const activeElemCount = elements.filter((e) =>
    snap.enabled_elements.includes(`${e.site}|${e.name}`),
  ).length;

  const summaryParts: string[] = [];
  if (webBlocked) summaryParts.push('Site blocked');
  if (appBlocked) summaryParts.push('App blocked');
  if (activeElemCount > 0) {
    summaryParts.push(
      `${activeElemCount} ${activeElemCount === 1 ? 'filter' : 'filters'} on`,
    );
  }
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
        ${renderWebsiteIconTile(domain)}
        <div class="cr-row-body">
          <div class="cr-row-title">${svc.label}</div>
          <div class="cr-row-subtitle">
            ${summaryParts.length > 0 ? summaryParts.join(' · ') : domain}
          </div>
        </div>
        ${expanded ? CHROME_ICONS.chevronUp : CHROME_ICONS.chevronDown}
      </div>

      ${expanded
        ? html`
            <div class="cr-subpanel">
              <div class="cr-subrow">
                <div class="cr-row-body">
                  <div style="font-weight:500">Block entire ${domain}</div>
                  ${snap.pending_web_removals[domain] !== undefined
                    ? html`<div style="margin-top:3px">
                        <span class="cr-pending-chip">
                          Unblocks in
                          ${formatCountdown(
                            snap.pending_web_removals[domain],
                            store.nowMs,
                          )}
                        </span>
                      </div>`
                    : nothing}
                </div>
                <div style="display:flex;align-items:center;gap:6px">
                  <select
                    class="cr-side-select"
                    style="width:104px;height:28px;font-size:12px;flex:0 0 auto"
                    @change=${(e: Event) =>
                      void store.assignFacetToList(
                        `web:${domain}`,
                        (e.target as HTMLSelectElement).value,
                      )}
                  >
                    ${editableLists.map(
                      (l) => html`
                        <option
                          value=${l.id}
                          ?selected=${l.id ===
                          assignedListForFacet(`web:${domain}`, snap)}
                        >
                          ${l.is_default && l.name.toLowerCase() === 'my rules'
                            ? 'Default'
                            : l.name}
                        </option>
                      `,
                    )}
                  </select>
                  <button
                    type="button"
                    class="cr-icon-btn"
                    title="Hours & daily quota"
                    @click=${() =>
                      store.openDialog({
                        kind: 'schedule',
                        key: `web:${domain}`,
                        title: `Schedule · ${domain}`,
                      })}
                  >
                    ${CHROME_ICONS.schedule}
                  </button>
                  <button
                    type="button"
                    class="md-switch"
                    role="switch"
                    aria-checked=${String(webBlocked)}
                    @click=${() => void store.setWebBlocked(domain, !webBlocked)}
                  ></button>
                </div>
              </div>

              ${svc.appIds.map((appId) => {
                const blocked = snap.blocked_apps.includes(appId);
                const pendingAt = snap.pending_unblocks[appId];
                return html`
                  <div class="cr-subrow">
                    <div class="cr-row-body">
                      <div style="font-weight:500">Block companion app</div>
                      ${pendingAt !== undefined
                        ? html`<span class="cr-pending-chip">
                            Unblocks in ${formatCountdown(pendingAt, store.nowMs)}
                          </span>`
                        : nothing}
                    </div>
                    <button
                      type="button"
                      class="md-switch"
                      role="switch"
                      aria-checked=${String(blocked)}
                      @click=${() => void store.setAppBlocked(appId, !blocked)}
                    ></button>
                  </div>
                `;
              })}

              ${elements.map((elem) => {
                const elemId = `${elem.site}|${elem.name}`;
                const enabled = snap.enabled_elements.includes(elemId);
                const pendingAt = snap.pending_elements[elemId];
                return html`
                  <div class="cr-subrow">
                    <div class="cr-row-body">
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
                  <div class="cr-subrow">
                    <div style="font-family:monospace;font-size:12px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">
                      ${rule}
                    </div>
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

              <div class="cr-subrow">
                <button
                  type="button"
                  style="font-size:12.5px;color:var(--cr-primary);font-weight:600"
                  @click=${() =>
                    store.openDialog({
                      kind: 'add-path-rule',
                      initialDomain: domain,
                    })}
                >
                  + Block specific path on ${domain}
                </button>
              </div>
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
                ${renderWebsiteIconTile(bm.url)}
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
                ${renderWebsiteIconTile(url)}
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
                <span class="cr-icon-tile blue">${CHROME_ICONS.download}</span>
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
