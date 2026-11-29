import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '@babel/parser';

function load(file,name,context) {
  const source=fs.readFileSync(file,'utf8');
  const node=parse(source,{sourceType:'module'}).program.body.map(n=>n.declaration||n).find(n=>n.id?.name===name);
  vm.createContext(context);
  vm.runInContext(source.slice(node.start,node.end),context);
  return context[name];
}
function query(result) {
  const chain={then:(yes,no)=>Promise.resolve(result).then(yes,no)};
  for(const key of ['select','eq','order','maybeSingle','single','update'])chain[key]=()=>chain;
  return chain;
}
test('organization errors and missing IDs never resurrect directory examples or select a different tenant',async()=>{
  const context={supabase:{from:()=>query({data:null,error:null})},isRealDatabaseId:()=>true};
  const byId=load('src/lib/api/platform.js','fetchOrganizationById',context);
  assert.equal(await byId('missing-id'),null);
  const all=load('src/lib/api/platform.js','fetchAllOrganizations',context);
  assert.equal((await all()).length,0);
  context.supabase.from=()=>query({data:null,error:new Error('Denied')});
  await assert.rejects(all(),/Denied/);
  await assert.rejects(byId('missing-id'),/Denied/);
});
test('certificate lists ignore forged browser caches on empty results and failures; issuance/revocation require persistence',async()=>{
  const context={supabase:{from:()=>query({data:[],error:null}),rpc:async()=>({error:new Error('Save denied')})},localStorage:{getItem:()=>assert.fail('No cached certificates may be trusted')}};
  const list=load('src/lib/api/certificates.js','fetchCertificates',context);
  assert.equal((await list({userId:'member'})).length,0);
  context.supabase.from=()=>query({data:null,error:new Error('Denied')});
  await assert.rejects(list({userId:'member'}),/Denied/);
  const issue=load('src/lib/api/certificates.js','issueCertificate',context);
  await assert.rejects(issue({userId:'member',organizationId:'tenant'}),/Save denied/);
  const revoke=load('src/lib/api/certificates.js','revokeCertificate',context);
  await assert.rejects(revoke('certificate','Reason'),/Denied/);
});
