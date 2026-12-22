/**
 * @fileoverview Tier 2 Google Chrome Side Panel (Desktop right drawer /
 * Android sliding bottom sheet) hosting Blocking (Lists, Websites, Apps),
 * Bookmarks, History, and Downloads with an inline searchable rule picker.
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
import {renderCommitmentSwitch} from './tst-switch.ts';

/** Renders a 36x36 rounded icon frame for an installed OS app with clean fallback. */
export function renderAppIconTile(app: InstalledApp): TemplateResult {
  if (app.icon_url) {
    return html`
      <span class="cr-icon-tile surface ${app.icon_symbolic ? 'is-symbolic' : ''}">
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
export function renderMaterialSearchField(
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
            Blocking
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
          title="Open Settings"
          @click=${() => store.openSettingsTab('commitment')}
        >
          ${CHROME_ICONS.settings}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Close panel"
          @click=${() => store.closeSidePanel()}
        >
          ${CHROME_ICONS.close}
        </button>
      </header>

      <div class="cr-side-body">
        ${store.sidePanelSection === 'focus'
          ? renderBlockingSection(store, snap)
          : store.sidePanelSection === 'bookmarks'
            ? renderBookmarksSection(store, snap)
            : store.sidePanelSection === 'history'
              ? renderHistorySection(store, snap)
              : renderDownloadsSection(store, snap)}
      </div>
    </aside>
  `;
}

function renderBlockingSection(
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
    <div class="cr-segmented" role="tablist" aria-label="Blocking categories">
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
                  Import a hosts list (e.g. No porn, No gambling) to block domains across DNS &amp; browser.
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
      <span class="cr-section-label">Installed apps (${apps.length})</span>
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
                  ${statusSubtitle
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
                ${renderCommitmentSwitch({
                  locked: blocked,
                  pendingAt,
                  busy: store.isRuleBusy(facet),
                  nowMs: store.nowMs,
                  ariaLabel: `Block ${app.label}`,
                  onLock: () => void store.setAppBlocked(app.app_id, true),
                  onUnlock: () => void store.setAppBlocked(app.app_id, false),
                })}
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
        @click=${() => store.closeOpenedList()}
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
              class="cr-btn ${store.listRulePickerOpen
                ? 'cr-btn-primary'
                : 'cr-btn-tonal'}"
              style="height:30px;padding:0 12px;font-size:12px"
              @click=${() => store.toggleListRulePicker()}
            >
              ${store.listRulePickerOpen ? CHROME_ICONS.check : CHROME_ICONS.add}
              <span>${store.listRulePickerOpen ? 'Done' : 'Add rules'}</span>
            </button>
          </div>

          ${store.listRulePickerOpen
            ? renderInlineListRulePicker(store, snap, list.id)
            : nothing}

          <div class="cr-card">
            ${members.length === 0
              ? html`<div class="cr-row">
                  <span class="cr-row-subtitle">
                    No rules assigned yet — click "Add rules" above to search and pick websites, feeds, or apps.
                  </span>
                </div>`
              : members.map((facet) =>
                  renderListMemberRow(store, snap, list, facet),
                )}
          </div>
        `}
  `;
}

function renderListMemberRow(
  store: StoreController,
  snap: Snapshot,
  list: RuleList,
  facet: string,
): TemplateResult {
  const info = formatFacetLabel(facet, snap, store.installedApps);
  const active = isFacetActive(facet, snap);
  let pendingAt: number | undefined;
  if (facet.startsWith('app:')) {
    pendingAt = snap.pending_unblocks[facet.slice(4)];
  } else if (facet.startsWith('web:')) {
    pendingAt = snap.pending_web_removals[facet.slice(4)];
  } else if (facet.startsWith('elem:')) {
    pendingAt = snap.pending_elements[facet.slice(5)];
  }

  const toggle = (on: boolean): void => {
    if (facet.startsWith('app:')) {
      void store.setAppBlocked(facet.slice(4), on);
    } else if (facet.startsWith('web:')) {
      void store.setWebBlocked(facet.slice(4), on);
    } else if (facet.startsWith('elem:')) {
      void store.setElementEnabled(facet.slice(5), on);
    }
  };

  let leadingTile: TemplateResult;
  if (facet.startsWith('app:')) {
    const appId = facet.slice(4);
    const foundApp = store.installedApps.find((a) => a.app_id === appId);
    leadingTile = foundApp
      ? renderAppIconTile(foundApp)
      : html`<span class="cr-icon-tile surface">${CHROME_ICONS.apps}</span>`;
  } else if (facet.startsWith('web:')) {
    leadingTile = renderWebsiteIconTile(facet.slice(4));
  } else if (facet.startsWith('elem:')) {
    const elemSite = facet.slice(5).split('|')[0] || null;
    leadingTile = renderWebsiteIconTile(elemSite);
  } else {
    leadingTile = html`<span class="cr-icon-tile surface">${CHROME_ICONS.globe}</span>`;
  }

  return html`
    <div class="cr-row">
      ${leadingTile}
      <div class="cr-row-body">
        <div class="cr-row-title">${info.label}</div>
        <div class="cr-row-subtitle">${info.kind}</div>
      </div>
      ${renderCommitmentSwitch({
        locked: active,
        pendingAt,
        busy: store.isRuleBusy(facet),
        nowMs: store.nowMs,
        ariaLabel: info.label,
        onLock: () => toggle(true),
        onUnlock: () => toggle(false),
      })}
      ${!list.is_default
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Move back to Default"
              @click=${() => void store.assignFacetToList(facet, 'default')}
            >
              ${CHROME_ICONS.close}
            </button>
          `
        : nothing}
    </div>
  `;
}

/**
 * Reusable inline Google Material 3 Searchable Rule Picker inside List Detail.
 * Replaces the old unsearchable modal popup by reusing our segmented pills,
 * Material 3 Search Field, and real Website / OS App icon tiles.
 */
function renderInlineListRulePicker(
  store: StoreController,
  snap: Snapshot,
  listId: string,
): TemplateResult {
  const currentMembers = new Set(snap.list_members[listId] ?? []);
  const tab = store.listRulePickerTab;
  const q = store.listRulePickerQuery;

  const webServices = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    q,
  ).filter((s) => s.domain !== null);

  const qLower = q.trim().toLowerCase();
  const filteredApps = store.installedApps.filter(
    (a) =>
      !qLower ||
      a.label.toLowerCase().includes(qLower) ||
      a.app_id.toLowerCase().includes(qLower),
  );

  return html`
    <div
      class="cr-card"
      style="padding:12px;display:flex;flex-direction:column;gap:10px;border-color:var(--cr-primary)"
    >
      ${renderMaterialSearchField(
        tab === 'websites'
          ? 'Search websites or feeds to add…'
          : 'Search installed apps to add…',
        q,
        (next) => store.setListRulePickerQuery(next),
      )}

      <div class="cr-segmented two-cols">
        <button
          type="button"
          class="cr-seg-btn ${tab === 'websites' ? 'active' : ''}"
          @click=${() => store.setListRulePickerTab('websites')}
        >
          ${CHROME_ICONS.globe}
          <span>Websites &amp; feeds</span>
        </button>
        <button
          type="button"
          class="cr-seg-btn ${tab === 'apps' ? 'active' : ''}"
          @click=${() => store.setListRulePickerTab('apps')}
        >
          ${CHROME_ICONS.apps}
          <span>Apps</span>
        </button>
      </div>

      <div
        class="cr-card"
        style="max-height:280px;overflow-y:auto;box-shadow:none"
      >
        ${tab === 'websites'
          ? webServices.length === 0
            ? html`<div class="cr-row">
                <span class="cr-row-subtitle">No matching website.</span>
              </div>`
            : webServices.map((svc) => {
                const domain = svc.domain!;
                const webFacet = `web:${domain}`;
                const webIn = currentMembers.has(webFacet);
                const elems = store.meta.element_catalog.filter(
                  (e) => e.site === domain,
                );
                return html`
                  <div class="cr-row" style="flex-wrap:wrap;gap:10px">
                    ${renderWebsiteIconTile(domain)}
                    <div class="cr-row-body">
                      <div class="cr-row-title">${svc.label}</div>
                      <div class="cr-row-subtitle">${domain}</div>
                    </div>
                    <button
                      type="button"
                      class="cr-choice-chip ${webIn ? 'selected' : ''}"
                      @click=${() =>
                        void store.toggleFacetInList(webFacet, listId, webIn)}
                    >
                      ${webIn ? '✓ Site' : '+ Site'}
                    </button>
                    ${elems.length > 0
                      ? html`
                          <div class="cr-chip-grid" style="width:100%;padding-left:50px">
                            ${elems.map((e) => {
                              const ef = `elem:${e.site}|${e.name}`;
                              const inList = currentMembers.has(ef);
                              return html`
                                <button
                                  type="button"
                                  class="cr-choice-chip ${inList
                                    ? 'selected'
                                    : ''}"
                                  style="height:26px;font-size:11.5px;padding:0 10px"
                                  @click=${() =>
                                    void store.toggleFacetInList(
                                      ef,
                                      listId,
                                      inList,
                                    )}
                                >
                                  ${inList ? '✓ ' : '+ '}${e.name}
                                </button>
                              `;
                            })}
                          </div>
                        `
                      : nothing}
                  </div>
                `;
              })
          : filteredApps.length === 0
            ? html`<div class="cr-row">
                <span class="cr-row-subtitle">No matching apps.</span>
              </div>`
            : filteredApps.map((app) => {
                const af = `app:${app.app_id}`;
                const inList = currentMembers.has(af);
                return html`
                  <div
                    class="cr-row clickable"
                    @click=${() =>
                      void store.toggleFacetInList(af, listId, inList)}
                  >
                    ${renderAppIconTile(app)}
                    <div class="cr-row-body">
                      <div class="cr-row-title">${app.label}</div>
                    </div>
                    <span
                      class="cr-choice-chip ${inList ? 'selected' : ''}"
                      style="display:inline-flex;align-items:center"
                    >
                      ${inList ? '✓ Added' : '+ Add'}
                    </span>
                  </div>
                `;
              })}
      </div>
    </div>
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
  const webFacet = `web:${domain}`;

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
                <span class="cr-subrow-label">Block website</span>
                ${renderCommitmentSwitch({
                  locked: webBlocked,
                  pendingAt: snap.pending_web_removals[domain],
                  busy: store.isRuleBusy(webFacet),
                  nowMs: store.nowMs,
                  ariaLabel: `Block ${domain}`,
                  onLock: () => void store.setWebBlocked(domain, true),
                  onUnlock: () => void store.setWebBlocked(domain, false),
                })}
              </div>

              <div class="cr-subrow">
                <span class="cr-row-subtitle" style="margin:0">
                  List &amp; schedule
                </span>
                <div style="display:flex;align-items:center;gap:6px">
                  <select
                    class="cr-side-select"
                    style="width:124px;height:28px;font-size:12px;flex:0 0 auto"
                    @change=${(e: Event) =>
                      void store.assignFacetToList(
                        webFacet,
                        (e.target as HTMLSelectElement).value,
                      )}
                  >
                    ${editableLists.map(
                      (l) => html`
                        <option
                          value=${l.id}
                          ?selected=${l.id ===
                          assignedListForFacet(webFacet, snap)}
                        >
                          ${l.is_default && l.name.toLowerCase() === 'my rules'
                            ? 'Default rules'
                            : l.name}
                        </option>
                      `,
                    )}
                  </select>
                  <button
                    type="button"
                    class="cr-icon-btn"
                    title="Allowed hours & daily quota"
                    @click=${() =>
                      store.openDialog({
                        kind: 'schedule',
                        key: webFacet,
                        title: `Schedule · ${domain}`,
                      })}
                  >
                    ${CHROME_ICONS.schedule}
                  </button>
                </div>
              </div>

              ${svc.appIds.map((appId) => {
                const blocked = snap.blocked_apps.includes(appId);
                const appFacet = `app:${appId}`;
                return html`
                  <div class="cr-subrow">
                    <span class="cr-subrow-label">Block companion app</span>
                    ${renderCommitmentSwitch({
                      locked: blocked,
                      pendingAt: snap.pending_unblocks[appId],
                      busy: store.isRuleBusy(appFacet),
                      nowMs: store.nowMs,
                      ariaLabel: `Block ${svc.label} app`,
                      onLock: () => void store.setAppBlocked(appId, true),
                      onUnlock: () => void store.setAppBlocked(appId, false),
                    })}
                  </div>
                `;
              })}

              ${elements.map((elem) => {
                const elemId = `${elem.site}|${elem.name}`;
                const enabled = snap.enabled_elements.includes(elemId);
                return html`
                  <div class="cr-subrow">
                    <span class="cr-subrow-label">Hide ${elem.name}</span>
                    ${renderCommitmentSwitch({
                      locked: enabled,
                      pendingAt: snap.pending_elements[elemId],
                      busy: store.isRuleBusy(`elem:${elemId}`),
                      nowMs: store.nowMs,
                      ariaLabel: `Hide ${elem.name}`,
                      onLock: () => void store.setElementEnabled(elemId, true),
                      onUnlock: () =>
                        void store.setElementEnabled(elemId, false),
                    })}
                  </div>
                `;
              })}

              ${svc.customPathRules.map((rule) => {
                const active = snap.blocked_web.includes(rule);
                return html`
                  <div class="cr-subrow">
                    <div
                      style="font-family:monospace;font-size:12px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
                    >
                      ${rule}
                    </div>
                    <div style="display:flex;align-items:center;gap:4px">
                      ${renderCommitmentSwitch({
                        locked: active,
                        pendingAt: snap.pending_web_removals[rule],
                        busy: store.isRuleBusy(`web:${rule}`),
                        nowMs: store.nowMs,
                        ariaLabel: `Block ${rule}`,
                        onLock: () => void store.setWebBlocked(rule, true),
                        onUnlock: () => void store.setWebBlocked(rule, false),
                      })}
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
