import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteOrganizationWithClient } from '../../src/lib/organizationDeletion.js';
const id='30000000-0000-4000-8000-000000000010';

test('deletion uses one server transaction and never unlinks accounts in the browser',async()=>{
  const calls=[];
  const client={rpc:async(name,args)=>{calls.push([name,args]);return {data:{success:true,organization_id:id}};},from:()=>assert.fail('No client-side cleanup is allowed')};
  assert.equal((await deleteOrganizationWithClient(client,id)).success,true);
  assert.deepEqual(calls,[['delete_organization',{p_org_id:id}]]);
});
test('missing RPC, rejected, empty, malformed, foreign and network responses cannot report deletion',async()=>{
  for(const response of [{error:{code:'PGRST202',message:'Missing function'}},{data:null},{data:{}},{data:{success:false,error:'Organization not found'}},{data:{success:true,organization_id:'another-tenant'}}]){
    const client={rpc:async()=>response,from:()=>assert.fail('Never fall back to direct deletion')};
    assert.equal((await deleteOrganizationWithClient(client,id)).success,false);
  }
  assert.equal((await deleteOrganizationWithClient({rpc:async()=>{throw new Error('Offline');}},id)).error,'Offline');
  assert.equal((await deleteOrganizationWithClient(null,id)).success,false);
  assert.equal((await deleteOrganizationWithClient({rpc:()=>assert.fail('Invalid ID must not be sent')},'demo-org-id')).success,false);
});
