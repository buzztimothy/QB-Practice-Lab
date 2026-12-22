import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { previewRuntimeGrantStatements } from '../scripts/preview-runtime-grants.js';

const read=(path:string)=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');

describe('D-002A deployment boundary',()=>{
  it('allows Preview deployment only by manual dispatch of the exact reviewed main SHA',()=>{
    const workflow=read('.github/workflows/preview-deploy.yml');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/pull_request:|push:/);
    expect(workflow).toContain("github.ref == 'refs/heads/main' && inputs.main_sha == github.sha");
    expect(workflow).toContain('ref: ${{ inputs.main_sha }}');
    expect(workflow).toContain('test "$(git rev-parse FETCH_HEAD)" = "$MAIN_SHA"');
    expect(workflow).toContain('${RENDER_DEPLOY_HOOK_URL}&ref=${MAIN_SHA}');
    expect(workflow).toContain('environment: bbb-preview-deploy');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).toContain('pnpm preview:deploy-database');
    expect(workflow).toContain('PREVIEW_DATABASE_HOST: ${{ vars.PREVIEW_DATABASE_HOST }}');
    expect(workflow).toContain('$PREVIEW_ORIGIN/health/ready');
  });

  it('retires the one-time installer while preserving the protected read-only probe',()=>{
    expect(existsSync(new URL('../.github/workflows/preview-release-fence-once.yml',import.meta.url))).toBe(false);
    expect(existsSync(new URL('../scripts/install-preview-release-fence.ts',import.meta.url))).toBe(false);
    expect(existsSync(new URL('../scripts/release-fence-install.ts',import.meta.url))).toBe(false);
    const probe=read('.github/workflows/preview-prisma-probe.yml');
    const build=probe.split('- name: Build reviewed code without operator credentials\n')[1].split('      - name:')[0];
    expect(build).toBe([
      '        run: |',
      '          build() { env -i PATH="$PATH" HOME="$HOME" pnpm "$@"; }',
      '          build install --frozen-lockfile',
      '          build rebuild',
      '          build db:generate',
      '          build build',
      '',
    ].join('\n'));
    expect(read('pnpm-workspace.yaml')).toContain('verifyDepsBeforeRun: error');
    expect(read('scripts/fence-migration-process.ts')).toContain('env:{PATH:env.PATH,HOME:env.HOME,DATABASE_URL:strictUrl}');
    expect(probe).toContain('environment: bbb-preview-deploy');
    expect(probe).toContain('github.run_attempt == 1');
    expect(probe).not.toMatch(/pull_request:|push:/);
    expect(read('scripts/preview-prisma-probe.ts')).toContain('runReadOnlyPrismaProbe');
    expect(read('scripts/preview-prisma-probe.ts')).not.toContain('runFenceMigration');
  });

  it('keeps runtime and deploy credentials separate in the Render contract',()=>{
    const render=read('render.yaml');
    expect(render).toContain('plan: starter');
    expect(render).toContain('key: NODE_VERSION');
    expect(render).toContain('value: "22.18.0"');
    expect(render).toContain('autoDeploy: false');
    expect(render).toContain('healthCheckPath: /health/ready');
    expect(render).toContain('startCommand: pnpm start:web');
    expect(render).toContain('key: LOCAL_AUTH_ENABLED');
    expect(render).toContain('value: "false"');
    expect(render).toContain('key: DATABASE_URL');
    expect(render).not.toContain('DIRECT_DATABASE_URL');
  });

  it('applies an explicit least-privilege runtime role contract after committed migrations',()=>{
    const script=read('scripts/deploy-preview-database.ts');
    expect(script).toContain("'prisma','migrate','deploy'");
    expect(script).not.toMatch(/db push|migrate dev/);
    expect(script).toContain('applyPreviewRuntimeGrants(tx)');
    expect(script).toContain("withPreviewReleaseLock(prisma,direct,'deployment'");
    const lock=read('scripts/preview-release-lock.ts');
    expect(lock).toContain('6982806162030449104n');
    expect(lock).toContain('pg_try_advisory_lock');
    expect(lock).toContain('pg_advisory_unlock');
    expect(lock).toContain('preview_release_fence');
    expect(lock).not.toContain('pg_try_advisory_xact_lock');
    expect(script.indexOf("withPreviewReleaseLock(prisma")).toBeLessThan(script.indexOf("'prisma','migrate','deploy'"));
    expect(previewRuntimeGrantStatements).toContain('REVOKE CREATE ON SCHEMA public FROM bbb_preview_runtime_lp');
    expect(previewRuntimeGrantStatements.join('\n')).not.toContain('GRANT ALL');
    expect(previewRuntimeGrantStatements.join('\n')).not.toContain('canonical_lab_bootstrap TO bbb_preview_runtime_lp');
  });

  it('pins the controlled origins and defers every external action to D-002B',()=>{
    const architecture=read('docs/architecture/D002.md');
    const runbook=read('docs/operations/D002B-PROVISIONING.md');
    expect(architecture).toContain('# D-002A Preview Repository & Authentication Foundation');
    expect(architecture).toContain('https://preview.clientpracticelabs.com');
    expect(architecture).toContain('creates no external resource, secret, DNS record, charge, or deployment');
    expect(runbook).toContain('https://app.clientpracticelabs.com');
    expect(runbook).toContain('Clerk Pro **Production** instance');
    expect(runbook).toContain('Do not add or alter apex, `app`, or unrelated records');
    expect(runbook).toContain('starts only from reviewed, merged `main`');
  });
});
