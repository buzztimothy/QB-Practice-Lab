import { requireGate } from './recovery-workflow.js';

export const freezeConfirmation = 'ALL_OPERATORS_IDLE_FREEZE_UNTIL_VERIFIED';
export function validateDispatch(env:NodeJS.ProcessEnv) {
  requireGate(env.GITHUB_REPOSITORY==='buzztimothy/QB-Practice-Lab' && env.GITHUB_REF==='refs/heads/main');
  requireGate(env.GITHUB_EVENT_NAME==='workflow_dispatch' && env.GITHUB_RUN_ATTEMPT==='1');
  requireGate(/^[a-f0-9]{40}$/.test(env.APPROVED_SHA??'') && env.APPROVED_SHA===env.GITHUB_SHA);
  requireGate(env.OPERATOR_FREEZE===freezeConfirmation);
}
export function validateIdleRuns(result:{total_count:number;workflow_runs:{id:number}[]},currentRun:string) {
  requireGate(result.total_count===result.workflow_runs.length && result.workflow_runs.every(r=>String(r.id)===currentRun));
}
