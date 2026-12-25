/**
 * Chrome Native Messaging RPC transport (`dorabora_nmh` -> `dorabora_daemon`),
 * extension URL builders, and SSRF-guarded bounded HTTP text fetcher.
 */

import { isBlockedSsrfHost, MAX_FETCH_BYTES } from './net_guards.js';

export const NATIVE_HOST = 'com.dorabora.daemon';

export async function sendDaemonRpc(payload) {
  try {
    const resp = await chrome.runtime.sendNativeMessage(NATIVE_HOST, payload);
    if (!resp || typeof resp !== 'object') {
      return { status: 'error', message: 'Empty response from dorabora_daemon' };
    }
    return resp;
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function appPageUrl(hash) {
  return chrome.runtime.getURL(`ui/index.html#${hash}`);
}

export function blockedPageUrl(targetUrl) {
  return `${appPageUrl('blocked')}?url=${encodeURIComponent(targetUrl)}`;
}

export async function fetchBoundedText(rawUrl, timeoutMs = 15_000) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP(S) URLs are allowed');
  }
  if (isBlockedSsrfHost(parsed.hostname)) {
    throw new Error('Blocked private or loopback host');
  }
  const res = await fetch(parsed.toString(), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_FETCH_BYTES) {
    throw new Error('Response exceeds 15 MiB limit');
  }
  return text;
}
