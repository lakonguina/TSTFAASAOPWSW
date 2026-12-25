/**
 * @fileoverview Systematic Self-Commitment Lock Confirmations, Draft Multi-Select
 * Rule List Batches, Allowed-Hours / Quota Schedules, and Blocklist Imports.
 */

import type {LockActionSpec, WindowRule} from '../model/types.ts';
import type {StoreController} from './store_controller.ts';
import {
  displayListName,
  effectiveDelayForFacet,
  formatFacetLabel,
  isSystemUtilityApp,
} from '../utils/format.ts';

export async function commitDraftListChangesAction(
  store: StoreController,
  listId: string,
): Promise<void> {
  if (!store.snapshot) return;
  const alreadyInList = new Set(store.snapshot.list_members[listId] ?? []);
  const addFacets = [...store.listDraftMembers].filter(
    (f) => !alreadyInList.has(f),
  );

  if (addFacets.length === 0) {
    store.cancelListRulePicker();
    return;
  }

  const list = store.snapshot.rule_lists.find((l) => l.id === listId);
  const listTitle = list ? displayListName(list) : 'this list';
  const delayMin =
    store.snapshot.list_delays[listId] ?? store.snapshot.delay_minutes;
  const hasSystemTool = addFacets.some((f) => {
    if (!f.startsWith('app:')) return false;
    const appId = f.slice(4);
    const found = store.installedApps.find((a) => a.app_id === appId);
    return isSystemUtilityApp(
      appId,
      found?.label ?? appId,
      store.hostInfo.platform,
    );
  });
  const labels = addFacets.slice(0, 3).map((f) => {
    if (f.startsWith('preset:')) {
      const url = f.slice(7);
      return (
        store.meta.blocklist_presets.find((p) => p.url === url)?.label ??
        'Website blocklist'
      );
    }
    return formatFacetLabel(f, store.snapshot!, store.installedApps).label;
  });
  const extraCount = addFacets.length - labels.length;
  const summary =
    extraCount > 0
      ? `${labels.join(', ')} + ${extraCount} more`
      : labels.join(', ');

  store.openDialog({
    kind: 'confirm-lock',
    title:
      addFacets.length === 1
        ? `Add & lock ${summary} in "${listTitle}"?`
        : `Add & lock ${addFacets.length} items in "${listTitle}"?`,
    detail: summary,
    delayMinutes: delayMin,
    isSystemTool: hasSystemTool,
    confirmLabel:
      addFacets.length === 1 ? 'Add & lock' : `Lock ${addFacets.length} items`,
    action: {
      op: 'list-batch',
      listId,
      addFacets,
    },
  });
}

export function requestLockWebAction(
  store: StoreController,
  pattern: string,
  displayLabel?: string,
): void {
  const snap = store.snapshot;
  if (!snap) return;
  if (snap.blocked_web.includes(pattern)) {
    void store.setWebBlocked(pattern, true);
    store.showToast('Unlock cancelled. Stays blocked');
    return;
  }
  const label = displayLabel || pattern;
  store.openDialog({
    kind: 'confirm-lock',
    title: `Block ${label}?`,
    detail: `${pattern} will be blocked across the browser and device.`,
    delayMinutes: effectiveDelayForFacet(`web:${pattern}`, snap),
    isSystemTool: false,
    confirmLabel: 'Block website',
    action: {op: 'web', pattern},
  });
}

export function requestLockPathRuleAction(
  store: StoreController,
  rawPattern: string,
  listId?: string,
): void {
  const snap = store.snapshot;
  if (!snap) return;
  const clean = rawPattern
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '');
  if (!clean) return;
  const targetListId = listId ?? store.openedListId ?? 'default';
  const facet = `web:${clean}`;
  for (const other of snap.rule_lists) {
    if (other.source_url !== null || other.id === targetListId) continue;
    if ((snap.list_members[other.id] ?? []).includes(facet)) {
      store.showToast(`Already in list "${displayListName(other)}"`);
      return;
    }
  }
  if (snap.blocked_web.includes(clean)) {
    void store.setWebBlocked(clean, true);
    store.showToast('Unlock cancelled. Stays blocked');
    return;
  }
  const delayMin = snap.list_delays[targetListId] ?? snap.delay_minutes;
  store.openDialog({
    kind: 'confirm-lock',
    title: `Block ${clean}?`,
    detail: `Access to ${clean} will be blocked.`,
    delayMinutes: delayMin,
    isSystemTool: false,
    confirmLabel: clean.includes('/') ? 'Block page' : 'Block website',
    action: {op: 'path', pattern: clean, listId: targetListId},
  });
}

export function requestLockAppAction(
  store: StoreController,
  appId: string,
  label?: string,
): void {
  const snap = store.snapshot;
  if (!snap) return;
  if (snap.blocked_apps.includes(appId)) {
    void store.setAppBlocked(appId, true);
    store.showToast('Unlock cancelled. Stays blocked');
    return;
  }
  const found = store.installedApps.find((a) => a.app_id === appId);
  const appLabel = label || found?.label || appId;
  const isSys = isSystemUtilityApp(appId, appLabel, store.hostInfo.platform);
  store.openDialog({
    kind: 'confirm-lock',
    title: `Block ${appLabel}?`,
    detail: `${appLabel} will not open on this device while blocked.`,
    delayMinutes: effectiveDelayForFacet(`app:${appId}`, snap),
    isSystemTool: isSys,
    confirmLabel: 'Block app',
    action: {op: 'app', appId},
  });
}

export function requestLockElementAction(
  store: StoreController,
  elemId: string,
  friendlyName?: string,
): void {
  const snap = store.snapshot;
  if (!snap) return;
  if (snap.enabled_elements.includes(elemId)) {
    void store.setElementEnabled(elemId, true);
    store.showToast('Unlock cancelled. Stays hidden');
    return;
  }
  const [site, rawName] = elemId.split('|');
  const name = friendlyName || rawName || elemId;
  store.openDialog({
    kind: 'confirm-lock',
    title: `Hide ${name} on ${site}?`,
    detail: `The ${name.toLowerCase()} section on ${site} will be hidden.`,
    delayMinutes: effectiveDelayForFacet(`elem:${elemId}`, snap),
    isSystemTool: false,
    confirmLabel: `Hide ${name}`,
    action: {op: 'element', id: elemId},
  });
}

export async function executeConfirmedLockAction(
  store: StoreController,
  action: LockActionSpec,
): Promise<void> {
  store.closeDialog();
  try {
    if (action.op === 'web') {
      await store.setWebBlocked(action.pattern, true);
      store.showToast(`Blocked ${action.pattern}`);
    } else if (action.op === 'path') {
      if (action.listId && action.listId !== 'default') {
        await store.assignFacetToList(`web:${action.pattern}`, action.listId);
      }
      await store.addPathRule(action.pattern);
    } else if (action.op === 'app') {
      await store.setAppBlocked(action.appId, true);
      store.showToast('App blocked');
    } else if (action.op === 'element') {
      await store.setElementEnabled(action.id, true);
    } else if (action.op === 'list-batch') {
      for (const f of action.addFacets) {
        if (f.startsWith('preset:')) {
          const presetUrl = f.slice(7);
          const preset = store.meta.blocklist_presets.find(
            (p) => p.url === presetUrl,
          );
          await importBlocklistAction(
            store,
            preset?.label ?? 'Imported blocklist',
            presetUrl,
            action.listId,
          );
          continue;
        }
        if (f.startsWith('import:')) {
          const impId = f.slice(7);
          if (store.snapshot?.pending_list_removals[impId] !== undefined) {
            await store.bridge.cancelImportedListRemoval(impId);
          }
          await store.assignFacetToList(f, action.listId);
          continue;
        }
        // Assign facet to the target list BEFORE locking so it never lands in Default
        // when Default has a stricter unlock wait time, window, or daily quota.
        await store.assignFacetToList(f, action.listId);
        if (f.startsWith('web:')) {
          const pattern = f.slice(4);
          if (!store.snapshot?.blocked_web.includes(pattern)) {
            if (pattern.includes('/')) {
              const snap = await store.bridge.addUserRule(pattern);
              store.applySnapshot(snap);
            } else {
              await store.setWebBlocked(pattern, true);
            }
          }
        } else if (
          f.startsWith('elem:') &&
          !store.snapshot?.enabled_elements.includes(f.slice(5))
        ) {
          await store.setElementEnabled(f.slice(5), true);
        } else if (
          f.startsWith('app:') &&
          !store.snapshot?.blocked_apps.includes(f.slice(4))
        ) {
          await store.setAppBlocked(f.slice(4), true);
        }
      }
      store.cancelListRulePicker();
      store.showToast('List saved');
    }
  } catch (err) {
    store.showToast(
      err instanceof Error ? err.message : 'Failed to apply lock rule',
    );
    void store.refreshSnapshot().catch(() => {});
  }
}

export async function requestScheduleAction(
  store: StoreController,
  key: string,
  windowRule: WindowRule | null,
  quotaMinutes: number | null,
): Promise<void> {
  try {
    await store.bridge.requestWindow(key, windowRule);
    const snap = await store.bridge.requestQuota(key, quotaMinutes);
    store.applySnapshot(snap);
    store.closeDialog();
  } catch (err) {
    store.showToast(
      err instanceof Error ? err.message : 'Failed to save schedule',
    );
    void store.refreshSnapshot().catch(() => {});
  }
}

export async function importBlocklistAction(
  store: StoreController,
  name: string,
  url: string,
  targetListId?: string,
): Promise<void> {
  const cleanUrl = url.trim();
  store.showToast('Downloading blocklist…');
  try {
    let snap = await store.bridge.importBlocklistUrl(
      name,
      cleanUrl,
      targetListId,
    );
    if (targetListId && targetListId !== 'default') {
      const created = [...snap.rule_lists]
        .reverse()
        .find((l) => l.source_url === cleanUrl);
      if (
        created &&
        !(snap.list_members[targetListId] ?? []).includes(`import:${created.id}`)
      ) {
        snap = await store.bridge.assignToList(
          `import:${created.id}`,
          targetListId,
        );
      }
    }
    store.applySnapshot(snap);
    store.closeDialog();
    store.showToast('Blocklist added to list');
  } catch (err) {
    store.showToast(
      err instanceof Error ? err.message : 'Blocklist import failed',
    );
  }
}
