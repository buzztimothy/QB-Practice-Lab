import type { ClerkClient } from '@clerk/backend';
import { describe, expect, it, vi } from 'vitest';
import { recoveryConfiguration, recoveryTarget } from '../scripts/preview-invitation-recovery.js';
import { ClerkInvitationRecoveryProvider, diagnoseOriginalInvitation } from '../apps/web/invitation-recovery-provider.js';

describe('invitation recovery operator and provider boundary', () => {
  const args = ['--student-id', 'student-a', '--confirm', 'student-a', '--old-invitation-id', 'inv_old'];
  it('requires exact single-student and old-invitation confirmation', () => {
    expect(recoveryTarget(['--', ...args])).toEqual({ studentId:'student-a', oldInvitationId:'inv_old' });
    for (const bad of [[], args.slice(0,4), [...args,'--bulk','true'], ['--unknown',...args.slice(1)], ['--student-id','student-a','--confirm','student-b',...args.slice(4)], ['--student-id','*','--confirm','*',...args.slice(4)], ['--student-id','all','--confirm','all',...args.slice(4)], [...args.slice(0,4),'--old-invitation-id','https://private-ticket'], ['--student-id','a','--student-id','a',...args.slice(4)]]) expect(() => recoveryTarget(bad)).toThrow('Invalid recovery confirmation');
    expect(() => recoveryConfiguration({})).toThrow();
  });
  it('uses complete bounded inventories and opaque metadata without returning provider secrets', async () => {
    const row={id:'inv_old',emailAddress:'A@Example.Test',status:'pending',publicMetadata:{},url:'private-url'};
    const list=vi.fn().mockImplementation(async ({status}: {status:string}) => status === 'pending' ? {totalCount:1,data:[row]} : {totalCount:0,data:[]});
    const create=vi.fn().mockResolvedValue({ ...row,id:'inv_new',publicMetadata:{recoveryOperationId:'opaque-operation'} });
    const revoke=vi.fn().mockResolvedValue({url:'private-url'});
    const clerk={invitations:{getInvitationList:list,createInvitation:create,revokeInvitation:revoke},users:{getUserList:vi.fn().mockResolvedValue({totalCount:0,data:[]})}} as unknown as ClerkClient;
    const provider=new ClerkInvitationRecoveryProvider(clerk);
    const result=await provider.inspect('a@example.test');
    expect(result).toEqual({users:0,invitations:[{id:'inv_old',email:'a@example.test',status:'pending',recoveryId:undefined}]});
    expect(JSON.stringify(result)).not.toContain('private-url');
    expect(await provider.create('a@example.test','https://accounts.example/sign-up','opaque-operation')).toBe('inv_new');
    expect(create).toHaveBeenCalledExactlyOnceWith({emailAddress:'a@example.test',notify:true,ignoreExisting:false,redirectUrl:'https://accounts.example/sign-up',publicMetadata:{recoveryOperationId:'opaque-operation'}});
    await provider.revoke('inv_old'); expect(revoke).toHaveBeenCalledExactlyOnceWith('inv_old');
    list.mockResolvedValue({totalCount:101,data:[]});
    await expect(provider.inspect('a@example.test')).rejects.toThrow('Incomplete provider inventory');
  });
});

describe('explicit status recovery inventory', () => {
  const email = 'student@example.test';
  const row = { id:'inv_syntheticExpired', emailAddress:email, status:'expired', publicMetadata:{}, url:'private-ticket' };
  const empty = {totalCount:0,data:[]};
  function fixture(list: ReturnType<typeof vi.fn>) {
    const clerk = {invitations:{getInvitationList:list},users:{getUserList:vi.fn().mockResolvedValue(empty)}} as unknown as ClerkClient;
    return new ClerkInvitationRecoveryProvider(clerk);
  }
  it('finds the exact expired original omitted by the default query, without weakening eligibility', async () => {
    const list = vi.fn().mockImplementation(async ({status}: {status?:string}) => status === 'expired' ? {totalCount:1,data:[row]} : empty);
    const result = await fixture(list).inspect(email);
    expect(list).toHaveBeenCalledTimes(4);
    for (const status of ['pending','accepted','revoked','expired']) expect(list).toHaveBeenCalledWith({query:email,status,limit:100});
    expect(result).toEqual({users:0,invitations:[{id:row.id,email,status:'expired',recoveryId:undefined}]});
    expect(JSON.stringify(result)).not.toContain('private-ticket');
  });
  it('rejects a missing page, wrong count, mismatched status and duplicate across status queries', async () => {
    for (const bad of [{totalCount:1,data:[]},{totalCount:0,data:[row]},{totalCount:NaN,data:[]}]) {
      const list = vi.fn().mockImplementation(async ({status}: {status:string}) => status === 'expired' ? bad : empty);
      await expect(fixture(list).inspect(email)).rejects.toThrow('Incomplete provider inventory');
    }
    const wrong = vi.fn().mockImplementation(async ({status}: {status:string}) => status === 'pending' ? {totalCount:1,data:[row]} : empty);
    await expect(fixture(wrong).inspect(email)).rejects.toThrow('Inconsistent provider inventory');
    const duplicate = vi.fn().mockImplementation(async ({status}: {status:string}) => ['pending','expired'].includes(status) ? {totalCount:1,data:[{...row,status}]} : empty);
    await expect(fixture(duplicate).inspect(email)).rejects.toThrow('Inconsistent provider inventory');
  });
});

describe('bounded original invitation evidence', () => {
  it('checks all four statuses independently by email and original ID without leaking provider data', async () => {
    const row = { id:'inv_private', emailAddress:'A@Example.Test', status:'expired',
      publicMetadata:{ recoveryOperationId:'private-correlation' }, url:'private-ticket' };
    const list = vi.fn().mockImplementation(async (params: { query:string; status:string }) => {
      if (params.status === 'expired' && params.query === 'inv_private') return {totalCount:1,data:[row]};
      if (params.status === 'revoked') return {totalCount:101,data:[]};
      if (params.status === 'accepted') throw new Error('private-provider-error');
      return {totalCount:0,data:[]};
    });
    const clerk = {invitations:{getInvitationList:list}} as unknown as ClerkClient;
    const evidence = await diagnoseOriginalInvitation(clerk,'a@example.test','inv_private');
    expect(list).toHaveBeenCalledTimes(8);
    for (const status of ['pending','accepted','revoked','expired']) {
      expect(list).toHaveBeenCalledWith({query:'a@example.test',status,limit:100});
      expect(list).toHaveBeenCalledWith({query:'inv_private',status,limit:100});
    }
    expect(evidence).toContainEqual({status:'expired',source:'id',outcome:'COMPLETE',originalCount:1,exactMatchCount:1,exactStatusMatchCount:1,correlationPresent:true});
    expect(evidence).toContainEqual({status:'expired',source:'email',outcome:'COMPLETE',originalCount:0,exactMatchCount:0,exactStatusMatchCount:0,correlationPresent:false});
    expect(evidence.filter(item=>item.outcome==='INCOMPLETE')).toHaveLength(2);
    expect(evidence.filter(item=>item.outcome==='UNAVAILABLE')).toHaveLength(2);
    for (const secret of ['inv_private','a@example.test','A@Example.Test','private-correlation','private-ticket','private-provider-error']) {
      expect(JSON.stringify(evidence)).not.toContain(secret);
    }
  });
});
