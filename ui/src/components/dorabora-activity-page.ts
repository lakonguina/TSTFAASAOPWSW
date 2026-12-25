/**
 * @fileoverview Built-in cross-device Activity Dashboard (`dorabora://activity`) and
 * shared embedded dashboard rendered directly inside Settings -> Account.
 *
 * Authenticates directly with the host's native Firebase token (PC or Android),
 * so users inspect BigQuery screen time across devices with crisp Y-axis scale,
 * non-truncated date/hour ticks, and interactive hover/tap tooltips.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  buildDailySeries,
  buildHourlySeries,
  formatAxisDuration,
  formatDuration,
  niceDurationScale,
  pickAxisTickIndices,
  type ActivityChartBar,
} from '../utils/activity_chart.ts';
import {SETTINGS_URL} from '../utils/url.ts';

function formatPct(part: number, total: number): string {
  if (!total) return '0%';
  return `${Math.round((part / total) * 100)}% of total`;
}

function renderInteractiveBarChart(options: {
  readonly chartId: 'daily' | 'hourly';
  readonly title: string;
  readonly seriesALabel: string;
  readonly seriesBLabel: string;
  readonly items: readonly ActivityChartBar[];
  readonly activeIndex: number | null;
  readonly maxTicks: number;
  readonly store: StoreController;
}): TemplateResult {
  const {
    chartId,
    title,
    seriesALabel,
    seriesBLabel,
    items,
    activeIndex,
    maxTicks,
    store,
  } = options;

  const hasAnyData = items.some((i) => i.total > 0);
  const rawMax = Math.max(0, ...items.map((i) => i.total));
  const yMax = niceDurationScale(rawMax);
  const yMid = Math.round(yMax / 2);
  const tickIndices = pickAxisTickIndices(items.length, maxTicks);
  const activeItem =
    activeIndex !== null && activeIndex >= 0 && activeIndex < items.length
      ? items[activeIndex]
      : null;

  const tooltipAlign =
    activeIndex === null || items.length <= 1
      ? 'center'
      : activeIndex <= Math.floor(items.length * 0.22)
        ? 'left'
        : activeIndex >= Math.ceil(items.length * 0.78)
          ? 'right'
          : 'center';
  const activePct =
    activeIndex !== null && items.length > 0
      ? ((activeIndex + 0.5) / items.length) * 100
      : 50;

  return html`
    <div
      class="cr-card cr-chart-card"
      @pointerleave=${() => store.setHoveredChartBar(chartId, null)}
    >
      <div class="cr-chart-head">
        <div>
          <div class="cr-row-title">${title}</div>
          <div class="cr-chart-readout">
            ${activeItem
              ? html`
                  <strong>${activeItem.fullLabel}</strong> ·
                  ${formatDuration(activeItem.total)}
                  (${seriesALabel} ${formatDuration(activeItem.a)},
                  ${seriesBLabel} ${formatDuration(activeItem.b)})
                `
              : html`Hover or tap a bar for exact duration`}
          </div>
        </div>
        <div class="cr-chart-legend" aria-hidden="true">
          <span class="cr-legend-item">
            <span class="cr-legend-dot primary"></span>${seriesALabel}
          </span>
          <span class="cr-legend-item">
            <span class="cr-legend-dot secondary"></span>${seriesBLabel}
          </span>
        </div>
      </div>

      ${!hasAnyData
        ? html`
            <div class="cr-chart-empty">
              No activity synced in this window yet.
            </div>
          `
        : html`
            <div class="cr-chart-frame">
              <div class="cr-chart-yaxis" aria-hidden="true">
                <span>${formatAxisDuration(yMax)}</span>
                <span>${formatAxisDuration(yMid)}</span>
                <span>0</span>
              </div>

              <div class="cr-chart-plot-wrap">
                ${activeItem
                  ? html`
                      <div
                        class="cr-chart-tooltip align-${tooltipAlign}"
                        style=${`left:${activePct.toFixed(2)}%`}
                        role="status"
                      >
                        <div class="cr-chart-tooltip-title">
                          ${activeItem.fullLabel}
                        </div>
                        <div class="cr-chart-tooltip-total">
                          ${formatDuration(activeItem.total)}
                        </div>
                        <div class="cr-chart-tooltip-split">
                          <span>
                            <i class="cr-legend-dot primary"></i>
                            ${seriesALabel}: ${formatDuration(activeItem.a)}
                          </span>
                          <span>
                            <i class="cr-legend-dot secondary"></i>
                            ${seriesBLabel}: ${formatDuration(activeItem.b)}
                          </span>
                        </div>
                      </div>
                    `
                  : nothing}

                <div class="cr-chart-plot">
                  <div class="cr-chart-grid" aria-hidden="true">
                    <div class="cr-chart-gridline"></div>
                    <div class="cr-chart-gridline"></div>
                    <div class="cr-chart-gridline baseline"></div>
                  </div>

                  <div
                    class="cr-chart-bars"
                    style=${`grid-template-columns:repeat(${items.length},minmax(0,1fr))`}
                  >
                    ${items.map((item, idx) => {
                      const heightPct =
                        item.total > 0
                          ? Math.max(3, Math.min(100, (item.total / yMax) * 100))
                          : 0;
                      const sum = Math.max(1, item.a + item.b);
                      const aPct = (item.a / sum) * 100;
                      const bPct = (item.b / sum) * 100;
                      const isActive = activeIndex === idx;
                      const aria = `${item.fullLabel}: ${formatDuration(item.total)}, ${seriesALabel} ${formatDuration(item.a)}, ${seriesBLabel} ${formatDuration(item.b)}`;
                      return html`
                        <button
                          type="button"
                          class="cr-chart-bar-hit ${isActive ? 'is-active' : ''}"
                          aria-label=${aria}
                          @pointerenter=${(e: PointerEvent) => {
                            if (e.pointerType === 'mouse') {
                              store.setHoveredChartBar(chartId, idx);
                            }
                          }}
                          @focus=${() => store.setHoveredChartBar(chartId, idx)}
                          @blur=${() => {
                            if (activeIndex === idx) {
                              store.setHoveredChartBar(chartId, null);
                            }
                          }}
                          @click=${() =>
                            store.setHoveredChartBar(
                              chartId,
                              isActive ? null : idx,
                            )}
                        >
                          <span
                            class="cr-chart-bar-stack"
                            style=${`height:${heightPct.toFixed(2)}%`}
                          >
                            ${item.a > 0
                              ? html`<span
                                  class="cr-chart-seg primary"
                                  style=${`height:${aPct.toFixed(2)}%`}
                                ></span>`
                              : nothing}
                            ${item.b > 0
                              ? html`<span
                                  class="cr-chart-seg secondary"
                                  style=${`height:${bPct.toFixed(2)}%`}
                                ></span>`
                              : nothing}
                          </span>
                        </button>
                      `;
                    })}
                  </div>
                </div>

                <div class="cr-chart-xaxis" aria-hidden="true">
                  ${tickIndices.map((idx, pos) => {
                    const isFirst = pos === 0 && items.length > 1;
                    const isLast =
                      pos === tickIndices.length - 1 && items.length > 1;
                    const pct =
                      items.length <= 1
                        ? 50
                        : isFirst
                          ? 0
                          : isLast
                            ? 100
                            : ((idx + 0.5) / items.length) * 100;
                    const edgeClass = isFirst
                      ? 'is-first'
                      : isLast
                        ? 'is-last'
                        : '';
                    return html`
                      <span
                        class="cr-chart-xtick ${edgeClass}"
                        style=${`left:${pct.toFixed(2)}%`}
                      >
                        ${items[idx]?.shortLabel ?? ''}
                      </span>
                    `;
                  })}
                </div>
              </div>
            </div>
          `}
    </div>
  `;
}

export function renderActivityDashboard(
  store: StoreController,
  options?: {readonly showEmail?: boolean},
): TemplateResult {
  const cloud = store.cloudStatus;
  const data = store.activityOverview;
  const query = store.activityFilter.trim().toLowerCase();
  const filteredTargets = (data?.targets ?? []).filter((row) =>
    query
      ? `${row.label} ${row.target} ${row.path ?? ''} ${row.platform} ${row.kind}`
          .toLowerCase()
          .includes(query)
      : true,
  );

  const dailyItems = data
    ? buildDailySeries(data.daily, store.activityDays)
    : [];
  const hourlyItems = data ? buildHourlySeries(data.hourly) : [];

  return html`
    <div
      style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:14px"
    >
      <select
        class="cr-perm-select"
        aria-label="Time range"
        .value=${String(store.activityDays)}
        @change=${(e: Event) => {
          store.activityDays = Number((e.target as HTMLSelectElement).value);
          void store.loadActivityOverview();
        }}
      >
        <option value="1" ?selected=${store.activityDays === 1}>Last 24 hours</option>
        <option value="7" ?selected=${store.activityDays === 7}>Last 7 days</option>
        <option value="30" ?selected=${store.activityDays === 30}>Last 30 days</option>
        <option value="90" ?selected=${store.activityDays === 90}>Last 90 days</option>
      </select>
      <select
        class="cr-perm-select"
        aria-label="Platform"
        .value=${store.activityPlatform}
        @change=${(e: Event) => {
          store.activityPlatform = (e.target as HTMLSelectElement).value as
            | 'all'
            | 'linux'
            | 'android';
          void store.loadActivityOverview();
        }}
      >
        <option value="all" ?selected=${store.activityPlatform === 'all'}>All devices</option>
        <option value="linux" ?selected=${store.activityPlatform === 'linux'}>PC</option>
        <option value="android" ?selected=${store.activityPlatform === 'android'}>Android</option>
      </select>
      <select
        class="cr-perm-select"
        aria-label="Activity state"
        .value=${store.activityState}
        @change=${(e: Event) => {
          store.activityState = (e.target as HTMLSelectElement).value as
            | 'active'
            | 'all';
          void store.loadActivityOverview();
        }}
      >
        <option value="active" ?selected=${store.activityState === 'active'}>Active focus</option>
        <option value="all" ?selected=${store.activityState === 'all'}>Active + open</option>
      </select>
      ${options?.showEmail && cloud?.email
        ? html`<span style="margin-left:auto;font-size:12px;color:var(--cr-on-surface-variant)">
            ${cloud.email}
          </span>`
        : nothing}
    </div>

    ${store.activityError
      ? html`
          <div class="cr-card" style="margin-bottom:14px">
            <div class="cr-row">
              <div class="cr-row-subtitle" style="color:var(--cr-danger)">
                ${store.activityError}
              </div>
            </div>
          </div>
        `
      : nothing}

    <div
      style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin-bottom:14px"
    >
      <div class="cr-card" style="padding:14px 16px">
        <div class="cr-row-subtitle">Total active time</div>
        <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
          ${data ? formatDuration(data.totals.totalSec) : '-'}
        </div>
        <div class="cr-row-subtitle" style="margin-top:2px">
          ${data ? `${data.totals.segmentCount} segments` : ''}
        </div>
      </div>
      <div class="cr-card" style="padding:14px 16px">
        <div class="cr-row-subtitle">PC</div>
        <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
          ${data ? formatDuration(data.totals.linuxSec) : '-'}
        </div>
        <div class="cr-row-subtitle" style="margin-top:2px">
          ${data ? formatPct(data.totals.linuxSec, data.totals.totalSec) : ''}
        </div>
      </div>
      <div class="cr-card" style="padding:14px 16px">
        <div class="cr-row-subtitle">Android</div>
        <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
          ${data ? formatDuration(data.totals.androidSec) : '-'}
        </div>
        <div class="cr-row-subtitle" style="margin-top:2px">
          ${data ? formatPct(data.totals.androidSec, data.totals.totalSec) : ''}
        </div>
      </div>
      <div class="cr-card" style="padding:14px 16px">
        <div class="cr-row-subtitle">Web / Apps</div>
        <div style="font-size:20px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
          ${data
            ? `${formatDuration(data.totals.webSec)} / ${formatDuration(data.totals.appSec)}`
            : '-'}
        </div>
        <div class="cr-row-subtitle" style="margin-top:2px">
          Websites vs native apps
        </div>
      </div>
    </div>

    ${data && data.devices.length > 0
      ? html`
          <div
            style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;align-items:center"
          >
            <span class="cr-row-subtitle">Devices:</span>
            ${data.devices.map(
              (d) => html`
                <span class="cr-pending-chip">
                  ${d.name} · ${d.platform === 'linux' ? 'PC' : 'Android'}
                </span>
              `,
            )}
          </div>
        `
      : nothing}

    <div
      style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));gap:12px;margin-bottom:16px"
    >
      ${renderInteractiveBarChart({
        chartId: 'daily',
        title: 'Daily screen time',
        seriesALabel: 'PC',
        seriesBLabel: 'Android',
        items: dailyItems,
        activeIndex: store.hoveredDailyIndex,
        maxTicks: 4,
        store,
      })}
      ${renderInteractiveBarChart({
        chartId: 'hourly',
        title: 'By hour of day',
        seriesALabel: 'Web',
        seriesBLabel: 'Apps',
        items: hourlyItems,
        activeIndex: store.hoveredHourlyIndex,
        maxTicks: 7,
        store,
      })}
    </div>

    <div class="cr-card">
      <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div class="cr-row-title">
          Top apps &amp; websites
          ${filteredTargets.length > 0
            ? html`<span
                class="cr-row-subtitle"
                style="display:inline;margin-left:6px;font-weight:400"
              >
                (${filteredTargets.length})
              </span>`
            : nothing}
        </div>
        <input
          type="search"
          class="cr-input"
          style="max-width:260px"
          placeholder="Filter app, domain or path…"
          .value=${store.activityFilter}
          @input=${(e: Event) => {
            store.setActivityPage(1);
            store.setActivityFilter((e.target as HTMLInputElement).value);
          }}
        />
      </div>
      ${(() => {
        if (filteredTargets.length === 0) {
          return html`
            <div class="cr-row">
              <div class="cr-row-subtitle">
                ${store.activityLoading
                  ? 'Loading activity…'
                  : 'No activity recorded yet. Your usage syncs automatically.'}
              </div>
            </div>
          `;
        }
        const pageSize = 10;
        const totalPages = Math.max(
          1,
          Math.ceil(filteredTargets.length / pageSize),
        );
        const currentPage = Math.min(Math.max(1, store.activityPage), totalPages);
        const startIdx = (currentPage - 1) * pageSize;
        const pageRows = filteredTargets.slice(startIdx, startIdx + pageSize);

        return html`
          ${pageRows.map(
            (row) => html`
              <div class="cr-row" style="justify-content:space-between;gap:12px">
                <div class="cr-row-body" style="min-width:0">
                  <div class="cr-row-title">${row.label || row.target}</div>
                  <div class="cr-row-subtitle">
                    ${row.path ? `${row.target}${row.path}` : row.target}
                    · ${row.kind} · ${row.platform === 'linux' ? 'PC' : row.platform}
                  </div>
                </div>
                <span style="font-weight:600;font-variant-numeric:tabular-nums;flex-shrink:0">
                  ${formatDuration(row.totalSec)}
                </span>
              </div>
            `,
          )}
          ${totalPages > 1
            ? html`
                <div
                  class="cr-row"
                  style="justify-content:space-between;align-items:center;gap:12px"
                >
                  <span class="cr-row-subtitle" style="font-variant-numeric:tabular-nums">
                    ${startIdx + 1}–${Math.min(startIdx + pageSize, filteredTargets.length)} of
                    ${filteredTargets.length}
                  </span>
                  <div style="display:flex;align-items:center;gap:8px">
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      ?disabled=${currentPage <= 1}
                      @click=${() => store.setActivityPage(currentPage - 1)}
                    >
                      Previous
                    </button>
                    <span class="cr-row-subtitle" style="font-variant-numeric:tabular-nums">
                      ${currentPage} / ${totalPages}
                    </span>
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      ?disabled=${currentPage >= totalPages}
                      @click=${() => store.setActivityPage(currentPage + 1)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              `
            : nothing}
        `;
      })()}
    </div>
  `;
}

export function renderActivityPage(store: StoreController): TemplateResult {
  const cloud = store.cloudStatus;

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
          <h1 class="cr-page-title" style="text-wrap:balance">Activity</h1>
          ${store.activityLoading
            ? html`<span
                style="margin-left:auto;font-size:12.5px;color:var(--cr-on-surface-variant)"
              >
                Updating…
              </span>`
            : nothing}
        </div>
      </header>

      <main class="cr-page-content" style="max-width:960px">
        ${!cloud?.signedIn
          ? html`
              <div class="cr-card">
                <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
                  <div class="cr-row-body">
                    <div class="cr-row-title">Sign in with Google to view your activity</div>
                    <div class="cr-row-subtitle" style="white-space:normal">
                      Connect once in Settings to sync PC and Android screen time directly into BigQuery.
                    </div>
                  </div>
                  <div style="display:flex;gap:8px;flex-shrink:0">
                    <button
                      type="button"
                      class="cr-btn cr-btn-primary"
                      ?disabled=${store.cloudBusy}
                      @click=${async () => {
                        await store.cloudSignInWithGoogle();
                        if (store.cloudStatus?.signedIn) {
                          await store.loadActivityOverview({flush: true});
                        }
                      }}
                    >
                      ${store.cloudBusy ? 'Signing in…' : 'Continue with Google'}
                    </button>
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      @click=${() => store.openInternalPage(SETTINGS_URL)}
                    >
                      Settings
                    </button>
                  </div>
                </div>
                ${store.cloudError
                  ? html`<div class="cr-row">
                      <div class="cr-row-subtitle" style="color:var(--cr-danger)">
                        ${store.cloudError}
                      </div>
                    </div>`
                  : nothing}
              </div>
            `
          : renderActivityDashboard(store, {showEmail: true})}
      </main>
    </div>
  `;
}
