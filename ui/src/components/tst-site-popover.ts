/**
 * @fileoverview Tier 1 Google Chrome "Page Info" (`tune` icon) popover.
 * Lets the user control blocking, distraction-free cosmetic rules, path blocks,
 * list assignment, and schedule for the currently open website in 1 click.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  assignedListForFacet,
  formatCountdown,
  formatScheduleSummary,
} from '../utils/format.ts';
import {hostOf, isHttpUrl, matchesDomain, pathOf} from '../utils/url.ts';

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
          <span>Open Focus &amp; Lists panel</span>
        </button>
      </div>
    `;
  }

  const isSiteBlocked = snap.blocked_web.includes(domain);
  const pendingSiteUnblock = snap.pending_web_removals[domain];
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
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <div>
          <div style="font-size:14.5px;font-weight:600">${domain}</div>
          <div class="cr-row-subtitle">${scheduleSummary}</div>
        </div>
        <select
          class="cr-side-select"
          style="flex:0 0 auto;width:auto;max-width:130px;height:28px;font-size:12px"
          title="Assigned list"
          @change=${(e: Event) => {
            const val = (e.target as HTMLSelectElement).value;
            void store.assignFacetToList(webFacet, val);
          }}
        >
          ${editableLists.map(
            (list) => html`
              <option value=${list.id} ?selected=${list.id === currentListId}>
                ${list.name}
              </option>
            `,
          )}
        </select>
      </div>

      <div class="cr-card">
        <div class="cr-row">
          <div class="cr-row-body">
            <div class="cr-row-title">Block ${domain}</div>
            <div class="cr-row-subtitle">
              ${pendingSiteUnblock !== undefined
                ? html`<span class="cr-pending-chip">
                    Unblocks in ${formatCountdown(pendingSiteUnblock, store.nowMs)}
                  </span>`
                : 'Blocks entire domain across browser & DNS'}
            </div>
          </div>
          <button
            type="button"
            class="md-switch"
            role="switch"
            aria-label="Block entire domain"
            aria-checked=${String(isSiteBlocked)}
            @click=${() => void store.setWebBlocked(domain, !isSiteBlocked)}
          ></button>
        </div>

        ${pathPattern
          ? html`
              <div class="cr-row">
                <div class="cr-row-body">
                  <div class="cr-row-title">Block path ${currentPath}</div>
                  <div class="cr-row-subtitle">Only lock this section of ${domain}</div>
                </div>
                <button
                  type="button"
                  class="md-switch"
                  role="switch"
                  aria-label="Block current path"
                  aria-checked=${String(isPathBlocked)}
                  @click=${() =>
                    isPathBlocked
                      ? void store.deletePathRule(pathPattern)
                      : void store.addPathRule(pathPattern)}
                ></button>
              </div>
            `
          : nothing}
      </div>

      ${siteElements.length > 0
        ? html`
            <div style="font-size:11.5px;font-weight:600;color:var(--cr-text-muted);margin:12px 2px 6px">
              HIDE DISTRACTIONS ON ${domain.toUpperCase()}
            </div>
            <div class="cr-card">
              ${siteElements.map((elem) => {
                const elemId = `${elem.site}|${elem.name}`;
                const enabled = snap.enabled_elements.includes(elemId);
                const pendingAt = snap.pending_elements[elemId];
                return html`
                  <div class="cr-row">
                    <div class="cr-row-body">
                      <div class="cr-row-title">${elem.name}</div>
                      ${pendingAt !== undefined
                        ? html`<div class="cr-row-subtitle">
                            <span class="cr-pending-chip">
                              Unhides in ${formatCountdown(pendingAt, store.nowMs)}
                            </span>
                          </div>`
                        : nothing}
                    </div>
                    <button
                      type="button"
                      class="md-switch"
                      role="switch"
                      aria-label=${`Hide ${elem.name}`}
                      aria-checked=${String(enabled)}
                      @click=${() =>
                        void store.setElementEnabled(elemId, !enabled)}
                    ></button>
                  </div>
                `;
              })}
            </div>
          `
        : nothing}

      <div style="display:flex;gap:8px;margin-top:12px">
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
          <span>All Lists</span>
        </button>
      </div>
    </div>
  `;
}
