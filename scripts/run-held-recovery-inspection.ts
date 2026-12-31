import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { createClerkClient } from '@clerk/backend';
import { ClerkInvitationRecoveryProvider } from '../apps/web/invitation-recovery-provider.js';
import { recoveryScope, requireGate, validateClerkIdentity, integrity } from './recovery-workflow.js';
import { strictPreviewDatabaseUrl } from './strict-preview-connection.js';
import { validateDispatch, validateIdleRuns } from './preview-operator-guards.js';
import { summarizeHeldRecovery } from './held-recovery-inspection.js';

async function verifySourceAndIdle(env:NodeJS.ProcessEnv) {
  validateDispatch(env);
  requireGate(env.GITHUB_REF_PROTECTED === 'true' && env.GH_TOKEN && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? ''));
  const git = (args:string[]) => execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  requireGate(git(['rev-parse','HEAD']) === env.APPROVED_SHA && git(['status','--porcelain','--untracked-files=no']) === '');
  const get = async (path:string) => {
    const response = await fetch('https://api.github.com/repos/buzztimothy/QB-Practice-Lab/'+path,{
      headers:{Authorization:`Bearer ${env.GH_TOKEN}`,Accept:'application/vnd.github+json'},
      signal:AbortSignal.timeout(30_000),redirect:'error',
    });
    requireGate(response.ok);
    return response.json();
  };
  const main = await get('branches/main') as {protected:boolean;commit:{sha:string}};
  requireGate(main.protected && main.commit.sha === env.APPROVED_SHA);
  for (const status of ['queued','in_progress','waiting','pending','requested']) {
    validateIdleRuns(await get(`actions/runs?status=${status}&per_page=100`),env.GITHUB_RUN_ID!);
  }
}

async function readSnapshot(db: PrismaClient) {
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const [identity] = await tx.$queryRaw<{database:string;role:string;safe:boolean}[]>`SELECT current_database() AS database,current_user AS role,NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls) AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS safe FROM pg_roles r WHERE rolname=current_user`;
    requireGate(identity?.database === 'bbb_practice_preview' && identity.role === 'bbb_preview_deploy_lp' && identity.safe);
    const [idle] = await tx.$queryRaw<{idle:boolean}[]>`SELECT NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend' AND state IS DISTINCT FROM 'idle') AS idle`;
    requireGate(idle?.idle);
    const fences = await tx.previewReleaseFence.findMany();
    const fence = fences[0];
    requireGate(fences.length === 1 && fence.id === 'preview' && fence.held && fence.operation === 'recovery' && fence.owner && fence.acquiredAt && !fence.releasedAt);
    const rows = await tx.invitationRecovery.findMany();
    const journal = rows[0];
    requireGate(rows.length === 1 && journal.studentId === recoveryScope.studentId && journal.email === recoveryScope.email &&
      journal.provider === 'clerk' && journal.oldProviderInvitationId === recoveryScope.oldInvitationId &&
      journal.phase === 'REPLACEMENT_CREATE_PENDING' && journal.status === 'BLOCKED' &&
      journal.failure === 'CREATION_UNCONFIRMED' && !journal.replacementProviderInvitationId && !journal.completedAt);
    const student = await tx.runtimeStudent.findUnique({where:{id:recoveryScope.studentId}});
    const invitations = await tx.previewInvitation.findMany({where:{studentId:recoveryScope.studentId}});
    const invitation = invitations[0];
    requireGate(student?.status === 'INVITED' && student.email === recoveryScope.email &&
      invitations.length === 1 && invitation.id === journal.invitationId && invitation.status === 'SENT' &&
      invitation.email === recoveryScope.email && invitation.provider === 'clerk' &&
      invitation.providerInvitationId === recoveryScope.oldInvitationId && !invitation.consumedAt && !invitation.consumedSubject);
    for (const id of [recoveryScope.studentId,recoveryScope.controlId]) {
      requireGate(await tx.externalIdentityLink.count({where:{studentId:id}}) === 0);
      requireGate(await tx.studentSession.count({where:{studentId:id}}) === 0);
      requireGate(await tx.runtimeAttempt.count({where:{studentId:id}}) === 0);
      requireGate(await tx.studentAttempt.count({where:{studentId:id}}) === 0);
    }
    requireGate(await tx.runtimeStudent.count({where:{id:recoveryScope.controlId}}) === 0);
    requireGate(await tx.previewInvitation.count({where:{studentId:recoveryScope.controlId}}) === 0);
    return {operationId:journal.id, snapshot:JSON.stringify({fence,journal,student,invitation})};
  });
}

let db:PrismaClient|undefined;
let stage = 'SOURCE';
try {
  const env = process.env;
  await verifySourceAndIdle(env);
  stage = 'CONFIGURATION';
  const url = strictPreviewDatabaseUrl(env.DATABASE_URL ?? '',env.PREVIEW_DATABASE_HOST);
  requireGate(env.CLERK_SECRET_KEY);
  const clerk = createClerkClient({secretKey:env.CLERK_SECRET_KEY});
  stage = 'CLERK_IDENTITY';
  validateClerkIdentity(await clerk.instance.get(),await clerk.domains.list(),env);
  db = new PrismaClient({datasources:{db:{url}}});
  stage = 'HELD_INCIDENT_SNAPSHOT';
  const before = await readSnapshot(db);
  const digest = await integrity(db);
  stage = 'PROVIDER_READ';
  const provider: Pick<ClerkInvitationRecoveryProvider,'inspect'> = new ClerkInvitationRecoveryProvider(clerk);
  const first = await provider.inspect(recoveryScope.email);
  const summarize = (state:Awaited<ReturnType<typeof provider.inspect>>) => JSON.stringify([...state.invitations].sort((a,b)=>a.id.localeCompare(b.id)));
  const second = await provider.inspect(recoveryScope.email);
  requireGate(first.users === second.users && summarize(first) === summarize(second));
  validateClerkIdentity(await clerk.instance.get(),await clerk.domains.list(),env);
  const evidence = summarizeHeldRecovery(second,before.operationId);
  stage = 'FINAL_READ_ONLY_CHECKS';
  const after = await readSnapshot(db);
  requireGate(before.snapshot === after.snapshot && digest === await integrity(db));
  await verifySourceAndIdle(env);
  console.log(JSON.stringify({inspection:'HELD_RECOVERY_READ_ONLY',localSnapshotStable:true,applicationIntegrityStableDuringInspection:true,evidence}));
} catch {
  console.error(JSON.stringify({inspection:'HELD_RECOVERY_READ_ONLY',status:'UNAVAILABLE',stage,classification:'DO_NOT_RETRY_OR_CLEAR_FENCE'}));
  process.exitCode = 1;
} finally {
  try { await db?.$disconnect(); } catch { process.exitCode = 1; }
}
