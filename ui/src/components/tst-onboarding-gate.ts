/**
 * @fileoverview Mandatory post-sign-in onboarding gate for Terms of Service,
 * Activity Data Policy consent, and required OS app-tracking permissions
 * (Android Usage Access, optional context sensors, and GNOME Wayland Focus Bridge).
 *
 * Follows Modern Web Guidance (`form-factor-adaptation`, `card`): accessible
 * native controls >= 44px, balanced headings, native `<details>` disclosure,
 * and strict non-dismissible backdrop while signed in without required consent.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';

export function renderOnboardingGate(store: StoreController): TemplateResult {
  const step = store.onboardingGateStep;
  if (!step) {
    return html`${nothing}`;
  }

  if (step === 'terms') {
    return html`
      <div class="cr-dialog-scrim" style="z-index:1200">
        <div
          class="cr-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tst-terms-title"
          style="max-width:520px;max-height:90dvh;overflow:auto"
        >
          <div style="display:flex;align-items:center;gap:12px">
            <span class="cr-icon-tile blue" aria-hidden="true">
              ${CHROME_ICONS.shieldCheck}
            </span>
            <h1
              id="tst-terms-title"
              class="cr-dialog-title"
              style="margin:0;text-wrap:balance"
            >
              Terms of Service &amp; Activity Policy
            </h1>
          </div>

          <p
            class="cr-row-subtitle"
            style="white-space:normal;text-wrap:pretty;font-size:13.5px;margin:4px 0 0"
          >
            Review and accept before syncing your account across devices.
          </p>

          <div
            class="cr-card"
            style="padding:14px 16px;display:grid;gap:8px;font-size:13px"
          >
            <div>
              <strong>What is collected</strong>
              <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                Screen time per application and website, domain, cleaned URL path, referrer domain, page title, rule &amp; block events, device context (network, battery, Bluetooth audio names, passive coarse location, notification app &amp; timestamp), and crash diagnostics.
              </div>
            </div>
            <div>
              <strong>What is never collected</strong>
              <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                Incognito tabs, notification message text, form inputs, passwords, page contents, cookies, and URL query parameters or access tokens.
              </div>
            </div>
            <div>
              <strong>Your control</strong>
              <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                You can stop data collection at any time by signing out in Settings.
              </div>
            </div>
          </div>

          <details
            style="font-size:12.5px;color:var(--cr-on-surface-variant);border:1px solid var(--cr-divider);border-radius:12px;padding:10px 14px"
          >
            <summary
              style="cursor:pointer;font-weight:500;color:var(--cr-on-surface);min-block-size:32px;display:flex;align-items:center"
            >
              Read full Terms of Service &amp; Privacy Notice
            </summary>
            <div
              style="margin-top:8px;display:grid;gap:8px;line-height:1.5;text-wrap:pretty"
            >
              <p style="margin:0">
                <strong>1. Service scope.</strong> TSTFAASAOPWSW provides self-commitment blocking and cross-device screen-time analytics linked to your Google account. The service is provided as-is without warranty of uninterrupted availability.
              </p>
              <p style="margin:0">
                <strong>2. Activity &amp; diagnostic data.</strong> When signed in, TSTFAASAOPWSW records foreground and open application durations on your linked PC and Android devices, visited website domains, query-stripped URL paths, referrer domains, truncated page titles, rule changes, block hits, and coarse device context signals. Technical crash reports and performance traces are processed via Sentry EU to improve stability.
              </p>
              <p style="margin:0">
                <strong>3. Storage &amp; security.</strong> Account metadata is stored in Google Cloud Firestore and activity records in Google Cloud BigQuery in region europe-west1, isolated strictly by your user identifier. Your data is never sold or shared with third-party advertisers.
              </p>
              <p style="margin:0">
                <strong>4. Termination &amp; deletion.</strong> Signing out stops all telemetry immediately. You may request export or permanent deletion of all stored account data at any time.
              </p>
            </div>
          </details>

          <label
            style="display:flex;align-items:center;gap:12px;min-block-size:44px;cursor:pointer;font-size:13.5px"
          >
            <input
              type="checkbox"
              style="width:20px;height:20px;flex:none;accent-color:var(--cr-primary)"
              .checked=${store.termsCheckboxChecked}
              @change=${(e: Event) =>
                store.setTermsCheckboxChecked(
                  (e.target as HTMLInputElement).checked,
                )}
            />
            <span style="text-wrap:pretty">
              I agree to the Terms of Service and Activity Data Policy
            </span>
          </label>

          ${store.cloudError
            ? html`<div class="cr-row-subtitle" style="color:var(--cr-danger)">
                ${store.cloudError}
              </div>`
            : nothing}

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              ?disabled=${store.cloudBusy}
              @click=${() => void store.cloudSignOut()}
            >
              Sign out
            </button>
            <button
              type="button"
              class="cr-btn cr-btn-primary"
              ?disabled=${store.cloudBusy || !store.termsCheckboxChecked}
              @click=${() => void store.cloudAcceptTerms()}
            >
              ${store.cloudBusy ? 'Saving…' : 'Accept & continue'}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  if (step === 'android-usage') {
    return html`
      <div class="cr-dialog-scrim" style="z-index:1200">
        <div
          class="cr-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tst-usage-perm-title"
          style="max-width:460px"
        >
          <div style="display:flex;align-items:center;gap:12px">
            <span class="cr-icon-tile blue" aria-hidden="true">
              ${CHROME_ICONS.devices}
            </span>
            <h1
              id="tst-usage-perm-title"
              class="cr-dialog-title"
              style="margin:0;text-wrap:balance"
            >
              Enable app usage access
            </h1>
          </div>

          <p
            class="cr-row-subtitle"
            style="white-space:normal;text-wrap:pretty;font-size:13.5px;margin:0"
          >
            Android requires Usage Access so TSTFAASAOPWSW can measure screen time across all apps outside this browser. Enable it in the next screen and return here.
          </p>

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-outline"
              ?disabled=${store.cloudBusy}
              @click=${() => void store.cloudSignOut()}
            >
              Sign out
            </button>
            <button
              type="button"
              class="cr-btn cr-btn-primary"
              @click=${() => void store.openUsageAccessSettings()}
            >
              Grant Usage access
            </button>
          </div>
        </div>
      </div>
    `;
  }

  if (step === 'android-context') {
    const cloud = store.cloudStatus;
    return html`
      <div class="cr-dialog-scrim" style="z-index:1200">
        <div
          class="cr-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tst-context-perm-title"
          style="max-width:460px"
        >
          <div style="display:flex;align-items:center;gap:12px">
            <span class="cr-icon-tile blue" aria-hidden="true">
              ${CHROME_ICONS.shieldCheck}
            </span>
            <h1
              id="tst-context-perm-title"
              class="cr-dialog-title"
              style="margin:0;text-wrap:balance"
            >
              Enable context signals
            </h1>
          </div>

          <p
            class="cr-row-subtitle"
            style="white-space:normal;text-wrap:pretty;font-size:13.5px;margin:0"
          >
            Help TSTFAASAOPWSW understand distraction triggers and legitimate contexts (home, commute, notifications).
          </p>

          <div class="cr-card" style="padding:12px 14px;display:grid;gap:10px">
            ${cloud?.notificationAccessGranted === false
              ? html`
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
                    <div>
                      <div style="font-size:13.5px;font-weight:500">Notification triggers</div>
                      <div class="cr-row-subtitle" style="white-space:normal">
                        App name &amp; time only — never message contents.
                      </div>
                    </div>
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      @click=${() => void store.openNotificationAccessSettings()}
                    >
                      Enable
                    </button>
                  </div>
                `
              : nothing}
            ${cloud?.locationGranted === false
              ? html`
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
                    <div>
                      <div style="font-size:13.5px;font-weight:500">Coarse location (~110 m)</div>
                      <div class="cr-row-subtitle" style="white-space:normal">
                        Passive zero-battery zone only.
                      </div>
                    </div>
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      @click=${() => void store.requestLocationPermission()}
                    >
                      Allow
                    </button>
                  </div>
                `
              : nothing}
          </div>

          <div class="cr-dialog-actions">
            <button
              type="button"
              class="cr-btn cr-btn-primary"
              @click=${() => store.dismissContextOnboarding()}
            >
              Continue
            </button>
          </div>
        </div>
      </div>
    `;
  }

  return html`
    <div class="cr-dialog-scrim" style="z-index:1200">
      <div
        class="cr-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tst-desktop-focus-title"
        style="max-width:460px"
      >
        <div style="display:flex;align-items:center;gap:12px">
          <span class="cr-icon-tile blue" aria-hidden="true">
            ${CHROME_ICONS.devices}
          </span>
          <h1
            id="tst-desktop-focus-title"
            class="cr-dialog-title"
            style="margin:0;text-wrap:balance"
          >
            Enable desktop app tracking
          </h1>
        </div>

        <p
          class="cr-row-subtitle"
          style="white-space:normal;text-wrap:pretty;font-size:13.5px;margin:0"
        >
          GNOME Wayland requires the lightweight TSTFAASAOPWSW Focus Bridge extension to detect which external app is active on your computer.
        </p>

        ${store.cloudError
          ? html`<div class="cr-row-subtitle" style="color:var(--cr-danger)">
              ${store.cloudError}
            </div>`
          : nothing}

        <div class="cr-dialog-actions">
          <button
            type="button"
            class="cr-btn cr-btn-outline"
            ?disabled=${store.cloudBusy}
            @click=${() => void store.cloudSignOut()}
          >
            Sign out
          </button>
          <button
            type="button"
            class="cr-btn cr-btn-primary"
            ?disabled=${store.cloudBusy}
            @click=${() => void store.cloudEnableDesktopFocus()}
          >
            ${store.cloudBusy ? 'Enabling…' : 'Enable app tracking'}
          </button>
        </div>
      </div>
    </div>
  `;
}
