/**
 * @fileoverview Full-screen Google Chrome Material 3 internal pages:
 * - `dorabora://blocking`: Lists-only Blocking (Default list, custom schedule/delay
 *   lists, safe draft multi-select item picker, and imported website blocklists).
 * - `dorabora://bookmarks`: Bookmark Manager with instant search.
 * - `dorabora://history`: Browsing History with instant search & clear action.
 * - `dorabora://downloads`: Downloads Manager with folder shortcut.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {InstalledApp, RuleList, Snapshot} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  buildUnifiedServices,
  displayListName,
  formatBytes,
  formatCountdown,
  formatDelay,
  formatFacetLabel,
  formatScheduleSummary,
  formatVisitTime,
  groupHistoryByDay,
  isFacetActive,
  isSystemUtilityApp,
  minutesToHhMm,
} from '../utils/format.ts';
import {faviconUrl, hostOf, looksLikeUrl} from '../utils/url.ts';
import {renderActivityDashboard} from './dorabora-activity-page.ts';
import {
  renderAccountCard,
  renderUnlockWaitTimeCard,
} from './dorabora-settings-page.ts';
import {renderCommitmentSwitch} from './dorabora-switch.ts';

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
          width="22"
          height="22"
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
        referrerpolicy="no-referrer"
        alt=""
        width="22"
        height="22"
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

/** Renders a Material 3 Search Field with accessible clear button. */
export function renderMaterialSearchField(
  placeholder: string,
  value: string,
  onInput: (next: string) => void,
): TemplateResult {
  return html`
    <div class="cr-search-box">
      <span style="color:var(--cr-text-muted)">${CHROME_ICONS.search}</span>
      <input
        type="search"
        aria-label=${placeholder}
        placeholder=${placeholder}
        .value=${value}
        @input=${(e: Event) => onInput((e.target as HTMLInputElement).value)}
      />
      ${value
        ? html`
            <button
              type="button"
              class="cr-search-clear"
              aria-label="Clear search"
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

// =============================================================================
// 1. `dorabora://blocking`: Lists-Only Blocking Page
// =============================================================================

export function renderBlockingPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  const openedList =
    store.openedListId !== null
      ? snap.rule_lists.find((l) => l.id === store.openedListId)
      : undefined;

  if (openedList) {
    return renderListDetailPage(store, snap, openedList);
  }

  const userLists = snap.rule_lists.filter((l) => l.source_url === null);

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          ${store.hostInfo.chromeExtension ||
          store.hostInfo.platform === 'android'
            ? nothing
            : html`
                <button
                  type="button"
                  class="cr-icon-btn"
                  aria-label="Back"
                  title="Back"
                  @click=${() => store.leaveInternalPage()}
                >
                  ${CHROME_ICONS.back}
                </button>
              `}
          <h1 class="cr-page-title">Blocking</h1>
          ${store.blockingTab === 'rules'
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-primary"
                  @click=${() => store.openDialog({kind: 'new-list'})}
                >
                  ${CHROME_ICONS.add}
                  <span>New list</span>
                </button>
                <button
                  type="button"
                  class="cr-icon-btn"
                  aria-label="Refresh installed apps & rules"
                  title="Refresh installed apps & rules"
                  ?disabled=${store.blockingRefreshing}
                  @click=${() => void store.refreshBlockingPage(true)}
                >
                  ${CHROME_ICONS.reload}
                </button>
              `
            : nothing}
        </div>
      </header>

      <main class="cr-page-content">
        <div
          class="cr-blocking-tabs"
          role="tablist"
          aria-label="Blocking sections"
        >
          <button
            type="button"
            role="tab"
            class="cr-blocking-tab ${store.blockingTab === 'rules'
              ? 'is-active'
              : ''}"
            aria-selected=${store.blockingTab === 'rules' ? 'true' : 'false'}
            @click=${() => store.setBlockingTab('rules')}
          >
            Rules
          </button>
          <button
            type="button"
            role="tab"
            class="cr-blocking-tab ${store.blockingTab === 'activity'
              ? 'is-active'
              : ''}"
            aria-selected=${store.blockingTab === 'activity' ? 'true' : 'false'}
            @click=${() => store.setBlockingTab('activity')}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            class="cr-blocking-tab ${store.blockingTab === 'account'
              ? 'is-active'
              : ''}"
            aria-selected=${store.blockingTab === 'account' ? 'true' : 'false'}
            @click=${() => store.setBlockingTab('account')}
          >
            Account
          </button>
        </div>

        ${store.blockingTab === 'activity'
          ? renderActivityDashboard(store)
          : store.blockingTab === 'account'
            ? renderAccountCard(store, snap)
            : html`
                ${renderUnlockWaitTimeCard(store, snap)}

                <div class="cr-section-bar">
                  <span class="cr-section-label">Your rule lists</span>
                </div>

                <div class="cr-card">
                  ${userLists.map((list) =>
                    renderListSummaryRow(store, snap, list),
                  )}
                </div>
              `}
      </main>
    </div>
  `;
}

function renderListSummaryRow(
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
  const ownDelay = snap.list_delays[list.id];
  const effectiveDelay = ownDelay ?? snap.delay_minutes;

  const metaParts: string[] = [
    isImported
      ? `${count.toLocaleString()} sites`
      : `${count} ${count === 1 ? 'active rule' : 'active rules'}`,
  ];
  if (!isImported && effectiveDelay > 0) {
    metaParts.push(`${formatDelay(effectiveDelay, store.isDevSandbox)} wait`);
  }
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
      @click=${() => store.openListDetail(list.id)}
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

function renderListDetailPage(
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
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Back to lists"
            title="Back to lists"
            @click=${() => store.closeOpenedList()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title">${displayName}</h1>
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Refresh installed apps & rules"
            title="Refresh installed apps & rules"
            ?disabled=${store.blockingRefreshing}
            @click=${() => void store.refreshBlockingPage(true)}
          >
            ${CHROME_ICONS.reload}
          </button>
          ${!list.is_default && !isImported
            ? html`
                <button
                  type="button"
                  class="cr-icon-btn"
                  aria-label="Rename list"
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
                  aria-label="Delete list"
                  title="Delete list"
                  @click=${() => void store.deleteList(list.id)}
                >
                  ${CHROME_ICONS.trash}
                </button>
              `
            : nothing}
        </div>
      </header>

      <main class="cr-page-content">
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
                    <div
                      class="cr-row-subtitle"
                      style="overflow-wrap:anywhere;white-space:normal"
                    >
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
                  <span class="cr-icon-tile blue">
                    ${CHROME_ICONS.schedule}
                  </span>
                  <div class="cr-row-body">
                    <div class="cr-row-title">
                      Allowed hours &amp; daily limit
                    </div>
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

              <div class="cr-section-bar" style="flex-wrap:wrap">
                <span class="cr-section-label">
                  Active rules (${members.length})
                </span>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <button
                    type="button"
                    class="cr-btn cr-btn-outline"
                    @click=${() =>
                      store.openDialog({
                        kind: 'add-path-rule',
                        initialDomain: '',
                        listId: list.id,
                      })}
                  >
                    + Custom URL
                  </button>
                  ${!store.listRulePickerOpen
                    ? html`
                        <button
                          type="button"
                          class="cr-btn cr-btn-primary"
                          @click=${() => store.openListRulePicker(list.id)}
                        >
                          ${CHROME_ICONS.add}
                          <span>Add rules</span>
                        </button>
                      `
                    : nothing}
                </div>
              </div>

              ${store.listRulePickerOpen
                ? renderDraftListRulePicker(store, snap, list.id)
                : nothing}

              <div class="cr-card">
                ${members.length === 0
                  ? html`<div class="cr-row">
                      <div class="cr-row-body">
                        <div class="cr-row-title">No rules in this list yet</div>
                        <div class="cr-row-subtitle">
                          Tap "Add rules" to pick websites, feed filters,
                          installed apps, or imported blocklists.
                        </div>
                      </div>
                    </div>`
                  : members.map((facet) =>
                      renderListMemberRow(store, snap, facet),
                    )}
              </div>
            `}
      </main>
    </div>
  `;
}

function renderListMemberRow(
  store: StoreController,
  snap: Snapshot,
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
  } else if (facet.startsWith('import:')) {
    pendingAt = snap.pending_list_removals[facet.slice(7)];
  }

  let leadingTile: TemplateResult;
  if (facet.startsWith('import:')) {
    leadingTile = html`<span class="cr-icon-tile emerald"
      >${CHROME_ICONS.shieldCheck}</span
    >`;
  } else if (facet.startsWith('app:')) {
    const appId = facet.slice(4);
    const foundApp = store.installedApps.find((a) => a.app_id === appId);
    const matchedService = snap.services.find(
      (s) => s.packages.includes(appId) || s.linux_apps.includes(appId),
    );
    leadingTile = foundApp
      ? renderAppIconTile(foundApp)
      : matchedService?.domain
        ? renderWebsiteIconTile(matchedService.domain)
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

  const ownWin = snap.windows[facet];
  const ownQuota = snap.quotas[facet];
  const subtitleParts: string[] = [info.kind];
  if (facet.startsWith('import:')) {
    const count = snap.list_import_counts[facet.slice(7)] ?? 0;
    subtitleParts.push(`${count.toLocaleString()} sites`);
  }
  if (ownWin !== undefined || ownQuota !== undefined) {
    subtitleParts.push(
      formatScheduleSummary(
        ownWin,
        ownQuota,
        snap.usage_seconds[facet] ?? 0,
      ),
    );
  }

  return html`
    <div class="cr-row">
      ${leadingTile}
      <div class="cr-row-body">
        <div class="cr-row-title">${info.label}</div>
        <div class="cr-row-subtitle">${subtitleParts.join(' · ')}</div>
      </div>
      <button
        type="button"
        class="cr-icon-btn"
        aria-label="Item schedule"
        title="Allowed hours & daily limit"
        @click=${() =>
          store.openDialog({
            kind: 'schedule',
            key: facet,
            title: `Schedule · ${info.label}`,
          })}
      >
        ${CHROME_ICONS.schedule}
      </button>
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
            const pattern = facet.slice(4);
            if (snap.user_rules.includes(pattern) || pattern.includes('/')) {
              store.requestLockPathRule(pattern);
            } else {
              store.requestLockWeb(pattern, info.label);
            }
          } else if (facet.startsWith('elem:')) {
            store.requestLockElement(facet.slice(5));
          } else if (facet.startsWith('import:')) {
            void store.cancelImportedListRemoval(facet.slice(7));
          }
        },
        onUnlock: () => {
          if (facet.startsWith('app:')) {
            void store.setAppBlocked(facet.slice(4), false);
          } else if (facet.startsWith('web:')) {
            const pattern = facet.slice(4);
            if (snap.user_rules.includes(pattern)) {
              void store.deletePathRule(pattern);
            } else {
              void store.setWebBlocked(pattern, false);
            }
          } else if (facet.startsWith('elem:')) {
            void store.setElementEnabled(facet.slice(5), false);
          } else if (facet.startsWith('import:')) {
            void store.removeImportedList(facet.slice(7));
          }
        },
      })}
    </div>
  `;
}

function renderDraftListRulePicker(
  store: StoreController,
  snap: Snapshot,
  listId: string,
): TemplateResult {
  const draft = store.listDraftMembers;
  const alreadyInList = new Set(snap.list_members[listId] ?? []);
  const otherListNameByFacet = new Map<string, string>();
  for (const other of snap.rule_lists) {
    if (other.source_url !== null || other.id === listId) continue;
    const otherName = displayListName(other);
    for (const member of snap.list_members[other.id] ?? []) {
      if (!otherListNameByFacet.has(member)) {
        otherListNameByFacet.set(member, otherName);
      }
    }
  }
  const selectedCount = [...draft].filter(
    (f) => !alreadyInList.has(f) && !otherListNameByFacet.has(f),
  ).length;

  const tab = store.listRulePickerTab;
  const q = store.listRulePickerQuery;

  const webServices = buildUnifiedServices(
    snap,
    store.installedApps,
    store.hostInfo.platform,
    q,
  ).filter((s) => s.domain !== null);

  const trimmedQuery = q.trim();
  const customCleanPattern = looksLikeUrl(trimmedQuery)
    ? trimmedQuery
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .replace(/\/+$/, '')
        .toLowerCase()
    : '';
  const showCustomUrlRow =
    tab === 'websites' &&
    customCleanPattern !== '' &&
    (customCleanPattern.includes('/') ||
      !webServices.some((s) => s.domain === customCleanPattern));

  const qLower = trimmedQuery.toLowerCase();
  interface PickerAppItem {
    readonly app: InstalledApp;
    readonly installed: boolean;
    readonly fallbackDomain: string | null;
  }
  const coveredAppIds = new Set<string>();
  const coveredLabels = new Set<string>();
  const allPickerApps: PickerAppItem[] = [];
  for (const inst of store.installedApps) {
    coveredAppIds.add(inst.app_id.toLowerCase());
    coveredLabels.add(inst.label.trim().toLowerCase());
    allPickerApps.push({app: inst, installed: true, fallbackDomain: null});
  }
  for (const svc of snap.services) {
    const candidates =
      store.hostInfo.platform === 'android' ? svc.packages : svc.linux_apps;
    if (candidates.length === 0) continue;
    const anyAlreadyInstalled =
      candidates.some((id) => coveredAppIds.has(id.toLowerCase())) ||
      coveredLabels.has(svc.label.trim().toLowerCase());
    if (anyAlreadyInstalled) continue;
    const primaryId = candidates[0]!;
    coveredAppIds.add(primaryId.toLowerCase());
    coveredLabels.add(svc.label.trim().toLowerCase());
    allPickerApps.push({
      app: {app_id: primaryId, label: svc.label},
      installed: false,
      fallbackDomain: svc.domain,
    });
  }
  allPickerApps.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.app.label.localeCompare(b.app.label);
  });

  const filteredApps = allPickerApps.filter(({app: a, installed}) => {
    const isSys =
      installed &&
      isSystemUtilityApp(a.app_id, a.label, store.hostInfo.platform);
    const af = `app:${a.app_id}`;
    if (
      isSys &&
      !store.showSystemApps &&
      !draft.has(af) &&
      !alreadyInList.has(af)
    ) {
      return false;
    }
    return (
      !qLower ||
      a.label.toLowerCase().includes(qLower) ||
      a.app_id.toLowerCase().includes(qLower)
    );
  });

  const importedLists = snap.rule_lists.filter((l) => l.source_url !== null);
  const filteredPresets = store.meta.blocklist_presets.filter(
    (p) =>
      !qLower ||
      p.label.toLowerCase().includes(qLower) ||
      p.url.toLowerCase().includes(qLower),
  );
  const otherImported = importedLists.filter(
    (l) =>
      !store.meta.blocklist_presets.some((p) => p.url === l.source_url) &&
      (!qLower ||
        l.name.toLowerCase().includes(qLower) ||
        (l.source_url ?? '').toLowerCase().includes(qLower)),
  );

  return html`
    <div class="cr-card cr-picker-card">
      <div class="cr-picker-top">
        <div class="cr-row-title">
          Add websites, feed filters, apps, or blocklists
        </div>
        <div class="cr-row-subtitle">
          Select as many items as you want, then tap
          <strong>Add &amp; lock</strong> to confirm.
        </div>
      </div>

      ${renderMaterialSearchField(
        tab === 'websites'
          ? 'Search websites, feeds, or type any URL (e.g. x.com/explore)…'
          : tab === 'apps'
            ? 'Search installed or popular addictive apps…'
            : 'Search blocklists (e.g. Porn, Gambling, Social)…',
        q,
        (next) => store.setListRulePickerQuery(next),
      )}

      <div class="cr-segmented">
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
        <button
          type="button"
          class="cr-seg-btn ${tab === 'blocklists' ? 'active' : ''}"
          @click=${() => store.setListRulePickerTab('blocklists')}
        >
          ${CHROME_ICONS.shieldCheck}
          <span>Blocklists</span>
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
        : tab === 'blocklists'
          ? html`
              <div style="display:flex;justify-content:flex-end">
                <button
                  type="button"
                  class="cr-btn cr-btn-tonal"
                  @click=${() =>
                    store.openDialog({kind: 'import-blocklist', listId})}
                >
                  ${CHROME_ICONS.download}
                  <span>+ Import from URL</span>
                </button>
              </div>
            `
          : nothing}

      <div class="cr-card cr-picker-list">
        ${tab === 'websites'
          ? html`
              ${showCustomUrlRow
                ? (() => {
                    const customFacet = `web:${customCleanPattern}`;
                    const inList = alreadyInList.has(customFacet);
                    const inOther = otherListNameByFacet.get(customFacet);
                    const inDraft = draft.has(customFacet);
                    return html`
                      <div class="cr-row">
                        ${renderWebsiteIconTile(hostOf(customCleanPattern))}
                        <div class="cr-row-body">
                          <div class="cr-row-title">${customCleanPattern}</div>
                          <div class="cr-row-subtitle">Custom URL rule</div>
                        </div>
                        <button
                          type="button"
                          class="cr-choice-chip ${inList || inDraft
                            ? 'selected'
                            : ''}"
                          ?disabled=${inList || Boolean(inOther)}
                          @click=${() =>
                            store.toggleDraftListFacet(customFacet)}
                        >
                          ${inList
                            ? '✓ In list'
                            : inOther
                              ? `In "${inOther}"`
                              : inDraft
                                ? '✓ Selected'
                                : '+ Add URL'}
                        </button>
                      </div>
                    `;
                  })()
                : nothing}
              ${webServices.length === 0 && !showCustomUrlRow
                ? html`<div class="cr-row">
                    <span class="cr-row-subtitle">
                      No matching website. Type a domain like
                      <code>example.com</code> to add it.
                    </span>
                  </div>`
                : webServices.map((svc) => {
                    const domain = svc.domain!;
                    const webFacet = `web:${domain}`;
                    const webInList = alreadyInList.has(webFacet);
                    const webInOther = otherListNameByFacet.get(webFacet);
                    const webInDraft = draft.has(webFacet);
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
                          class="cr-choice-chip ${webInList || webInDraft
                            ? 'selected'
                            : ''}"
                          ?disabled=${webInList || Boolean(webInOther)}
                          @click=${() => store.toggleDraftListFacet(webFacet)}
                        >
                          ${webInList
                            ? '✓ In list'
                            : webInOther
                              ? `In "${webInOther}"`
                              : webInDraft
                                ? '✓ Whole site'
                                : '+ Whole site'}
                        </button>
                        ${elems.length > 0
                          ? html`
                              <div class="cr-picker-subchips">
                                ${elems.map((e) => {
                                  const ef = `elem:${e.site}|${e.name}`;
                                  const elemInList = alreadyInList.has(ef);
                                  const elemInOther =
                                    otherListNameByFacet.get(ef);
                                  const elemInDraft = draft.has(ef);
                                  return html`
                                    <button
                                      type="button"
                                      class="cr-choice-chip ${elemInList ||
                                      elemInDraft
                                        ? 'selected'
                                        : ''}"
                                      style="height:28px;font-size:12px;padding:0 10px"
                                      ?disabled=${elemInList ||
                                      Boolean(elemInOther)}
                                      @click=${() =>
                                        store.toggleDraftListFacet(ef)}
                                    >
                                      ${elemInOther
                                        ? `Hide ${e.name} · In "${elemInOther}"`
                                        : `${
                                            elemInList || elemInDraft
                                              ? '✓ '
                                              : '+ '
                                          }Hide ${e.name}`}
                                    </button>
                                  `;
                                })}
                              </div>
                            `
                          : nothing}
                      </div>
                    `;
                  })}
            `
          : tab === 'apps'
            ? filteredApps.length === 0
              ? html`<div class="cr-row">
                  <span class="cr-row-subtitle">No matching apps.</span>
                </div>`
              : filteredApps.map(({app, installed, fallbackDomain}) => {
                  const af = `app:${app.app_id}`;
                  const inList = alreadyInList.has(af);
                  const inOther = otherListNameByFacet.get(af);
                  const lockedElsewhere = inList || Boolean(inOther);
                  const inDraft = draft.has(af);
                  const isSys =
                    installed &&
                    isSystemUtilityApp(
                      app.app_id,
                      app.label,
                      store.hostInfo.platform,
                    );
                  return html`
                    <div
                      class="cr-row ${lockedElsewhere ? '' : 'clickable'}"
                      @click=${() => {
                        if (!lockedElsewhere) {
                          store.toggleDraftListFacet(af);
                        }
                      }}
                    >
                      ${installed
                        ? renderAppIconTile(app)
                        : fallbackDomain
                          ? renderWebsiteIconTile(fallbackDomain)
                          : renderAppIconTile(app)}
                      <div class="cr-row-body">
                        <div class="cr-row-title">${app.label}</div>
                        ${isSys
                          ? html`<div class="cr-row-subtitle">System tool</div>`
                          : !installed
                            ? html`<div class="cr-row-subtitle">
                                Not installed · Pre-block
                              </div>`
                            : nothing}
                      </div>
                      <button
                        type="button"
                        class="cr-choice-chip ${inList || inDraft
                          ? 'selected'
                          : ''}"
                        ?disabled=${lockedElsewhere}
                      >
                        ${inList
                          ? '✓ In list'
                          : inOther
                            ? `In "${inOther}"`
                            : inDraft
                              ? '✓ Selected'
                              : '+ Select'}
                      </button>
                    </div>
                  `;
                })
            : html`
                ${filteredPresets.map((preset) => {
                  const existingImp = importedLists.find(
                    (l) => l.source_url === preset.url,
                  );
                  const facet = existingImp
                    ? `import:${existingImp.id}`
                    : `preset:${preset.url}`;
                  const inList = existingImp
                    ? alreadyInList.has(`import:${existingImp.id}`)
                    : false;
                  const inOther = existingImp
                    ? otherListNameByFacet.get(`import:${existingImp.id}`)
                    : undefined;
                  const lockedElsewhere = inList || Boolean(inOther);
                  const inDraft = draft.has(facet);
                  const count = existingImp
                    ? (snap.list_import_counts[existingImp.id] ?? 0)
                    : 0;
                  return html`
                    <div
                      class="cr-row ${lockedElsewhere ? '' : 'clickable'}"
                      @click=${() => {
                        if (!lockedElsewhere) {
                          store.toggleDraftListFacet(facet);
                        }
                      }}
                    >
                      <span class="cr-icon-tile emerald">
                        ${CHROME_ICONS.shieldCheck}
                      </span>
                      <div class="cr-row-body">
                        <div class="cr-row-title">${preset.label}</div>
                        <div class="cr-row-subtitle">
                          ${existingImp
                            ? `Blocklist · ${count.toLocaleString()} sites`
                            : 'Ready-made website blocklist'}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="cr-choice-chip ${inList || inDraft
                          ? 'selected'
                          : ''}"
                        ?disabled=${lockedElsewhere}
                      >
                        ${inList
                          ? '✓ In list'
                          : inOther
                            ? `In "${inOther}"`
                            : inDraft
                              ? '✓ Selected'
                              : '+ Select'}
                      </button>
                    </div>
                  `;
                })}
                ${otherImported.map((imp) => {
                  const facet = `import:${imp.id}`;
                  const inList = alreadyInList.has(facet);
                  const inOther = otherListNameByFacet.get(facet);
                  const lockedElsewhere = inList || Boolean(inOther);
                  const inDraft = draft.has(facet);
                  const count = snap.list_import_counts[imp.id] ?? 0;
                  return html`
                    <div
                      class="cr-row ${lockedElsewhere ? '' : 'clickable'}"
                      @click=${() => {
                        if (!lockedElsewhere) {
                          store.toggleDraftListFacet(facet);
                        }
                      }}
                    >
                      <span class="cr-icon-tile emerald">
                        ${CHROME_ICONS.shieldCheck}
                      </span>
                      <div class="cr-row-body">
                        <div class="cr-row-title">${imp.name}</div>
                        <div class="cr-row-subtitle">
                          ${count.toLocaleString()} sites · ${imp.source_url}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="cr-choice-chip ${inList || inDraft
                          ? 'selected'
                          : ''}"
                        ?disabled=${lockedElsewhere}
                      >
                        ${inList
                          ? '✓ In list'
                          : inOther
                            ? `In "${inOther}"`
                            : inDraft
                              ? '✓ Selected'
                              : '+ Select'}
                      </button>
                    </div>
                  `;
                })}
                ${filteredPresets.length === 0 && otherImported.length === 0
                  ? html`<div class="cr-row">
                      <span class="cr-row-subtitle">
                        No matching blocklists. Tap "+ Import from URL" to add a
                        custom domain list.
                      </span>
                    </div>`
                  : nothing}
              `}
      </div>

      <div class="cr-picker-actions">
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
          ?disabled=${selectedCount === 0}
          @click=${() => void store.commitDraftListChanges(listId)}
        >
          ${selectedCount > 0 ? `Add & lock (${selectedCount})` : 'Add & lock'}
        </button>
      </div>
    </div>
  `;
}

// =============================================================================
// 2. `dorabora://bookmarks`: Full-Screen Bookmarks Manager
// =============================================================================

export function renderBookmarksPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  const folders = Array.from(
    new Set(
      snap.bookmarks
        .map((b) => (b.folder ?? '').trim())
        .filter((f) => f.length > 0),
    ),
  ).sort((a, b) => a.localeCompare(b));

  const activeFolder = store.bookmarkFolderFilter;
  const q = store.pageSearchQuery.trim().toLowerCase();
  const filtered = snap.bookmarks.filter((b) => {
    const bFolder = (b.folder ?? '').trim();
    if (activeFolder === '__root__' && bFolder !== '') {
      return false;
    }
    if (
      activeFolder !== '' &&
      activeFolder !== '__root__' &&
      bFolder !== activeFolder
    ) {
      return false;
    }
    if (!q) return true;
    return (
      b.title.toLowerCase().includes(q) ||
      b.url.toLowerCase().includes(q) ||
      bFolder.toLowerCase().includes(q)
    );
  });

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Back"
            title="Back"
            @click=${() => store.leaveInternalPage()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title">Bookmarks</h1>
          <label
            class="cr-btn cr-btn-tonal"
            style="cursor:pointer"
            title="Import Netscape/Chrome bookmarks HTML file"
          >
            ${CHROME_ICONS.upload}
            <span>Import HTML</span>
            <input
              type="file"
              accept=".html,.htm,text/html"
              style="display:none"
              @change=${(e: Event) => {
                const input = e.currentTarget as HTMLInputElement;
                const file = input.files?.[0];
                if (!file) return;
                void file.text().then((raw) => {
                  void store.importBookmarksHtml(raw);
                  input.value = '';
                });
              }}
            />
          </label>
          ${snap.bookmarks.length > 0
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  title="Export bookmarks to Chrome-compatible HTML"
                  @click=${() => store.exportBookmarksHtml()}
                >
                  ${CHROME_ICONS.download}
                  <span>Export HTML</span>
                </button>
              `
            : nothing}
        </div>
      </header>

      <main class="cr-page-content">
        ${snap.bookmarks.length > 0
          ? renderMaterialSearchField(
              'Search bookmarks or folders…',
              store.pageSearchQuery,
              (next) => store.setPageSearchQuery(next),
            )
          : nothing}

        ${folders.length > 0
          ? html`
              <div class="cr-filter-pills">
                <button
                  type="button"
                  class="cr-filter-pill ${activeFolder === ''
                    ? 'selected'
                    : ''}"
                  @click=${() => store.setBookmarkFolderFilter('')}
                >
                  All (${snap.bookmarks.length})
                </button>
                <button
                  type="button"
                  class="cr-filter-pill ${activeFolder === '__root__'
                    ? 'selected'
                    : ''}"
                  @click=${() => store.setBookmarkFolderFilter('__root__')}
                >
                  Bookmarks bar
                </button>
                ${folders.map(
                  (folder) => html`
                    <button
                      type="button"
                      class="cr-filter-pill ${activeFolder === folder
                        ? 'selected'
                        : ''}"
                      @click=${() => store.setBookmarkFolderFilter(folder)}
                    >
                      ${folder}
                    </button>
                  `,
                )}
              </div>
            `
          : nothing}

        <div class="cr-card">
          ${filtered.length === 0
            ? html`<div class="cr-row">
                <span class="cr-row-subtitle">
                  ${snap.bookmarks.length === 0
                    ? 'Save favorite pages with the star button or import a Chrome bookmarks HTML file.'
                    : 'No matching bookmarks.'}
                </span>
              </div>`
            : filtered.map(
                (bm) => html`
                  <div class="cr-row">
                    ${renderWebsiteIconTile(bm.url)}
                    <button
                      type="button"
                      class="cr-row-body"
                      style="text-align:left"
                      title="Click to open · Middle-click to open in new tab"
                      @click=${() => void store.navigateActiveTab(bm.url)}
                      @auxclick=${(e: MouseEvent) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          void store.openTab(bm.url, false);
                        }
                      }}
                    >
                      <div class="cr-row-title">${bm.title || bm.url}</div>
                      <div class="cr-row-subtitle">
                        ${(bm.folder ?? '').trim()
                          ? `${bm.folder} · ${bm.url}`
                          : bm.url}
                      </div>
                    </button>
                    <button
                      type="button"
                      class="cr-icon-btn"
                      aria-label="Edit bookmark or folder"
                      title="Edit name or folder"
                      @click=${() =>
                        store.openDialog({
                          kind: 'edit-bookmark',
                          url: bm.url,
                          title: bm.title,
                          folder: bm.folder ?? '',
                          isNew: false,
                        })}
                    >
                      ${CHROME_ICONS.edit}
                    </button>
                    <button
                      type="button"
                      class="cr-icon-btn"
                      aria-label="Remove bookmark"
                      title="Remove bookmark"
                      @click=${() => void store.removeBookmark(bm.url)}
                    >
                      ${CHROME_ICONS.trash}
                    </button>
                  </div>
                `,
              )}
        </div>
      </main>
    </div>
  `;
}

// =============================================================================
// 3. `dorabora://history`: Timestamped Day-Grouped Browsing History
// =============================================================================

export function renderHistoryPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  const totalCount =
    (snap.history_entries?.length ?? 0) > 0
      ? snap.history_entries!.length
      : snap.history.length;
  const groups = groupHistoryByDay(
    snap.history_entries,
    snap.history,
    store.pageSearchQuery,
    store.nowMs,
  );

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Back"
            title="Back"
            @click=${() => store.leaveInternalPage()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title">History</h1>
          ${totalCount > 0
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  @click=${() => void store.clearHistory()}
                >
                  ${CHROME_ICONS.trash}
                  <span>Clear browsing data</span>
                </button>
              `
            : nothing}
        </div>
      </header>

      <main class="cr-page-content">
        ${totalCount > 0
          ? renderMaterialSearchField(
              'Search history…',
              store.pageSearchQuery,
              (next) => store.setPageSearchQuery(next),
            )
          : nothing}

        ${groups.length === 0
          ? html`
              <div class="cr-card">
                <div class="cr-row">
                  <span class="cr-row-subtitle">
                    ${totalCount === 0
                      ? 'No browsing history yet. Pages opened in Incognito tabs never appear here.'
                      : 'No matching history entries.'}
                  </span>
                </div>
              </div>
            `
          : groups.map(
              (group) => html`
                <div class="cr-section-bar">
                  <span class="cr-section-label">${group.dayLabel}</span>
                </div>
                <div class="cr-card">
                  ${group.items.map((entry) => {
                    const timeStr = formatVisitTime(entry.visited_ms);
                    return html`
                      <div
                        class="cr-row clickable"
                        title="Click to open · Middle-click to open in new tab"
                        @click=${() => void store.navigateActiveTab(entry.url)}
                        @auxclick=${(e: MouseEvent) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void store.openTab(entry.url, false);
                          }
                        }}
                      >
                        ${timeStr
                          ? html`<span class="cr-history-time"
                              >${timeStr}</span
                            >`
                          : nothing}
                        ${renderWebsiteIconTile(entry.url)}
                        <div class="cr-row-body">
                          <div class="cr-row-title">
                            ${entry.title || hostOf(entry.url) || entry.url}
                          </div>
                          <div class="cr-row-subtitle">${entry.url}</div>
                        </div>
                        <button
                          type="button"
                          class="cr-icon-btn"
                          aria-label="Remove from history"
                          title="Remove from history"
                          @click=${(e: MouseEvent) => {
                            e.stopPropagation();
                            void store.removeHistoryEntry(
                              entry.url,
                              entry.visited_ms,
                            );
                          }}
                        >
                          ${CHROME_ICONS.close}
                        </button>
                      </div>
                    `;
                  })}
                </div>
              `,
            )}
      </main>
    </div>
  `;
}

// =============================================================================
// 4. `dorabora://downloads`: Live Progress & Downloads Manager
// =============================================================================

export function renderDownloadsPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }
  const isDesktop = store.hostInfo.platform === 'desktop';
  const q = store.pageSearchQuery.trim().toLowerCase();
  const liveItems = q
    ? store.liveDownloads.filter(
        (d) =>
          d.name.toLowerCase().includes(q) || d.url.toLowerCase().includes(q),
      )
    : store.liveDownloads;
  const liveUrls = new Set(store.liveDownloads.map((d) => d.url));
  const filteredSaved = (
    q
      ? snap.downloads.filter(
          (d) =>
            d.name.toLowerCase().includes(q) || d.url.toLowerCase().includes(q),
        )
      : snap.downloads
  ).filter((d) => !liveUrls.has(d.url));

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Back"
            title="Back"
            @click=${() => store.leaveInternalPage()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title">Downloads</h1>
          <button
            type="button"
            class="cr-btn cr-btn-tonal"
            @click=${() => void store.bridge.openDownloadsFolder()}
          >
            ${CHROME_ICONS.folder}
            <span>Open folder</span>
          </button>
          ${snap.downloads.length > 0 || store.liveDownloads.length > 0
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
      </header>

      <main class="cr-page-content">
        ${snap.downloads.length + store.liveDownloads.length > 3
          ? renderMaterialSearchField(
              'Search downloads…',
              store.pageSearchQuery,
              (next) => store.setPageSearchQuery(next),
            )
          : nothing}

        ${isDesktop
          ? html`
              <div class="cr-card">
                <div class="cr-row">
                  <div class="cr-row-body">
                    <div class="cr-row-title">
                      Ask where to save each file before downloading
                    </div>
                  </div>
                  <button
                    type="button"
                    class="md-switch"
                    role="switch"
                    aria-label="Ask where to save each file before downloading"
                    aria-checked=${String(store.askDownloadPath)}
                    @click=${() =>
                      store.setAskDownloadPath(!store.askDownloadPath)}
                  ></button>
                </div>
              </div>
            `
          : nothing}

        ${liveItems.length > 0
          ? html`
              <div class="cr-card">
                ${liveItems.map((dl) => {
                  const isActive = dl.state === 'progressing';
                  const hasTotal = dl.totalBytes > 0;
                  const pct = hasTotal
                    ? Math.min(
                        100,
                        Math.round((dl.receivedBytes / dl.totalBytes) * 100),
                      )
                    : null;
                  const statusText =
                    dl.state === 'completed'
                      ? `${formatBytes(dl.receivedBytes || dl.totalBytes)} · Completed`
                      : dl.state === 'cancelled'
                        ? 'Cancelled'
                        : dl.state === 'interrupted'
                          ? 'Interrupted'
                          : `${formatBytes(dl.receivedBytes)}${hasTotal ? ` / ${formatBytes(dl.totalBytes)} (${pct}%)` : ''}${dl.paused ? ' · Paused' : ''}`;

                  return html`
                    <div class="cr-row" style="align-items:flex-start">
                      <span class="cr-icon-tile blue">
                        ${CHROME_ICONS.download}
                      </span>
                      <div class="cr-row-body">
                        <div class="cr-row-title">${dl.name}</div>
                        <div class="cr-row-subtitle" role="status">
                          ${statusText}
                        </div>
                        ${isActive
                          ? hasTotal
                            ? html`<progress
                                class="cr-progress"
                                aria-label="Download progress for ${dl.name}"
                                max=${dl.totalBytes}
                                .value=${dl.receivedBytes}
                              ></progress>`
                            : html`<progress
                                class="cr-progress"
                                aria-label="Downloading ${dl.name}"
                              ></progress>`
                          : nothing}
                      </div>
                      <div style="display:flex;align-items:center;gap:6px">
                        ${isActive
                          ? html`
                              <button
                                type="button"
                                class="cr-icon-btn"
                                title=${dl.paused ? 'Resume' : 'Pause'}
                                @click=${() =>
                                  void store.controlDownload(
                                    dl.id,
                                    dl.paused ? 'resume' : 'pause',
                                  )}
                              >
                                ${dl.paused
                                  ? CHROME_ICONS.play
                                  : CHROME_ICONS.pause}
                              </button>
                              <button
                                type="button"
                                class="cr-icon-btn"
                                title="Cancel download"
                                @click=${() =>
                                  void store.controlDownload(dl.id, 'cancel')}
                              >
                                ${CHROME_ICONS.close}
                              </button>
                            `
                          : dl.state === 'completed'
                            ? html`
                                <button
                                  type="button"
                                  class="cr-btn cr-btn-tonal"
                                  @click=${() =>
                                    void store.controlDownload(
                                      dl.id,
                                      'show',
                                      dl.savePath,
                                    )}
                                >
                                  Show in folder
                                </button>
                              `
                            : nothing}
                      </div>
                    </div>
                  `;
                })}
              </div>
            `
          : nothing}

        ${filteredSaved.length > 0 || liveItems.length === 0
          ? html`
              <div class="cr-card">
                ${filteredSaved.length === 0
                  ? html`<div class="cr-row">
                      <span class="cr-row-subtitle">
                        ${snap.downloads.length === 0
                          ? 'No downloads yet.'
                          : 'No matching downloads.'}
                      </span>
                    </div>`
                  : filteredSaved.map(
                      (d) => html`
                        <div
                          class="cr-row clickable"
                          @click=${() =>
                            void store.bridge.openDownloadsFolder()}
                        >
                          <span class="cr-icon-tile blue">
                            ${CHROME_ICONS.download}
                          </span>
                          <div class="cr-row-body">
                            <div class="cr-row-title">${d.name}</div>
                            <div class="cr-row-subtitle">${d.url}</div>
                          </div>
                        </div>
                      `,
                    )}
              </div>
            `
          : nothing}
      </main>
    </div>
  `;
}
