/**
 * @fileoverview Pure Netscape Bookmark HTML (`<!DOCTYPE NETSCAPE-Bookmark-file-1>`)
 * importer and exporter compatible with Google Chrome, Firefox, Brave, and Safari.
 */

import type {Bookmark} from '../model/types.ts';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeHtml(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

/** Serializes bookmarks (with optional folder grouping) to Netscape Bookmark HTML. */
export function exportBookmarksToNetscapeHtml(
  bookmarks: readonly Bookmark[],
): string {
  const rootItems: Bookmark[] = [];
  const byFolder = new Map<string, Bookmark[]>();

  for (const bm of bookmarks) {
    const folder = (bm.folder ?? '').trim();
    if (!folder) {
      rootItems.push(bm);
    } else {
      const bucket = byFolder.get(folder) ?? [];
      bucket.push(bm);
      byFolder.set(folder, bucket);
    }
  }

  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
    '    <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>',
    '    <DL><p>',
  ];

  for (const bm of rootItems) {
    lines.push(
      `        <DT><A HREF="${escapeHtml(bm.url)}">${escapeHtml(bm.title || bm.url)}</A>`,
    );
  }

  for (const [folder, items] of byFolder.entries()) {
    lines.push(`        <DT><H3>${escapeHtml(folder)}</H3>`);
    lines.push('        <DL><p>');
    for (const bm of items) {
      lines.push(
        `            <DT><A HREF="${escapeHtml(bm.url)}">${escapeHtml(bm.title || bm.url)}</A>`,
      );
    }
    lines.push('        </DL><p>');
  }

  lines.push('    </DL><p>');
  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

/** Parses standard Netscape Bookmark HTML into `Bookmark[]` preserving folders. */
export function parseNetscapeBookmarksHtml(rawHtml: string): Bookmark[] {
  const results: Bookmark[] = [];
  const seenUrls = new Set<string>();
  const folderStack: string[] = [];
  let pendingHeading: string | null = null;

  const tokenRe =
    /<H3\b([^>]*)>([\s\S]*?)<\/H3>|<DL\b[^>]*>|<\/DL>|<A\b([^>]*)>([\s\S]*?)<\/A>/gi;

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(rawHtml)) !== null) {
    const full = match[0];
    if (/^<H3\b/i.test(full)) {
      const attrs = match[1] ?? '';
      const headingText = unescapeHtml(
        (match[2] ?? '').replace(/<[^>]+>/g, '').trim(),
      );
      const isToolbarRoot =
        /PERSONAL_TOOLBAR_FOLDER\s*=\s*"?true"?/i.test(attrs) ||
        /^(bookmarks bar|barre de favoris|favoris|bookmarks|other bookmarks|autres favoris)$/i.test(
          headingText,
        );
      pendingHeading = isToolbarRoot ? '' : headingText;
    } else if (/^<DL\b/i.test(full)) {
      folderStack.push(pendingHeading ?? '');
      pendingHeading = null;
    } else if (/^<\/DL>/i.test(full)) {
      folderStack.pop();
      pendingHeading = null;
    } else if (/^<A\b/i.test(full)) {
      const attrs = match[3] ?? '';
      const hrefMatch = /\bHREF\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
        attrs,
      );
      const rawUrl = unescapeHtml(
        (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim(),
      );
      if (!/^https?:\/\//i.test(rawUrl) || seenUrls.has(rawUrl)) {
        continue;
      }
      seenUrls.add(rawUrl);
      const rawTitle = unescapeHtml(
        (match[4] ?? '').replace(/<[^>]+>/g, '').trim(),
      );
      const activeFolders = folderStack.filter((f) => f.length > 0);
      const folder = activeFolders.join(' / ');
      results.push({
        url: rawUrl,
        title: rawTitle || rawUrl,
        folder,
      });
    }
  }

  return results;
}
