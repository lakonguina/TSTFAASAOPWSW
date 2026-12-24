/**
 * @fileoverview Entry point for the unified Chrome Material 3 WebUI (`@dorabora/ui`).
 */

import * as Sentry from '@sentry/browser';

const sentryDsn = (
  (import.meta as unknown as {readonly env?: Record<string, string | undefined>})
    .env?.VITE_SENTRY_DSN ?? ''
).trim();
if (sentryDsn) {
  const isDevUi =
    (import.meta as unknown as {readonly env?: Record<string, unknown>}).env
      ?.DEV === true;
  Sentry.init({
    dsn: sentryDsn,
    environment: isDevUi ? 'dev' : 'production',
    tracesSampleRate: isDevUi ? 1.0 : 0.1,
  });
}

import './theme/chrome.css';
import './components/dorabora-app.ts';
