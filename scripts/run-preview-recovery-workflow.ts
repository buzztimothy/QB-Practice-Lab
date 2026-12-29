import { execFileSync, spawn } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { createClerkClient } from '@clerk/backend';
import { ClerkInvitationRecoveryProvider, diagnoseOriginalInvitation } from '../apps/web/invitation-recovery-provider.js';
import { recoveryConfiguration } from './preview-invitation-recovery.js';
import { withPreviewReleaseLock } from './preview-release-lock.js';
import { InventoryGateError, databaseIdentity, eligibility, integrity, recoveryScope, requireGate, runRecoveryMode, validateClerkIdentity, validateInventory, validatePriorRun, workflowMode } from './recovery-workflow.js';

let prisma:PrismaClient|undefined;
let stage = 'SOURCE';
let originalInvitationEvidence: Awaited<ReturnType<typeof diagnoseOriginalInvitation>> | undefined;
try {
  const env = process.env;
  const mode = workflowMode(env);
  const verifySource = () => {
    const head = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    const remote = execFileSync('git',['ls-remote','origin','refs/heads/main'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim().split(/\s+/)[0];
    requireGate(head === env.APPROVED_SHA && remote === head);
  };
  verifySource();
  if (mode === 'execute') {
    stage = 'PRIOR_PREFLIGHT';
    requireGate(/^[0-9]+$/.test(env.PREFLIGHT_RUN_ID ?? ''));
    const metadata = async (path:string) => {
      const response = await fetch(`https://api.github.com/repos/buzztimothy/QB-Practice-Lab/actions/${path}`, {
        headers:{Authorization:`Bearer ${env.GH_TOKEN}`,Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(30_000),redirect:'error',
      });
      requireGate(response.ok);
      return response.json();
    };
    const [run,workflow,jobs] = await Promise.all([
      metadata(`runs/${env.PREFLIGHT_RUN_ID}`),metadata('workflows/preview-recovery.yml'),
      metadata(`runs/${env.PREFLIGHT_RUN_ID}/attempts/1/jobs?per_page=100`),
    ]);
    validatePriorRun(run,workflow,jobs,env.APPROVED_SHA!,env.GITHUB_RUN_ID!,env.PREFLIGHT_RUN_ID!);
  }
  stage = 'CONFIGURATION';
  requireGate(env.PREVIEW_DATABASE_HOST === recoveryScope.databaseHost);
  requireGate(env.DATABASE_URL === env.DATABASE_URL?.trim());
  const config = recoveryConfiguration(env);
  const clerk = createClerkClient({secretKey:config.clerk.secretKey});
  const provider = new ClerkInvitationRecoveryProvider(clerk);
  stage = 'CLERK_IDENTITY';
  validateClerkIdentity(await clerk.instance.get(), await clerk.domains.list(), env);
  prisma = new PrismaClient({datasources:{db:{url:config.databaseUrl}}});
  const db = prisma;
  stage = 'DATABASE_IDENTITY';
  await databaseIdentity(db);
  stage = 'RELEASE_LOCK';
  await withPreviewReleaseLock(db,config.databaseUrl,mode === 'execute' ? 'recovery' : 'preflight',async () => {
      let before = '', invitationId = '';
      let initialStatus: ReturnType<typeof validateInventory>;
      await runRecoveryMode(mode, {
        async preflight() {
          stage = 'ELIGIBILITY_JOURNAL';
          requireGate(await db.invitationRecovery.count() === 0);
          stage = 'ELIGIBILITY_LOCAL';
          invitationId = await eligibility(db);
          stage = 'ELIGIBILITY_PROVIDER_READ';
          const inventory = await provider.inspect(recoveryScope.email);
          stage = 'ELIGIBILITY_PROVIDER_STATE';
          try {
            initialStatus = validateInventory(inventory);
          } catch (error) {
            if (mode === 'preflight' && error instanceof InventoryGateError && error.code === 'ORIGINAL_MATCH') {
              originalInvitationEvidence = await diagnoseOriginalInvitation(clerk, recoveryScope.email, recoveryScope.oldInvitationId);
            }
            throw error;
          }
          stage = 'ELIGIBILITY_INTEGRITY';
          before = await integrity(db);
        },
        async invokeCli() {
          stage = 'FINAL_GUARDS';
          verifySource();
          await databaseIdentity(db);
          await eligibility(db);
          requireGate(await db.invitationRecovery.count() === 0 && await integrity(db) === before);
          validateClerkIdentity(await clerk.instance.get(), await clerk.domains.list(), env);
          requireGate(initialStatus !== undefined && validateInventory(await provider.inspect(recoveryScope.email)) === initialStatus);
          stage = 'RECOVERY_CLI';
          const childEnv = {...env};
          delete childEnv.GH_TOKEN; delete childEnv.GITHUB_TOKEN;
          await new Promise<void>((resolve,reject) => {
            const child = spawn(process.execPath,['dist/scripts/recover-preview-invitation.js','--student-id',recoveryScope.studentId,'--confirm',recoveryScope.studentId,'--old-invitation-id',recoveryScope.oldInvitationId],{env:childEnv,stdio:'ignore',timeout:120_000});
            child.once('error',()=>reject(new Error('CLI_FAILED')));
            child.once('close',(code)=>code === 0 ? resolve() : reject(new Error('CLI_FAILED')));
          });
        },
        async postcheck() {
          stage = 'POSTCHECK';
          const rows = await db.invitationRecovery.findMany();
          const journal = rows[0];
          requireGate(rows.length === 1 && journal.status === 'COMPLETED' && journal.phase === 'COMPLETED' && journal.completedAt && !journal.failure);
          requireGate(journal.studentId === recoveryScope.studentId && journal.invitationId === invitationId && journal.oldProviderInvitationId === recoveryScope.oldInvitationId);
          requireGate(journal.replacementProviderInvitationId && journal.replacementProviderInvitationId !== recoveryScope.oldInvitationId);
          requireGate(await eligibility(db,journal.replacementProviderInvitationId) === invitationId);
          validateInventory(await provider.inspect(recoveryScope.email),{id:journal.replacementProviderInvitationId,operationId:journal.id});
          requireGate(await integrity(db) === before);
          await databaseIdentity(db);
        },
      });
  });
  console.log(JSON.stringify({success:true,mode,studentId:recoveryScope.studentId,classification:mode === 'preflight' ? 'PREFLIGHT_PASSED' : 'RECOVERY_VERIFIED'}));
} catch (error) {
  if (stage === 'ELIGIBILITY_PROVIDER_STATE' && error instanceof InventoryGateError) {
    stage = `ELIGIBILITY_PROVIDER_STATE_${error.code}`;
  }
  // Emit only the bounded diagnostic at the outer failure boundary, never inside preflight.
  if (stage === 'ELIGIBILITY_PROVIDER_STATE_ORIGINAL_MATCH' && originalInvitationEvidence !== undefined) {
    console.error(JSON.stringify({ diagnostic: 'ORIGINAL_INVITATION_READ_ONLY', evidence: originalInvitationEvidence }));
  }
  // Never print provider errors, child stdout, connection strings or request/response objects.
  console.error(JSON.stringify({success:false,status:'BLOCKED',stage,classification:'INSPECTION_REQUIRED_NO_RETRY'}));
  process.exitCode = 1;
} finally {
  try { await prisma?.$disconnect(); } catch { process.exitCode = 1; }
}
