/**
 * @fileoverview Tier 2 Google Chrome Side Panel (Desktop right drawer /
 * Android Material 3 Bottom Sheet) hosting unified Blocking (`Sites & apps` +
 * `Lists` with safe draft multi-select), Bookmarks, History, and Downloads.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {
  CatalogFilter,
  InstalledApp,
  RuleList,
  SidePanelSection,
  Snapshot,
} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  assignedListForFacet,
  buildUnifiedServices,
  displayListName,
  formatCountdown,
  formatDelay,
  formatFacetLabel,
  formatScheduleSummary,
  isFacetActive,
  isSystemUtilityApp,
  minutesToHhMm,
  type UnifiedServiceItem,
} from '../utils/format.ts';
import {faviconUrl} from '../utils/url.ts';
import {renderCommitmentSwitch} from './tst-switch.ts';

/** Renders a 36x36 rounded icon frame for an installed OS app with clean fallback. */
export function renderAppIconTile(app: InstalledApp): TemplateResult {
  if (app.icon_url) {
    return html`
      <span
        class="cr-icon-tile surface ${app.icon_symbolic ? 'is-symbolic' : ''}"
      >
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

/** Renders a Material 3 Search Field with clear button. */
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
  const isMobile = store.hostInfo.platform === 'android';

  return html`
    <aside class="cr-side-panel" aria-label="Side panel">
      ${isMobile ? html`<div class="cr-sheet-handle"></div>` : nothing}
      <header class="cr-side-header">
        <select
          class="cr-side-select"
          aria-label="Panel section"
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
          title="Settings"
          @click=${() => store.openSettingsTab('commitment')}
        >
          ${CHROME_ICONS.settings}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Close"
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
    <div class="cr-segmented two-cols" role="tablist" aria-label="Blocking view">
      <button
        type="button"
        role="tab"
        aria-selected=${String(sub === 'catalog')}
        class="cr-seg-btn ${sub === 'catalog' ? 'active' : ''}"
        @click=${() => store.setFocusSubTab('catalog')}
      >
        ${CHROME_ICONS.shield}
        <span>Sites &amp; apps</span>
      </button>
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
    </div>

    ${sub === 'catalog'
      ? renderUnifiedCatalogSubTab(store, snap)
      : renderListsSubTab(store, snap)}
  `;
}

function isServiceLocked(
  store: StoreController,
  snap: Snapshot,
  svc: UnifiedServiceItem,
): boolean {
  if (svc.domain && snap.blocked_web.includes(svc.domain)) {
    return true;
  }
  if (svc.appIds.some((id) => snap.blocked_apps.includes(id))) {
    return true;
  }
  if (svc.customPathRules.some((r) => snap.blocked_web.includes(r))) {
    return true;
  }
  if (svc.domain) {
    return store.meta.element_catalog.some(
      (e) =>
        e.site === svc.domain &&
        snap.enabled_elements.includes(`${e.site}|${e.name}`),
    );
  }
  return false;
}

function renderUnifiedCatalogSubTab(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const allItems = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    store.focusSearchQuery,
  );
  const filter = store.catalogFilter;

  const visibleItems = allItems.filter((svc) => {
    const locked = isServiceLocked(store, snap, svc);
    // Hide dangerous OS system tools unless explicitly toggled OR already locked
    if (svc.isSystemTool && !store.showSystemApps && !locked) {
      return false;
    }
    if (filter === 'websites') {
      return svc.domain !== null;
    }
    if (filter === 'apps') {
      return svc.appIds.length > 0;
    }
    if (filter === 'locked') {
      return locked;
    }
    return true;
  });

  const filterPills: Array<{id: CatalogFilter; label: string}> = [
    {id: 'all', label: 'All'},
    {id: 'websites', label: 'Websites'},
    {id: 'apps', label: 'Apps'},
    {id: 'locked', label: 'Locked'},
  ];

  const hiddenSystemCount = allItems.filter(
    (s) => s.isSystemTool && !isServiceLocked(store, snap, s),
  ).length;

  return html`
    ${renderMaterialSearchField(
      'Search websites, feeds, or apps…',
      store.focusSearchQuery,
      (q) => store.setFocusSearchQuery(q),
    )}

    <div class="cr-filter-bar">
      <div class="cr-filter-pills">
        ${filterPills.map(
          (pill) => html`
            <button
              type="button"
              class="cr-filter-pill ${filter === pill.id ? 'selected' : ''}"
              @click=${() => store.setCatalogFilter(pill.id)}
            >
              ${pill.label}
            </button>
          `,
        )}
      </div>

      ${hiddenSystemCount > 0 && filter !== 'websites'
        ? html`
            <button
              type="button"
              class="cr-filter-pill subtle ${store.showSystemApps
                ? 'selected'
                : ''}"
              title="Show or hide system configuration tools"
              @click=${() => store.toggleShowSystemApps()}
            >
              ${store.showSystemApps
                ? 'Hide system tools'
                : `System tools (${hiddenSystemCount})`}
            </button>
          `
        : nothing}
    </div>

    <div class="cr-section-bar">
      <span class="cr-section-label">
        ${filter === 'locked'
          ? `Active blocks (${visibleItems.length})`
          : `Directory (${visibleItems.length})`}
      </span>
      <button
        type="button"
        style="font-size:12.5px;color:var(--cr-primary);font-weight:600"
        @click=${() =>
          store.openDialog({kind: 'add-path-rule', initialDomain: ''})}
      >
        + Block custom URL
      </button>
    </div>

    <div class="cr-card">
      ${visibleItems.length > 0
        ? visibleItems.map((svc) =>
            svc.domain === null && svc.appIds.length === 1
              ? renderStandaloneAppRow(store, snap, svc)
              : renderWebsiteServiceRow(store, snap, svc),
          )
        : html`
            <div class="cr-row">
              <span class="cr-row-subtitle">
                ${filter === 'locked'
                  ? 'Nothing is locked right now.'
                  : 'No matching website or app.'}
              </span>
            </div>
          `}
    </div>
  `;
}

function renderStandaloneAppRow(
  store: StoreController,
  snap: Snapshot,
  svc: UnifiedServiceItem,
): TemplateResult {
  const appId = svc.appIds[0];
  const appObj = store.installedApps.find((a) => a.app_id === appId) ?? {
    app_id: appId,
    label: svc.label,
  };
  const blocked = snap.blocked_apps.includes(appId);
  const pendingAt = snap.pending_unblocks[appId];
  const facet = `app:${appId}`;
  const win = snap.windows[facet];
  const quota = snap.quotas[facet];
  const listId = assignedListForFacet(facet, snap);
  const assignedList =
    listId !== 'default'
      ? snap.rule_lists.find((l) => l.id === listId)
      : undefined;

  const metaParts: string[] = [];
  if (svc.isSystemTool) {
    metaParts.push('System tool');
  }
  if (blocked && pendingAt === undefined) {
    metaParts.push('Blocked');
  }
  if (win !== undefined || quota !== undefined) {
    metaParts.push(
      formatScheduleSummary(win, quota, snap.usage_seconds[facet] ?? 0),
    );
  }
  if (assignedList) {
    metaParts.push(`In ${displayListName(assignedList)}`);
  }

  return html`
    <div class="cr-row">
      ${renderAppIconTile(appObj)}
      <div class="cr-row-body">
        <div class="cr-row-title">${appObj.label}</div>
        ${metaParts.length > 0
          ? html`<div class="cr-row-subtitle">${metaParts.join(' · ')}</div>`
          : nothing}
      </div>
      <button
        type="button"
        class="cr-icon-btn"
        title="Allowed hours & daily limit"
        @click=${() =>
          store.openDialog({
            kind: 'schedule',
            key: facet,
            title: `Schedule · ${appObj.label}`,
          })}
      >
        ${CHROME_ICONS.schedule}
      </button>
      ${renderCommitmentSwitch({
        locked: blocked,
        pendingAt,
        busy: store.isRuleBusy(facet),
        nowMs: store.nowMs,
        ariaLabel: `Block ${appObj.label}`,
        onLock: () => store.requestLockApp(appId, appObj.label),
        onUnlock: () => void store.setAppBlocked(appId, false),
      })}
    </div>
  `;
}

function renderListsSubTab(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const userLists = snap.rule_lists.filter((l) => l.source_url === null);
  const importedLists = snap.rule_lists.filter((l) => l.source_url !== null);

  return html`
    <div class="cr-row-subtitle" style="padding:0 2px">
      Group sites and apps to share allowed hours, a daily time limit, or a
      custom unlock wait time.
    </div>

    <div class="cr-section-bar">
      <span class="cr-section-label">Your lists</span>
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
      <span class="cr-section-label">Website blocklists</span>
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
                  Import a ready-made list (No porn, No gambling) to block
                  thousands of sites at once.
                </div>
              </div>
            </div>
          `}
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
      ? `${count.toLocaleString()} sites`
      : `${count} ${count === 1 ? 'item' : 'items'}`,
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
  const displayName = displayListName(list);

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
      : `Same as default (${formatDelay(snap.delay_minutes, store.isDevSandbox)})`;
  const pendingDelayAt = snap.pending_list_delays[list.id];
  const pendingRemovalAt = snap.pending_list_removals[list.id];
  const displayName = displayListName(list);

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
      <div
        style="flex:1;min-width:0;font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
      >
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
                  blocked websites
                </div>
                <div class="cr-row-subtitle" style="word-break:break-all">
                  ${list.source_url}
                </div>
              </div>
            </div>
            <div class="cr-row">
              ${pendingRemovalAt !== undefined
                ? html`<span class="cr-pending-chip">
                    Removes in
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
                <div class="cr-row-title">Allowed hours &amp; daily limit</div>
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
                  title: `Unlock wait time · ${displayName}`,
                })}
            >
              <span class="cr-icon-tile surface">${CHROME_ICONS.lock}</span>
              <div class="cr-row-body">
                <div class="cr-row-title">Unlock wait time</div>
                <div class="cr-row-subtitle">
                  ${pendingDelayAt !== undefined
                    ? html`<span class="cr-pending-chip">
                        Changes in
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
              Items in this list (${members.length})
            </span>
            ${!store.listRulePickerOpen
              ? html`
                  <button
                    type="button"
                    class="cr-btn cr-btn-tonal"
                    style="height:30px;padding:0 12px;font-size:12px"
                    @click=${() => store.openListRulePicker(list.id)}
                  >
                    ${CHROME_ICONS.add}
                    <span>Edit items</span>
                  </button>
                `
              : nothing}
          </div>

          ${store.listRulePickerOpen
            ? renderDraftListRulePicker(store, snap, list.id)
            : nothing}

          <div class="cr-card">
            ${members.length === 0
              ? html`<div class="cr-row">
                  <span class="cr-row-subtitle">
                    No items in this list yet — click "Edit items" to select
                    sites or apps and review before saving.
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
    leadingTile = html`<span class="cr-icon-tile surface"
      >${CHROME_ICONS.globe}</span
    >`;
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
        onLock: () => {
          if (facet.startsWith('app:')) {
            store.requestLockApp(facet.slice(4), info.label);
          } else if (facet.startsWith('web:')) {
            store.requestLockWeb(facet.slice(4), info.label);
          } else if (facet.startsWith('elem:')) {
            store.requestLockElement(facet.slice(5));
          }
        },
        onUnlock: () => {
          if (facet.startsWith('app:')) {
            void store.setAppBlocked(facet.slice(4), false);
          } else if (facet.startsWith('web:')) {
            void store.setWebBlocked(facet.slice(4), false);
          } else if (facet.startsWith('elem:')) {
            void store.setElementEnabled(facet.slice(5), false);
          }
        },
      })}
      ${!list.is_default
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Remove from list"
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
 * Safe Draft Multi-Select Picker inside List Detail:
 * Tapping items ONLY toggles draft selection (`store.listDraftMembers`).
 * Nothing is blocked until the user clicks "Save changes" and confirms!
 */
function renderDraftListRulePicker(
  store: StoreController,
  snap: Snapshot,
  listId: string,
): TemplateResult {
  const draft = store.listDraftMembers;
  const original = new Set(snap.list_members[listId] ?? []);
  let diffCount = 0;
  for (const f of draft) {
    if (!original.has(f)) diffCount++;
  }
  for (const f of original) {
    if (!draft.has(f)) diffCount++;
  }

  const tab = store.listRulePickerTab;
  const q = store.listRulePickerQuery;

  const webServices = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    q,
  ).filter((s) => s.domain !== null);

  const qLower = q.trim().toLowerCase();
  const filteredApps = store.installedApps.filter((a) => {
    const isSys = isSystemUtilityApp(a.app_id, a.label, store.hostInfo.platform);
    const af = `app:${a.app_id}`;
    if (isSys && !store.showSystemApps && !draft.has(af)) {
      return false;
    }
    return (
      !qLower ||
      a.label.toLowerCase().includes(qLower) ||
      a.app_id.toLowerCase().includes(qLower)
    );
  });

  return html`
    <div
      class="cr-card"
      style="padding:12px;display:flex;flex-direction:column;gap:10px;border-color:var(--cr-primary)"
    >
      <div class="cr-row-subtitle" style="font-weight:500;color:var(--cr-text-primary)">
        Select items below, then tap <strong>Save</strong> to apply:
      </div>

      ${renderMaterialSearchField(
        tab === 'websites'
          ? 'Search websites or feeds…'
          : 'Search installed apps…',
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

      ${tab === 'apps'
        ? html`
            <div style="display:flex;justify-content:flex-end">
              <button
                type="button"
                class="cr-filter-pill subtle ${store.showSystemApps
                  ? 'selected'
                  : ''}"
                @click=${() => store.toggleShowSystemApps()}
              >
                ${store.showSystemApps
                  ? 'Hide system tools'
                  : 'Show system tools'}
              </button>
            </div>
          `
        : nothing}

      <div
        class="cr-card"
        style="max-height:260px;overflow-y:auto;box-shadow:none"
      >
        ${tab === 'websites'
          ? webServices.length === 0
            ? html`<div class="cr-row">
                <span class="cr-row-subtitle">No matching website.</span>
              </div>`
            : webServices.map((svc) => {
                const domain = svc.domain!;
                const webFacet = `web:${domain}`;
                const webIn = draft.has(webFacet);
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
                      @click=${() => store.toggleDraftListFacet(webFacet)}
                    >
                      ${webIn ? '✓ Whole site' : '+ Whole site'}
                    </button>
                    ${elems.length > 0
                      ? html`
                          <div
                            class="cr-chip-grid"
                            style="width:100%;padding-left:50px"
                          >
                            ${elems.map((e) => {
                              const ef = `elem:${e.site}|${e.name}`;
                              const inDraft = draft.has(ef);
                              return html`
                                <button
                                  type="button"
                                  class="cr-choice-chip ${inDraft
                                    ? 'selected'
                                    : ''}"
                                  style="height:26px;font-size:11.5px;padding:0 10px"
                                  @click=${() => store.toggleDraftListFacet(ef)}
                                >
                                  ${inDraft ? '✓ ' : '+ '}Hide ${e.name}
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
                const inDraft = draft.has(af);
                const isSys = isSystemUtilityApp(
                  app.app_id,
                  app.label,
                  store.hostInfo.platform,
                );
                return html`
                  <div
                    class="cr-row clickable"
                    @click=${() => store.toggleDraftListFacet(af)}
                  >
                    ${renderAppIconTile(app)}
                    <div class="cr-row-body">
                      <div class="cr-row-title">${app.label}</div>
                      ${isSys
                        ? html`<div class="cr-row-subtitle">System tool</div>`
                        : nothing}
                    </div>
                    <span
                      class="cr-choice-chip ${inDraft ? 'selected' : ''}"
                      style="display:inline-flex;align-items:center"
                    >
                      ${inDraft ? '✓ Selected' : 'Select'}
                    </span>
                  </div>
                `;
              })}
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:2px">
        <button
          type="button"
          class="cr-btn cr-btn-outline"
          @click=${() => store.cancelListRulePicker()}
        >
          Cancel
        </button>
        <button
          type="button"
          class="cr-btn cr-btn-primary"
          @click=${() => void store.commitDraftListChanges(listId)}
        >
          ${diffCount > 0 ? `Save (${diffCount})` : 'Done'}
        </button>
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

  // Only surface companion apps that are actually installed (or already blocked) on this device
  const installedSet = new Set(store.installedApps.map((a) => a.app_id));
  const relevantApps = svc.appIds.filter(
    (id) => installedSet.has(id) || snap.blocked_apps.includes(id),
  );
  const appBlocked =
    relevantApps.length > 0 &&
    relevantApps.every((id) => snap.blocked_apps.includes(id));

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
    summaryParts.push(`${svc.customPathRules.length} page rules`);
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
                  onLock: () => store.requestLockWeb(domain, svc.label),
                  onUnlock: () => void store.setWebBlocked(domain, false),
                })}
              </div>

              ${relevantApps.map((appId) => {
                const blocked = snap.blocked_apps.includes(appId);
                const appFacet = `app:${appId}`;
                return html`
                  <div class="cr-subrow">
                    <span class="cr-subrow-label">Block ${svc.label} app</span>
                    ${renderCommitmentSwitch({
                      locked: blocked,
                      pendingAt: snap.pending_unblocks[appId],
                      busy: store.isRuleBusy(appFacet),
                      nowMs: store.nowMs,
                      ariaLabel: `Block ${svc.label} app`,
                      onLock: () =>
                        store.requestLockApp(appId, `${svc.label} app`),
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
                      onLock: () => store.requestLockElement(elemId, elem.name),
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
                        onLock: () => store.requestLockPathRule(rule),
                        onUnlock: () => void store.setWebBlocked(rule, false),
                      })}
                      <button
                        type="button"
                        class="cr-icon-btn"
                        title="Remove page rule"
                        @click=${() => void store.deletePathRule(rule)}
                      >
                        ${CHROME_ICONS.trash}
                      </button>
                    </div>
                  </div>
                `;
              })}

              <div class="cr-subrow">
                <span class="cr-row-subtitle" style="margin:0">
                  List &amp; time limit
                </span>
                <div style="display:flex;align-items:center;gap:6px">
                  ${editableLists.length > 1
                    ? html`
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
                                ${displayListName(l)}
                              </option>
                            `,
                          )}
                        </select>
                      `
                    : nothing}
                  <button
                    type="button"
                    class="cr-icon-btn"
                    title="Allowed hours & daily limit"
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
                  + Block a specific page on ${domain}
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
              Save favorite pages with the star icon to find them here.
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
            <span>Clear history</span>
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
