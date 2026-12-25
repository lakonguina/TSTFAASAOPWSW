/**
 * @fileoverview Material 3 modal dialogs for Systematic Lock Confirmation,
 * Allowed Hours & Daily Limit, Unlock Wait Time, Lists, and Blocklist Import.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  formatCountdown,
  formatDelay,
  hhMmToMinutes,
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

  if (dialog.kind === 'confirm-lock') {
    const waitLabel = formatDelay(dialog.delayMinutes, store.isDevSandbox);
    const hasDelay = dialog.delayMinutes > 0;

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <div
          class="cr-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="cr-confirm-lock-title"
        >
          <h1 id="cr-confirm-lock-title" class="cr-dialog-title">
            ${dialog.title}
          </h1>
          <div class="cr-row-subtitle" style="font-size:13px">
            ${dialog.detail}
          </div>

          <div
            class="cr-confirm-banner ${hasDelay ? 'is-delayed' : 'is-instant'}"
          >
            ${CHROME_ICONS.lock}
            <div>
              ${hasDelay
                ? html`<strong>Wait time: ${waitLabel}.</strong> Once locked,
                    you will have to wait <strong>${waitLabel}</strong> before
                    unlocking it.`
                : html`<strong>No wait time active.</strong> You can unlock this
                    anytime.`}
            </div>
          </div>

          ${dialog.isSystemTool
            ? html`
                <div class="cr-confirm-banner is-danger">
                  ${CHROME_ICONS.warning}
                  <div>
                    <strong>System utility warning:</strong> Blocking this tool
                    may prevent changing network or device settings while
                    locked.
                  </div>
                </div>
              `
            : nothing}

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              autofocus
              @click=${() => store.closeDialog()}
            >
              Cancel
            </button>
            <button
              type="button"
              class="cr-btn ${dialog.isSystemTool
                ? 'cr-btn-danger'
                : 'cr-btn-primary'}"
              @click=${() => void store.executeConfirmedLock(dialog.action)}
            >
              ${dialog.confirmLabel}
            </button>
          </div>
        </div>
      </div>
    `;
  }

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
                Changes apply in ${formatCountdown(pendingAt, store.nowMs)}
              </div>`
            : nothing}

          <label
            style="display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer"
          >
            <span style="font-weight:500">Only allow during set hours</span>
            <input
              type="checkbox"
              name="hoursEnabled"
              .checked=${store.dialogScheduleHoursEnabled}
              @change=${(e: Event) => {
                store.setDialogScheduleHoursEnabled(
                  (e.target as HTMLInputElement).checked,
                );
              }}
            />
          </label>

          <div
            data-hours-fields
            style=${`display:${store.dialogScheduleHoursEnabled ? 'flex' : 'none'};gap:10px;align-items:center`}
          >
            <div style="flex:1">
              <div class="cr-row-subtitle" style="margin-bottom:4px">From</div>
              <input
                type="time"
                name="startTime"
                class="cr-input"
                value=${minutesToHhMm(existingWin?.start_min ?? 540)}
              />
            </div>
            <div style="flex:1">
              <div class="cr-row-subtitle" style="margin-bottom:4px">Until</div>
              <input
                type="time"
                name="endTime"
                class="cr-input"
                value=${minutesToHhMm(existingWin?.end_min ?? 1260)}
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
              Daily time limit (minutes per day, leave blank for no limit)
            </div>
            <input
              type="number"
              min="1"
              max="1440"
              name="quotaMin"
              class="cr-input"
              placeholder="No daily limit"
              value=${existingQuota !== undefined ? String(existingQuota) : ''}
            />
          </div>

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              autofocus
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
    const draftMin = store.dialogDelayDraft;
    const targetEffectiveMin = draftMin ?? snap.delay_minutes;
    const targetLabel =
      draftMin === null
        ? `Same as default (${formatDelay(snap.delay_minutes, store.isDevSandbox)})`
        : formatDelay(draftMin, store.isDevSandbox);
    const effectiveWaitLabel = formatDelay(
      targetEffectiveMin,
      store.isDevSandbox,
    );
    const isUnchanged = draftMin === currentMin;

    if (store.dialogDelayConfirming) {
      return html`
        <div class="cr-dialog-scrim" @click=${onBackdropClick}>
          <div
            class="cr-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="cr-confirm-delay-title"
          >
            <h1 id="cr-confirm-delay-title" class="cr-dialog-title">
              Confirm ${effectiveWaitLabel} unlock wait time?
            </h1>
            <div class="cr-row-subtitle" style="font-size:13px">
              ${dialog.title}
            </div>

            <div class="cr-confirm-banner is-delayed">
              ${CHROME_ICONS.lock}
              <div>
                <strong>Applies immediately.</strong> Once set, you will have to
                wait <strong>${effectiveWaitLabel}</strong> before unlocking
                rules, lowering this timer, or uninstalling Dorabora.
              </div>
            </div>

            <div class="cr-dialog-actions">
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                autofocus
                @click=${() => store.cancelDialogDelayConfirm()}
              >
                Back
              </button>
              <button
                type="button"
                class="cr-btn cr-btn-primary"
                @click=${() => void store.confirmDialogDelay()}
              >
                Confirm ${effectiveWaitLabel}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <form
          class="cr-dialog"
          aria-labelledby="cr-delay-dialog-title"
          @submit=${(e: Event) => {
            e.preventDefault();
            void store.stageOrApplyDialogDelay();
          }}
        >
          <h1 id="cr-delay-dialog-title" class="cr-dialog-title">
            ${dialog.title}
          </h1>
          <div class="cr-row-subtitle">
            Choose a wait time, then click Apply to confirm. Increasing wait
            time applies right away; lowering it waits out your current timer.
          </div>

          <div class="cr-chip-grid">
            ${isList
              ? html`
                  <button
                    type="button"
                    class="cr-choice-chip ${draftMin === null &&
                    store.dialogDelayCustomText === ''
                      ? 'selected'
                      : ''}"
                    @click=${() => store.selectDialogDelayDraft(null)}
                  >
                    Same as default (${formatDelay(
                      snap.delay_minutes,
                      store.isDevSandbox,
                    )})
                  </button>
                `
              : nothing}
            ${store.meta.delay_choices.map(
              (m) => html`
                <button
                  type="button"
                  class="cr-choice-chip ${draftMin === m &&
                  store.dialogDelayCustomText === ''
                    ? 'selected'
                    : ''}"
                  @click=${() => store.selectDialogDelayDraft(m)}
                >
                  ${formatDelay(m, store.isDevSandbox)}
                </button>
              `,
            )}
          </div>

          <div style="display:flex;gap:8px;align-items:center">
            <input
              type="number"
              min="0"
              name="customMin"
              class="cr-input"
              placeholder="Custom minutes…"
              .value=${store.dialogDelayCustomText}
              @input=${(e: Event) =>
                store.setDialogDelayCustomText(
                  (e.target as HTMLInputElement).value,
                )}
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
            <button
              type="submit"
              class="cr-btn cr-btn-primary"
              ?disabled=${isUnchanged}
            >
              ${targetEffectiveMin > 0 ? `Apply (${targetLabel})` : 'Apply'}
            </button>
          </div>
        </form>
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
            ${isRename ? 'Rename list' : 'New list'}
          </h2>
          <input
            type="text"
            name="listName"
            class="cr-input"
            placeholder="e.g. Work hours, Evenings…"
            value=${isRename ? dialog.currentName : ''}
            autofocus
          />
          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              autofocus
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
    const targetListId = dialog.listId;
    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <div class="cr-dialog">
          <h2 class="cr-dialog-title">Import website blocklist</h2>
          <div class="cr-row-subtitle">
            Pick a ready-made list or paste a public blocklist link (hosts,
            AdGuard, or domain list):
          </div>

          <div class="cr-chip-grid">
            ${store.meta.blocklist_presets.map(
              (preset) => html`
                <button
                  type="button"
                  class="cr-choice-chip"
                  @click=${() =>
                    void store.importBlocklist(
                      preset.label,
                      preset.url,
                      targetListId,
                    )}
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
                void store.importBlocklist(
                  name || 'Imported list',
                  url.trim(),
                  targetListId,
                );
              }
            }}
          >
            <input
              type="text"
              name="blName"
              class="cr-input"
              placeholder="List name (e.g. Adult sites)"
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
              store.requestLockPathRule(input.value, dialog.listId);
            }
          }}
        >
          <h2 class="cr-dialog-title">Block a website or page</h2>
          <div class="cr-row-subtitle">
            Type a full site (<code>news.ycombinator.com</code>) or a single
            section (<code>x.com/explore</code>, <code>reddit.com/r/popular</code>).
          </div>
          <input
            type="text"
            name="pattern"
            class="cr-input"
            placeholder="example.com/explore"
            value=${dialog.initialDomain ? `${dialog.initialDomain}/` : ''}
            autofocus
          />
          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              autofocus
              @click=${() => store.closeDialog()}
            >
              Cancel
            </button>
            <button type="submit" class="cr-btn cr-btn-primary">
              Continue
            </button>
          </div>
        </form>
      </div>
    `;
  }

  if (dialog.kind === 'edit-bookmark') {
    const existingFolders = Array.from(
      new Set(
        snap.bookmarks
          .map((b) => (b.folder ?? '').trim())
          .filter((f) => f.length > 0),
      ),
    ).sort((a, b) => a.localeCompare(b));

    return html`
      <div class="cr-dialog-scrim" @click=${onBackdropClick}>
        <form
          class="cr-dialog"
          @submit=${(e: Event) => {
            e.preventDefault();
            const form = e.currentTarget as HTMLFormElement;
            const titleVal = (
              form.elements.namedItem('bmTitle') as HTMLInputElement
            ).value;
            const folderVal = (
              form.elements.namedItem('bmFolder') as HTMLInputElement
            ).value;
            void store.saveBookmarkDetails(dialog.url, titleVal, folderVal);
          }}
        >
          <h2 class="cr-dialog-title">
            ${dialog.isNew ? 'Bookmark added' : 'Edit bookmark'}
          </h2>

          <div>
            <div class="cr-row-subtitle" style="margin-bottom:4px">Name</div>
            <input
              type="text"
              name="bmTitle"
              class="cr-input"
              value=${dialog.title}
              autofocus
            />
          </div>

          <div>
            <div class="cr-row-subtitle" style="margin-bottom:4px">
              Folder (leave blank for Bookmarks bar)
            </div>
            <input
              type="text"
              name="bmFolder"
              list="cr-bm-folder-options"
              class="cr-input"
              placeholder="Bookmarks bar"
              value=${dialog.folder}
            />
            <datalist id="cr-bm-folder-options">
              ${existingFolders.map((f) => html`<option value=${f}></option>`)}
            </datalist>
            ${existingFolders.length > 0
              ? html`
                  <div class="cr-chip-grid" style="margin-top:8px">
                    <button
                      type="button"
                      class="cr-choice-chip"
                      @click=${(e: Event) => {
                        const input = (e.currentTarget as HTMLElement)
                          .closest('form')
                          ?.querySelector<HTMLInputElement>(
                            'input[name="bmFolder"]',
                          );
                        if (input) input.value = '';
                      }}
                    >
                      Bookmarks bar
                    </button>
                    ${existingFolders.map(
                      (f) => html`
                        <button
                          type="button"
                          class="cr-choice-chip"
                          @click=${(e: Event) => {
                            const input = (e.currentTarget as HTMLElement)
                              .closest('form')
                              ?.querySelector<HTMLInputElement>(
                                'input[name="bmFolder"]',
                              );
                            if (input) input.value = f;
                          }}
                        >
                          ${f}
                        </button>
                      `,
                    )}
                  </div>
                `
              : nothing}
          </div>

          <div
            class="cr-dialog-actions"
            style="justify-content:space-between;align-items:center"
          >
            <button
              type="button"
              class="cr-btn cr-btn-danger"
              @click=${() => void store.removeBookmark(dialog.url)}
            >
              Remove
            </button>
            <div style="display:flex;gap:8px">
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                @click=${() => store.closeDialog()}
              >
                Cancel
              </button>
              <button type="submit" class="cr-btn cr-btn-primary">Done</button>
            </div>
          </div>
        </form>
      </div>
    `;
  }

  return html`${nothing}`;
}
