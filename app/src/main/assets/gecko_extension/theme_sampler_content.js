/**
 * Samples the active web page's bottom backdrop color (`#RRGGBB`) for Android
 * edge-to-edge gesture bar tinting, and reports inner SPA scroll direction for
 * Safari-style bottom pill auto-hide.
 * Skips Google Auth pages and strictly validates outgoing messages.
 */
(() => {
  if (window.top !== window) return;

  const host = (window.location?.hostname || '').toLowerCase().replace(/\.+$/, '');
  if (
    !host ||
    host === 'accounts.google.com' ||
    host === 'accounts.youtube.com' ||
    host === 'myaccount.google.com'
  ) {
    return;
  }

  const NATIVE_APP = 'dorabora_android_tab';
  let lastHex = '';
  let lastSampleAt = 0;

  function parseCssColor(s) {
    if (!s) return null;
    const hex = s.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h =
        hex[1].length === 3
          ? hex[1]
              .split('')
              .map((c) => c + c)
              .join('')
          : hex[1];
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
        1,
      ];
    }
    const m = s.match(
      /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*[,/]\s*([\d.]+))?/i,
    );
    if (!m) return null;
    const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    return a <= 0.02
      ? null
      : [
          parseInt(m[1], 10),
          parseInt(m[2], 10),
          parseInt(m[3], 10),
          Math.min(1, a),
        ];
  }

  function sampleBottomHex() {
    try {
      if (!document.documentElement) return '';
      const cs = (
        window.getComputedStyle(document.documentElement).colorScheme || ''
      ).toLowerCase();
      let base = cs.includes('dark') ? [18, 18, 18] : [255, 255, 255];
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      const metaRgba = themeMeta
        ? parseCssColor(themeMeta.getAttribute('content'))
        : null;
      if (metaRgba && metaRgba[3] >= 0.9) {
        base = [metaRgba[0], metaRgba[1], metaRgba[2]];
      }
      const chain = [];
      const hit = document.elementFromPoint(
        Math.floor(window.innerWidth / 2),
        Math.max(0, window.innerHeight - 3),
      );
      for (let el = hit; el; el = el.parentElement) chain.push(el);
      if (document.body && !chain.includes(document.body)) {
        chain.push(document.body);
      }
      if (!chain.includes(document.documentElement)) {
        chain.push(document.documentElement);
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const c = parseCssColor(window.getComputedStyle(chain[i]).backgroundColor);
        if (!c) continue;
        const a = c[3];
        base = [
          Math.round(c[0] * a + base[0] * (1 - a)),
          Math.round(c[1] * a + base[1] * (1 - a)),
          Math.round(c[2] * a + base[2] * (1 - a)),
        ];
      }
      return (
        '#' +
        base
          .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0'))
          .join('')
      );
    } catch {
      return '';
    }
  }

  function reportSample() {
    const hex = sampleBottomHex();
    if (!/^#[0-9a-f]{6}$/i.test(hex) || hex === lastHex) return;
    lastHex = hex;
    try {
      browser.runtime
        .sendNativeMessage(NATIVE_APP, { type: 'bottom_color', hex })
        .catch(() => {});
    } catch {}
  }

  let pillHidden = false;
  let downAcc = 0;
  let upAcc = 0;
  const lastYByEl = new WeakMap();

  function setPillHidden(hidden) {
    if (pillHidden === hidden) return;
    pillHidden = hidden;
    try {
      browser.runtime
        .sendNativeMessage(NATIVE_APP, { type: 'pill_scroll', hidden })
        .catch(() => {});
    } catch {}
  }

  window.addEventListener('DOMContentLoaded', () => {
    reportSample();
    setTimeout(reportSample, 350);
    setTimeout(reportSample, 1100);
  });
  window.addEventListener('load', reportSample);
  window.addEventListener(
    'scroll',
    (ev) => {
      const now = Date.now();
      if (now - lastSampleAt >= 450) {
        lastSampleAt = now;
        reportSample();
      }
      // Handle inner SPA scroll containers (document scrolling is already tracked at 120Hz by GeckoSession.ScrollDelegate).
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;
      if (
        target === document.documentElement ||
        target === document.body ||
        target.clientHeight < window.innerHeight * 0.45
      ) {
        return;
      }
      const maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      if (maxScroll <= 32) {
        downAcc = 0;
        upAcc = 0;
        setPillHidden(false);
        return;
      }
      const y = Math.max(0, Math.min(target.scrollTop, maxScroll));
      const prev = lastYByEl.get(target);
      lastYByEl.set(target, y);
      if (prev === undefined) return;
      const dy = y - prev;
      if (dy === 0) return;
      if (y <= 24) {
        downAcc = 0;
        upAcc = 0;
        setPillHidden(false);
      } else if (dy > 0) {
        downAcc += dy;
        upAcc = 0;
        if (y > 44 && downAcc >= 20) setPillHidden(true);
      } else {
        upAcc += -dy;
        downAcc = 0;
        if (upAcc >= 10) setPillHidden(false);
      }
    },
    { capture: true, passive: true },
  );
})();
