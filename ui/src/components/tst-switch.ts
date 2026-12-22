/**
 * @fileoverview Reusable Google Material 3 Self-Commitment Switch.
 *
 * Handles the 3 distinct commitment states deterministically:
 *   1. Unlocked (`!locked`): OFF -> clicking calls `onLock()` immediately.
 *   2. Locked (`locked && pendingAt === undefined`): ON -> clicking calls
 *      `onUnlock()` (which starts the reflection delay if delay > 0).
 *   3. Pending unlock (`locked && pendingAt !== undefined`): AMBER PENDING
 *      with live countdown chip -> clicking calls `onLock()` to CANCEL the
 *      pending unlock and keep the rule locked.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {resolveCommitmentSwitchAction} from '../utils/commitment.ts';
import {formatCountdown} from '../utils/format.ts';

export interface CommitmentSwitchProps {
  readonly locked: boolean;
  readonly pendingAt?: number;
  readonly busy?: boolean;
  readonly nowMs: number;
  readonly ariaLabel: string;
  readonly onLock: () => void;
  readonly onUnlock: () => void;
}

export function renderCommitmentSwitch(
  props: CommitmentSwitchProps,
): TemplateResult {
  const isPending = props.locked && props.pendingAt !== undefined;
  const isSolidOn = props.locked && !isPending;

  const handleClick = (e: MouseEvent): void => {
    e.stopPropagation();
    const action = resolveCommitmentSwitchAction(
      props.locked,
      props.pendingAt,
      Boolean(props.busy),
    );
    if (action === 'lock') {
      props.onLock();
    } else if (action === 'unlock') {
      props.onUnlock();
    }
  };

  const title = isPending
    ? `Unlocking in ${formatCountdown(props.pendingAt!, props.nowMs)} — click to cancel and stay locked`
    : isSolidOn
      ? 'Locked — click to request unlock'
      : 'Click to lock';

  return html`
    <span class="cr-switch-cluster">
      ${isPending
        ? html`
            <span class="cr-pending-chip" title=${title}>
              ${formatCountdown(props.pendingAt!, props.nowMs)}
            </span>
          `
        : nothing}
      <button
        type="button"
        class="md-switch ${isPending ? 'is-pending' : ''} ${props.busy
          ? 'is-busy'
          : ''}"
        role="switch"
        title=${title}
        ?disabled=${Boolean(props.busy)}
        aria-label=${props.ariaLabel}
        aria-checked=${isPending ? 'mixed' : String(isSolidOn)}
        @click=${handleClick}
      ></button>
    </span>
  `;
}
