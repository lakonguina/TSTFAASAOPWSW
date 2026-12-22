/**
 * @fileoverview Tier 1 Google Chrome "Page Info" (`tune` icon) popover.
 * Lets the user control blocking, distraction-free cosmetic rules, path blocks,
 * list assignment, and schedule for the currently open website in 1 click.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {assignedListForFacet, formatScheduleSummary} from '../utils/format.ts';
import {hostOf, isHttpUrl, matchesDomain, pathOf} from '../utils/url.ts';
import {renderCommitmentSwitch} from './tst-switch.ts';

export function renderSitePopover(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  const tab = store.activeTab;
  if (!snap || !store.sitePopoverOpen) {
    return html`${nothing}`;
  }

  const domain = hostOf(tab.url);
  if (!isHttpUrl(tab.url) || !domain) {
    return html`
      <div class="cr-popover cr-site-popover" role="dialog" aria-label="Site controls">
        <div class="cr-row-title">Internal browser page</div>
        <div class="cr-row-subtitle" style="margin:4px 0 12px">
          Open any website to manage its feed filters, daily timer, or blocking rules here.
        </div>
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          style="width:100%"
          @click=${() => store.openSidePanel('focus')}
        >
          ${CHROME_ICONS.lists}
          <span>Open Blocking</span>
        </button>
      </div>
    `;
  }

  const isSiteBlocked = snap.blocked_web.includes(domain);
  const currentPath = pathOf(tab.url);
  const pathPattern = currentPath ? `${domain}${currentPath}` : '';
  const isPathBlocked =
    pathPattern !== '' && snap.blocked_web.includes(pathPattern);

  const siteElements = store.meta.element_catalog.filter((e) =>
    matchesDomain(domain, e.site),
  );
  const webFacet = `web:${domain}`;
  const currentListId = assignedListForFacet(webFacet, snap);
  const editableLists = snap.rule_lists.filter((l) => l.source_url === null);
  const scheduleSummary = formatScheduleSummary(
    snap.windows[webFacet],
    snap.quotas[webFacet],
    snap.usage_seconds[webFacet] ?? 0,
  );

  return html`
    <div class="cr-popover cr-site-popover" role="dialog" aria-label="Site controls">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px">
        <div style="min-width:0">
          <div style="font-size:14.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            ${domain}
          </div>
          <div class="cr-row-subtitle">${scheduleSummary}</div>
        </div>
        <select
          class="cr-side-select"
          style="flex:0 0 auto;width:auto;max-width:136px;height:30px;font-size:12px"
          title="Assigned list"
          @change=${(e: Event) => {
            const val = (e.target as HTMLSelectElement).value;
            void store.assignFacetToList(webFacet, val);
          }}
        >
          ${editableLists.map(
            (list) => html`
              <option value=${list.id} ?selected=${list.id === currentListId}>
                ${list.is_default && list.name.toLowerCase() === 'my rules'
                  ? 'Default rules'
                  : list.name}
              </option>
            `,
          )}
        </select>
      </div>

      <div class="cr-card">
        <div class="cr-row">
          <div class="cr-row-body">
            <div class="cr-row-title">Block website</div>
            <div class="cr-row-subtitle">Blocks ${domain} across browser &amp; DNS</div>
          </div>
          ${renderCommitmentSwitch({
            locked: isSiteBlocked,
            pendingAt: snap.pending_web_removals[domain],
            busy: store.isRuleBusy(webFacet),
            nowMs: store.nowMs,
            ariaLabel: `Block ${domain}`,
            onLock: () => void store.setWebBlocked(domain, true),
            onUnlock: () => void store.setWebBlocked(domain, false),
          })}
        </div>

        ${pathPattern
          ? html`
              <div class="cr-row">
                <div class="cr-row-body">
                  <div class="cr-row-title">Block path ${currentPath}</div>
                  <div class="cr-row-subtitle">Only lock this section</div>
                </div>
                ${renderCommitmentSwitch({
                  locked: isPathBlocked,
                  pendingAt: snap.pending_web_removals[pathPattern],
                  busy: store.isRuleBusy(`web:${pathPattern}`),
                  nowMs: store.nowMs,
                  ariaLabel: `Block ${pathPattern}`,
                  onLock: () => void store.addPathRule(pathPattern),
                  onUnlock: () => void store.deletePathRule(pathPattern),
                })}
              </div>
            `
          : nothing}
      </div>

      ${siteElements.length > 0
        ? html`
            <div class="cr-section-label" style="margin:14px 2px 6px">
              Hide distractions on ${domain}
            </div>
            <div class="cr-card">
              ${siteElements.map((elem) => {
                const elemId = `${elem.site}|${elem.name}`;
                const enabled = snap.enabled_elements.includes(elemId);
                return html`
                  <div class="cr-row">
                    <div class="cr-row-body">
                      <div class="cr-row-title">${elem.name}</div>
                    </div>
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
            </div>
          `
        : nothing}

      <div style="display:flex;gap:8px;margin-top:14px">
        <button
          type="button"
          class="cr-btn cr-btn-outline"
          style="flex:1"
          @click=${() =>
            store.openDialog({
              kind: 'schedule',
              key: webFacet,
              title: `Schedule · ${domain}`,
            })}
        >
          ${CHROME_ICONS.schedule}
          <span>Hours &amp; Quota</span>
        </button>
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          style="flex:1"
          @click=${() => store.openSidePanel('focus')}
        >
          ${CHROME_ICONS.sidePanel}
          <span>Blocking</span>
        </button>
      </div>
    </div>
  `;
}
