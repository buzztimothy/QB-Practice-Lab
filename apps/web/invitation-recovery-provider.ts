import type { ClerkClient } from '@clerk/backend';

export interface RecoveryProviderInvitation {
  id: string;
  email: string;
  status: string;
  recoveryId?: string;
}
export interface RecoveryProviderState {
  users: number;
  invitations: readonly RecoveryProviderInvitation[];
}
export interface InvitationRecoveryProvider {
  inspect(email: string): Promise<RecoveryProviderState>;
  revoke(id: string): Promise<void>;
  create(email: string, redirectUrl: string, recoveryId: string): Promise<string>;
}

export class ClerkInvitationRecoveryProvider implements InvitationRecoveryProvider {
  constructor(private readonly clerk: Pick<ClerkClient, 'invitations' | 'users'>) {}

  async inspect(email: string): Promise<RecoveryProviderState> {
    const users = await this.clerk.users.getUserList({ emailAddress:[email], limit:1 });
    const rows = new Map<string, RecoveryProviderInvitation>();
    // The default provider query omitted an expired invitation in protected
    // preflight. Read every explicit status; reject incomplete or inconsistent
    // observations rather than silently combining conflicting snapshots.
    for (const status of ['pending', 'accepted', 'revoked', 'expired'] as const) {
      const page = await this.clerk.invitations.getInvitationList({ query:email, status, limit:100 });
      if (!Number.isSafeInteger(page.totalCount) || page.totalCount !== page.data.length || page.data.length > 100) throw new Error('Incomplete provider inventory');
      for (const item of page.data) {
        const normalized = item.emailAddress.trim().toLowerCase();
        if (normalized !== email) continue;
        if (!/^inv_[A-Za-z0-9]+$/.test(item.id)) throw new Error('Invalid provider identifier');
        if (item.status !== status || rows.has(item.id)) throw new Error('Inconsistent provider inventory');
        const correlation = item.publicMetadata?.recoveryOperationId;
        rows.set(item.id, { id:item.id, email:normalized, status:item.status, recoveryId:typeof correlation === 'string' ? correlation : undefined });
      }
    }
    return { users:users.totalCount, invitations:[...rows.values()] };
  }

  async revoke(id: string) { await this.clerk.invitations.revokeInvitation(id); }

  async create(email: string, redirectUrl: string, recoveryId: string) {
    const result = await this.clerk.invitations.createInvitation({ emailAddress:email, notify:true, ignoreExisting:false, redirectUrl, publicMetadata:{ recoveryOperationId:recoveryId } });
    if (!/^inv_[A-Za-z0-9]+$/.test(result.id) || result.emailAddress.trim().toLowerCase() !== email || result.status !== 'pending' || result.publicMetadata?.recoveryOperationId !== recoveryId) throw new Error('Unconfirmed provider creation');
    return result.id;
  }
}

/** Read-only evidence for a failed exact-original inventory match.
 * Never use this diagnostic to authorize recovery. */
export async function diagnoseOriginalInvitation(
  clerk: Pick<ClerkClient, 'invitations'>, email: string, originalId: string,
) {
  const results = [];
  for (const status of ['pending', 'accepted', 'revoked', 'expired'] as const) {
    for (const source of ['email', 'id'] as const) {
      try {
        const page = await clerk.invitations.getInvitationList({
          query: source === 'email' ? email : originalId, status, limit: 100,
        });
        if (!Number.isSafeInteger(page.totalCount) || page.totalCount !== page.data.length || page.data.length > 100) {
          results.push({ status, source, outcome: 'INCOMPLETE' as const });
          continue;
        }
        const original = page.data.filter(item => item.id === originalId);
        const exact = original.filter(item => item.emailAddress.trim().toLowerCase() === email);
        results.push({
          status, source, outcome: 'COMPLETE' as const,
          originalCount: original.length, exactMatchCount: exact.length,
          exactStatusMatchCount: exact.filter(item => item.status === status).length,
          correlationPresent: exact.some(item => Boolean(item.publicMetadata?.recoveryOperationId)),
        });
      } catch {
        results.push({ status, source, outcome: 'UNAVAILABLE' as const });
      }
    }
  }
  return results;
}
