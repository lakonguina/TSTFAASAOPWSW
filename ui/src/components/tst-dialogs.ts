/**
 * @fileoverview Material 3 modal dialogs for Allowed Hours (including Remove
 * Allowed Hours), Daily Quota, Reflection Delay (presets + Custom minutes),
 * List creation/renaming, Hosts Blocklist import, and Custom Path Rules.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  buildUnifiedServices,
  formatCountdown,
  formatDelay,
  hhMmToMinutes,
  isFacetActive,
  minutesToHhMm,
} from '../utils/format.ts';

export function renderModalDialog(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  const dialog = store.dialog;
  if (!snap || dialog.kind === 'none') {
    return html`${nothing}`;
  }

  const onBackdropClick = (e: MouseEvent): void => {
    if (e.target === e.currentTarget) {
      store.closeDialog();
    }
  };

  if (dialog.kind === 'schedule') {
    const existingWin = snap.windows[dialog.key];
    const existingQuota = snap.quotas[dialog.key];
    const pendingAt = snap.pending_schedules[dialog.key];

    const submitSchedule = (form: HTMLFormElement): void => {
      const hoursToggle = form.elements.namedItem(
        'hoursEnabled',
      ) as HTMLInputElement;
      const startInput = form.elements.namedItem(
        'startTime',
      ) as HTMLInputElement;
      const endInput = form.elements.namedItem('endTime') as HTMLInputElement;
      const quotaInput = form.elements.namedItem(
        'quotaMin',
      ) as HTMLInputElement;

      let win = null;
      if (hoursToggle.checked) {
        const startMin = hhMmToMinutes(startInput.value) ?? 540;
        const endMin = hhMmToMinutes(endInput.value) ?? 1080;
        win = {start_min: startMin, end_min: endMin};
      }
      const rawQuota = quotaInput.value.trim();
      const parsedQuota = rawQuota ? Number(rawQuota) : null;
      const quota =
        parsedQuota !== null && Number.isFinite(parsedQuota) && parsedQuota > 0
          ? Math.round(parsedQuota)
          : null;
      void store.requestSchedule(dialog.key, win, quota);
    };

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <form
          class="cr-dialog"
          @submit=${(e: Event) => {
            e.preventDefault();
            submitSchedule(e.currentTarget as HTMLFormElement);
          }}
        >
          <h2 class="cr-dialog-title">${dialog.title}</h2>
          ${pendingAt !== undefined
            ? html`<div class="cr-pending-chip">
                Loosening applies in ${formatCountdown(pendingAt, store.nowMs)}
              </div>`
            : nothing}

          <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer">
            <span style="font-weight:500">Restrict allowed hours</span>
            <input
              type="checkbox"
              name="hoursEnabled"
              .checked=${existingWin !== undefined}
              @change=${(e: Event) => {
                const checked = (e.target as HTMLInputElement).checked;
                const row = (e.currentTarget as HTMLElement)
                  .closest('form')
                  ?.querySelector<HTMLElement>('[data-hours-fields]');
                if (row) {
                  row.style.display = checked ? 'flex' : 'none';
                }
              }}
            />
          </label>

          <div
            data-hours-fields
            style=${`display:${existingWin !== undefined ? 'flex' : 'none'};gap:10px;align-items:center`}
          >
            <div style="flex:1">
              <div class="cr-row-subtitle" style="margin-bottom:4px">From</div>
              <input
                type="time"
                name="startTime"
                class="cr-input"
                .value=${minutesToHhMm(existingWin?.start_min ?? 540)}
              />
            </div>
            <div style="flex:1">
              <div class="cr-row-subtitle" style="margin-bottom:4px">Until</div>
              <input
                type="time"
                name="endTime"
                class="cr-input"
                .value=${minutesToHhMm(existingWin?.end_min ?? 1260)}
              />
            </div>
          </div>

          ${existingWin !== undefined
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-danger"
                  style="align-self:flex-start"
                  @click=${() =>
                    void store.requestSchedule(
                      dialog.key,
                      null,
                      existingQuota ?? null,
                    )}
                >
                  ${CHROME_ICONS.trash}
                  <span>Remove allowed hours</span>
                </button>
              `
            : nothing}

          <div>
            <div class="cr-row-subtitle" style="margin-bottom:4px">
              Daily time quota (minutes/day — leave empty for unlimited)
            </div>
            <input
              type="number"
              min="1"
              max="1440"
              name="quotaMin"
              class="cr-input"
              placeholder="Unlimited"
              .value=${existingQuota !== undefined ? String(existingQuota) : ''}
            />
          </div>

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              @click=${() => store.closeDialog()}
            >
              Cancel
            </button>
            <button type="submit" class="cr-btn cr-btn-primary">Save</button>
          </div>
        </form>
      </div>
    `;
  }

  if (dialog.kind === 'delay') {
    const isList = dialog.listId !== null;
    const currentMin = isList
      ? (snap.list_delays[dialog.listId] ?? null)
      : snap.delay_minutes;

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <div class="cr-dialog">
          <h2 class="cr-dialog-title">${dialog.title}</h2>
          <div class="cr-row-subtitle">
            Raising the delay applies immediately. Lowering waits out the active delay.
          </div>

          <div class="cr-chip-grid">
            ${isList
              ? html`
                  <button
                    type="button"
                    class="cr-choice-chip ${currentMin === null ? 'selected' : ''}"
                    @click=${() =>
                      void store.requestListDelay(dialog.listId!, null)}
                  >
                    Inherit (${formatDelay(snap.delay_minutes, store.isDevSandbox)})
                  </button>
                `
              : nothing}
            ${store.meta.delay_choices.map(
              (m) => html`
                <button
                  type="button"
                  class="cr-choice-chip ${currentMin === m ? 'selected' : ''}"
                  @click=${() =>
                    isList
                      ? void store.requestListDelay(dialog.listId!, m)
                      : void store.requestDelay(m)}
                >
                  ${formatDelay(m, store.isDevSandbox)}
                </button>
              `,
            )}
          </div>

          <form
            style="display:flex;gap:8px;align-items:center"
            @submit=${(e: Event) => {
              e.preventDefault();
              const input = (
                e.currentTarget as HTMLFormElement
              ).elements.namedItem('customMin') as HTMLInputElement;
              const val = Number(input.value.trim());
              if (Number.isFinite(val) && val >= 0) {
                const rounded = Math.round(val);
                if (isList) {
                  void store.requestListDelay(dialog.listId!, rounded);
                } else {
                  void store.requestDelay(rounded);
                }
              }
            }}
          >
            <input
              type="number"
              min="0"
              name="customMin"
              class="cr-input"
              placeholder="Custom minutes…"
            />
            <button type="submit" class="cr-btn cr-btn-tonal">Apply</button>
          </form>

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              @click=${() => store.closeDialog()}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    `;
  }

  if (dialog.kind === 'new-list' || dialog.kind === 'rename-list') {
    const isRename = dialog.kind === 'rename-list';
    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <form
          class="cr-dialog"
          @submit=${(e: Event) => {
            e.preventDefault();
            const input = (
              e.currentTarget as HTMLFormElement
            ).elements.namedItem('listName') as HTMLInputElement;
            if (isRename) {
              void store.renameList(dialog.listId, input.value);
            } else {
              void store.createList(input.value);
            }
          }}
        >
          <h2 class="cr-dialog-title">
            ${isRename ? 'Rename list' : 'New rule list'}
          </h2>
          <input
            type="text"
            name="listName"
            class="cr-input"
            placeholder="e.g. Deep Work, Evenings…"
            .value=${isRename ? dialog.currentName : ''}
            autofocus
          />
          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              @click=${() => store.closeDialog()}
            >
              Cancel
            </button>
            <button type="submit" class="cr-btn cr-btn-primary">
              ${isRename ? 'Rename' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    `;
  }

  if (dialog.kind === 'import-blocklist') {
    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <div class="cr-dialog">
          <h2 class="cr-dialog-title">Import domain blocklist</h2>
          <div class="cr-row-subtitle">
            One-click presets or any raw hosts / domain-per-line URL:
          </div>

          <div class="cr-chip-grid">
            ${store.meta.blocklist_presets.map(
              (preset) => html`
                <button
                  type="button"
                  class="cr-choice-chip"
                  @click=${() =>
                    void store.importBlocklist(preset.label, preset.url)}
                >
                  + ${preset.label}
                </button>
              `,
            )}
          </div>

          <form
            style="display:flex;flex-direction:column;gap:10px"
            @submit=${(e: Event) => {
              e.preventDefault();
              const form = e.currentTarget as HTMLFormElement;
              const name = (
                form.elements.namedItem('blName') as HTMLInputElement
              ).value;
              const url = (form.elements.namedItem('blUrl') as HTMLInputElement)
                .value;
              if (url.trim()) {
                void store.importBlocklist(name || 'Imported list', url.trim());
              }
            }}
          >
            <input
              type="text"
              name="blName"
              class="cr-input"
              placeholder="List label (e.g. Custom blocklist)"
            />
            <input
              type="url"
              name="blUrl"
              class="cr-input"
              placeholder="https://raw.githubusercontent.com/.../hosts"
              required
            />
            <div class="cr-dialog-actions">
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                @click=${() => store.closeDialog()}
              >
                Cancel
              </button>
              <button type="submit" class="cr-btn cr-btn-primary">Import</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (dialog.kind === 'add-path-rule') {
    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <form
          class="cr-dialog"
          @submit=${(e: Event) => {
            e.preventDefault();
            const input = (
              e.currentTarget as HTMLFormElement
            ).elements.namedItem('pattern') as HTMLInputElement;
            if (input.value.trim()) {
              void store.addPathRule(input.value);
              store.closeDialog();
            }
          }}
        >
          <h2 class="cr-dialog-title">Block domain or URL path</h2>
          <div class="cr-row-subtitle">
            Enter a bare domain (<code>news.ycombinator.com</code>) or a specific path
            (<code>x.com/explore</code>, <code>reddit.com/r/popular</code>).
          </div>
          <input
            type="text"
            name="pattern"
            class="cr-input"
            placeholder="example.com/feed"
            .value=${dialog.initialDomain ? `${dialog.initialDomain}/` : ''}
            autofocus
          />
          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              @click=${() => store.closeDialog()}
            >
              Cancel
            </button>
            <button type="submit" class="cr-btn cr-btn-primary">Block</button>
          </div>
        </form>
      </div>
    `;
  }

  if (dialog.kind === 'add-list-rules') {
    const currentMembers = new Set(snap.list_members[dialog.listId] ?? []);
    const services = buildUnifiedServices(
      snap,
      store.installedApps,
      store.hostInfo.platform,
    );
    const candidates: Array<{facet: string; label: string}> = [];
    for (const svc of services) {
      if (svc.domain) {
        candidates.push({
          facet: `web:${svc.domain}`,
          label: `${svc.label} · Website (${svc.domain})`,
        });
        for (const elem of store.meta.element_catalog) {
          if (elem.site === svc.domain) {
            candidates.push({
              facet: `elem:${elem.site}|${elem.name}`,
              label: `${svc.label} · Hide ${elem.name}`,
            });
          }
        }
      }
      for (const appId of svc.appIds) {
        candidates.push({
          facet: `app:${appId}`,
          label: `${svc.label} · App`,
        });
      }
    }

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <div class="cr-dialog">
          <h2 class="cr-dialog-title">Add rules to list</h2>
          <div class="cr-card" style="max-height:320px;overflow-y:auto">
            ${candidates.map((c) => {
              const inList = currentMembers.has(c.facet);
              return html`
                <div
                  class="cr-row clickable"
                  @click=${() => {
                    if (inList) {
                      void store.assignFacetToList(c.facet, 'default');
                    } else {
                      void store.assignFacetToList(c.facet, dialog.listId);
                      if (!isFacetActive(c.facet, snap)) {
                        if (c.facet.startsWith('web:')) {
                          void store.setWebBlocked(c.facet.slice(4), true);
                        } else if (c.facet.startsWith('elem:')) {
                          void store.setElementEnabled(c.facet.slice(5), true);
                        } else if (c.facet.startsWith('app:')) {
                          void store.setAppBlocked(c.facet.slice(4), true);
                        }
                      }
                    }
                  }}
                >
                  <div class="cr-row-body">
                    <div class="cr-row-title">${c.label}</div>
                  </div>
                  ${inList ? CHROME_ICONS.check : CHROME_ICONS.add}
                </div>
              `;
            })}
          </div>
          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-primary"
              @click=${() => store.closeDialog()}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    `;
  }

  return html`${nothing}`;
}
