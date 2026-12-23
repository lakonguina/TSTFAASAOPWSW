/**
 * @fileoverview Built-in cross-device Activity Dashboard (`tst://activity`).
 *
 * Authenticates directly with the host's native Firebase token (PC or Android),
 * so users view their BigQuery screen time across devices without ever hitting
 * Google's blocked embedded-browser OAuth flow.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {SETTINGS_URL} from '../utils/url.ts';

function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function formatPct(part: number, total: number): string {
  if (!total) return '0%';
  return `${Math.round((part / total) * 100)}% of total`;
}

function renderBarChart(
  items: ReadonlyArray<{
    readonly label: string;
    readonly tooltip: string;
    readonly total: number;
    readonly a: number;
    readonly b: number;
  }>,
): TemplateResult {
  if (!items.length) {
    return html`
      <div
        style="height:140px;display:grid;place-items:center;color:var(--cr-on-surface-variant);font-size:13px;text-align:center"
      >
        No activity synced in this window yet.
      </div>
    `;
  }
  const maxVal = Math.max(1, ...items.map((i) => i.total));
  return html`
    <div
      style=${`display:grid;grid-template-columns:repeat(${items.length},minmax(0,1fr));align-items:end;gap:4px;height:150px;padding-top:8px`}
    >
      ${items.map((item) => {
        const totalPct = Math.max(
          item.total > 0 ? 4 : 0,
          (item.total / maxVal) * 100,
        );
        const sum = Math.max(1, item.a + item.b);
        const aPct = (item.a / sum) * 100;
        const bPct = (item.b / sum) * 100;
        return html`
          <div
            title=${item.tooltip}
            style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:4px;min-width:0"
          >
            <div
              style=${`width:100%;max-width:22px;height:${totalPct}%;min-height:2px;display:flex;flex-direction:column-reverse;border-radius:5px 5px 2px 2px;overflow:hidden;background:var(--cr-surface-container-high)`}
            >
              ${item.a > 0
                ? html`<div
                    style=${`height:${aPct}%;background:var(--cr-primary)`}
                  ></div>`
                : nothing}
              ${item.b > 0
                ? html`<div
                    style=${`height:${bPct}%;background:#188038`}
                  ></div>`
                : nothing}
            </div>
            <span
              style="font-size:10.5px;color:var(--cr-on-surface-variant);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%"
            >
              ${item.label}
            </span>
          </div>
        `;
      })}
    </div>
  `;
}

export function renderActivityPage(store: StoreController): TemplateResult {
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

  const hourMap = new Map((data?.hourly ?? []).map((h) => [h.hour, h]));
  const hourlyItems =
    data && data.hourly.length > 0
      ? Array.from({length: 24}, (_, h) => {
          const entry = hourMap.get(h) ?? {
            hour: h,
            webSec: 0,
            appSec: 0,
            totalSec: 0,
          };
          return {
            label: h % 3 === 0 ? `${h}h` : '',
            tooltip: `${String(h).padStart(2, '0')}:00 — ${formatSeconds(entry.totalSec)} (Web ${formatSeconds(entry.webSec)}, Apps ${formatSeconds(entry.appSec)})`,
            total: entry.totalSec,
            a: entry.webSec,
            b: entry.appSec,
          };
        })
      : [];

  const dailyItems = (data?.daily ?? []).map((d) => ({
    label: d.day.slice(5),
    tooltip: `${d.day}: ${formatSeconds(d.totalSec)} (PC ${formatSeconds(d.linuxSec)}, Android ${formatSeconds(d.androidSec)})`,
    total: d.totalSec,
    a: d.linuxSec,
    b: d.androidSec,
  }));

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
          : html`
              <div
                style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:14px"
              >
                <select
                  class="cr-perm-select"
                  aria-label="Time range"
                  .value=${String(store.activityDays)}
                  @change=${(e: Event) => {
                    store.activityDays = Number(
                      (e.target as HTMLSelectElement).value,
                    );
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
                    store.activityPlatform = (e.target as HTMLSelectElement)
                      .value as 'all' | 'linux' | 'android';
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
                    store.activityState = (e.target as HTMLSelectElement)
                      .value as 'active' | 'all';
                    void store.loadActivityOverview();
                  }}
                >
                  <option value="active" ?selected=${store.activityState === 'active'}>Active focus</option>
                  <option value="all" ?selected=${store.activityState === 'all'}>Active + open</option>
                </select>
                <span style="margin-left:auto;font-size:12px;color:var(--cr-on-surface-variant)">
                  ${cloud.email || ''}
                </span>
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
                  <div class="cr-row-subtitle">Total screen time</div>
                  <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
                    ${data ? formatSeconds(data.totals.totalSec) : '—'}
                  </div>
                  <div class="cr-row-subtitle" style="margin-top:2px">
                    ${data ? `${data.totals.segmentCount} segments` : ''}
                  </div>
                </div>
                <div class="cr-card" style="padding:14px 16px">
                  <div class="cr-row-subtitle">PC</div>
                  <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
                    ${data ? formatSeconds(data.totals.linuxSec) : '—'}
                  </div>
                  <div class="cr-row-subtitle" style="margin-top:2px">
                    ${data ? formatPct(data.totals.linuxSec, data.totals.totalSec) : ''}
                  </div>
                </div>
                <div class="cr-card" style="padding:14px 16px">
                  <div class="cr-row-subtitle">Android</div>
                  <div style="font-size:22px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
                    ${data ? formatSeconds(data.totals.androidSec) : '—'}
                  </div>
                  <div class="cr-row-subtitle" style="margin-top:2px">
                    ${data ? formatPct(data.totals.androidSec, data.totals.totalSec) : ''}
                  </div>
                </div>
                <div class="cr-card" style="padding:14px 16px">
                  <div class="cr-row-subtitle">Web / Apps</div>
                  <div style="font-size:20px;font-weight:600;margin-top:4px;font-variant-numeric:tabular-nums">
                    ${data
                      ? `${formatSeconds(data.totals.webSec)} / ${formatSeconds(data.totals.appSec)}`
                      : '—'}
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
                style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:12px;margin-bottom:16px"
              >
                <div class="cr-card" style="padding:14px 16px">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                    <div class="cr-row-title">Daily screen time</div>
                    <div class="cr-row-subtitle">PC / Android</div>
                  </div>
                  ${renderBarChart(dailyItems)}
                </div>

                <div class="cr-card" style="padding:14px 16px">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                    <div class="cr-row-title">By hour of day</div>
                    <div class="cr-row-subtitle">Web / Apps</div>
                  </div>
                  ${renderBarChart(hourlyItems)}
                </div>
              </div>

              <div class="cr-card">
                <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
                  <div class="cr-row-title">Top apps &amp; websites</div>
                  <input
                    type="search"
                    class="cr-input"
                    style="max-width:260px"
                    placeholder="Filter app, domain or path…"
                    .value=${store.activityFilter}
                    @input=${(e: Event) => {
                      store.setActivityFilter(
                        (e.target as HTMLInputElement).value,
                      );
                    }}
                  />
                </div>
                ${filteredTargets.length === 0
                  ? html`
                      <div class="cr-row">
                        <div class="cr-row-subtitle">
                          ${store.activityLoading
                            ? 'Loading activity…'
                            : 'No activity recorded yet. Your usage syncs automatically.'}
                        </div>
                      </div>
                    `
                  : filteredTargets.map(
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
                            ${formatSeconds(row.totalSec)}
                          </span>
                        </div>
                      `,
                    )}
              </div>
            `}
      </main>
    </div>
  `;
}
