/**
 * @fileoverview Pure state-machine helper for the 3-state Self-Commitment Switch.
 */

export type CommitmentSwitchAction = 'lock' | 'unlock' | 'noop';

/**
 * Determines the next commitment mutation when a switch is clicked:
 * - While `busy`, ignores rapid duplicate clicks (`'noop'`).
 * - When unlocked (`!locked`), tightens immediately (`'lock'`).
 * - When locked with a pending countdown (`pendingAt !== undefined`), cancels
 *   the pending unlock and keeps the rule locked (`'lock'`).
 * - When solidly locked (`locked && pendingAt === undefined`), requests unlock
 *   under the governing reflection delay (`'unlock'`).
 */
export function resolveCommitmentSwitchAction(
  locked: boolean,
  pendingAt: number | undefined,
  busy = false,
): CommitmentSwitchAction {
  if (busy) {
    return 'noop';
  }
  const isPending = locked && pendingAt !== undefined;
  if (!locked || isPending) {
    return 'lock';
  }
  return 'unlock';
}
