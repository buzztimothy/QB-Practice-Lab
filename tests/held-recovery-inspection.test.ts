import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { summarizeHeldRecovery } from '../scripts/held-recovery-inspection.js';
import { recoveryScope } from '../scripts/recovery-workflow.js';

const old = {id:recoveryScope.oldInvitationId,email:recoveryScope.email,status:'expired'};
const newRow = {id:'inv_new',email:recoveryScope.email,status:'pending',recoveryId:'operation'};
describe('held recovery evidence only',()=>{
  it('observes exactly one correlated pending candidate without leaking identifiers',()=>{
    const result = summarizeHeldRecovery({users:0,invitations:[old,newRow]},'operation');
    expect(result.classification).toBe('CORRELATED_PENDING_REPLACEMENT_OBSERVED');
    expect(result.correlatedPendingCount).toBe(1);
    for (const secret of [old.id,old.email,newRow.id,'operation']) expect(JSON.stringify(result)).not.toContain(secret);
  });
  it('never treats zero matches as noncreation',()=>{
    expect(summarizeHeldRecovery({users:0,invitations:[old]},'operation').classification).toBe('NO_CORRELATION_OBSERVED_DO_NOT_RETRY');
  });
  it('reports ambiguous candidates, users and conflicting originals',()=>{
    for(const state of [
      {users:1,invitations:[old,newRow]},
      {users:0,invitations:[{...old,status:'pending'},newRow]},
      {users:0,invitations:[old,newRow,{...newRow,id:'inv_other'}]},
      {users:0,invitations:[old,newRow,{...old,id:'inv_unrelated'}]},
      {users:0,invitations:[newRow]},
      {users:0,invitations:[old,{...newRow,status:'accepted'}]},
    ]) expect(summarizeHeldRecovery(state,'operation').classification).toBe('AMBIGUOUS_CORRELATION_DO_NOT_RETRY');
  });
  it('fails closed on malformed, duplicated or mismatched inventory',()=>{
    for(const invitations of [[old,old],[{...old,email:'wrong@example.test'}],[{...old,status:'unknown'}],[{...old,id:'bad'}]])
      expect(()=>summarizeHeldRecovery({users:0,invitations},'operation')).toThrow();
  });
  it('uses only a manual protected inspection and never calls the recovery command or fence writer',()=>{
    const runner=readFileSync('scripts/run-held-recovery-inspection.ts','utf8');
    expect(runner).toContain('REPEATABLE READ, READ ONLY');
    expect(runner).not.toMatch(/withPreviewReleaseLock|recover-preview-invitation|\.createInvitation\(|\.revokeInvitation\(|\.update\(|\.delete\(/);
    const workflow=readFileSync('.github/workflows/preview-held-recovery-inspection.yml','utf8');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('environment: bbb-preview-recovery');
    expect(workflow).toContain('github.run_attempt == 1');
    expect(workflow).not.toMatch(/push:|pull_request:|CLERK_JWT_KEY|CLERK_WEBHOOK_SIGNING_SECRET/);
  });
});
