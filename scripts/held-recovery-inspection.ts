import type { RecoveryProviderState } from '../apps/web/invitation-recovery-provider.js';
import { recoveryScope, requireGate } from './recovery-workflow.js';

// Evidence only: no result authorizes a retry or a fence release.
export function summarizeHeldRecovery(state: RecoveryProviderState, operationId: string) {
  requireGate(Number.isSafeInteger(state.users) && state.users >= 0);
  const counts = { pending:0, accepted:0, revoked:0, expired:0 };
  const ids = new Set<string>();
  for (const row of state.invitations) {
    requireGate(row.email === recoveryScope.email && /^inv_[A-Za-z0-9]+$/.test(row.id) && !ids.has(row.id));
    requireGate(row.status === 'pending' || row.status === 'accepted' || row.status === 'revoked' || row.status === 'expired');
    ids.add(row.id);
    counts[row.status]++;
  }
  const old = state.invitations.find(row => row.id === recoveryScope.oldInvitationId);
  const correlated = state.invitations.filter(row => row.recoveryId === operationId);
  const candidates = correlated.filter(row => row.id !== recoveryScope.oldInvitationId && row.status === 'pending');
  const unrelated = state.invitations.filter(row => row.id !== recoveryScope.oldInvitationId && row.recoveryId !== operationId);
  const possibleAdoption = state.users === 0 && !!old && ['expired','revoked'].includes(old.status)
    && !old.recoveryId && correlated.length === 1 && candidates.length === 1
    && unrelated.length === 0 && counts.pending === 1 && counts.accepted === 0;
  return {
    classification: possibleAdoption ? 'CORRELATED_PENDING_REPLACEMENT_OBSERVED' :
      correlated.length === 0 ? 'NO_CORRELATION_OBSERVED_DO_NOT_RETRY' : 'AMBIGUOUS_CORRELATION_DO_NOT_RETRY',
    users:state.users, counts, originalStatus:old?.status ?? 'NOT_OBSERVED',
    correlatedCount:correlated.length, correlatedPendingCount:candidates.length,
    unrelatedCount:unrelated.length,
  };
}
