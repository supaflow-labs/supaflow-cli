import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runModelTool } from '../src/lib/modelAuthoring';
import { runMetricTool } from '../src/lib/publishedMetrics';
import { buildSupaflowArgv, listToolDefinitions } from '../src/mcp/server';
import hostedDestructive from './fixtures/hosted-destructive-tools.json';
import semanticHints from './fixtures/semantic-tool-hints.json';

const id = '12345678-1234-4123-8123-123456789012';
const ready = { job_id:id, mode:'metric_query', status:'completed', attempt_id:'a', datasource:'d',
  path:'logs/tenants/t/workspaces/w/projects/p/jobs/' + id + '/transformations/a/query.json',
  expires_at:new Date(Date.now()+60000).toISOString() };
function fixture(data: unknown, governance = 'governed') {
  const rpc = vi.fn().mockResolvedValue({data});
  const download = vi.fn().mockResolvedValue({data:new Blob([JSON.stringify({...ready,governance,
    columns:['amount'],rows:Array.from({length:101},()=>[null]),row_count:101,truncated:true,sql:'private'})])});
  const client = {rpc,storage:{from:()=>({download})}} as unknown as SupabaseClient;
  return {rpc, download, poll: (row_limit?:number)=>runMetricTool(client,'w','query_results',{job_id:id,row_limit})};
}
describe('metric command parity', () => {
  it('matches all hosted model and query hints, including Lake-only exploratory SQL', () => {
    const tools = listToolDefinitions().filter(tool => /^(models?|metrics?|query)_/.test(tool.name));
    expect(tools.map(tool => tool.name).sort()).toEqual([...semanticHints.reads, ...semanticHints.writes].sort());
    for (const { name, annotations } of tools) {
      const read = semanticHints.reads.includes(name);
      expect(annotations, name).toEqual({
        readOnlyHint: read,
        idempotentHint: read,
        destructiveHint: hostedDestructive.includes(name),
        openWorldHint: semanticHints.external.includes(name),
      });
    }
  });

  it.each([
    { op: 'eq', value: [1] },
    { op: 'eq', value: 9007199254740992 },
    { op: 'in', value: 1 },
    { op: 'in', value: [1, 1] },
    { op: 'in', value: [1, '2'] },
    { op: 'gte', value: 'not-a-date' },
    { op: 'lt', value: false },
  ])('rejects malformed filters in the stdio schema and CLI before submission %j', async filter => {
    const input = { model: 'sales', metric: 'paid', filters: [{ field: 'orders.id', ...filter }] };
    expect(() => buildSupaflowArgv('metric_query', input)).toThrow();
    const rpc = vi.fn();
    await expect(runMetricTool({ rpc } as unknown as SupabaseClient, 'w', 'metric_query', input))
      .rejects.toThrow('INVALID_FILTER');
    expect(rpc).not.toHaveBeenCalled();
  });
  it('accepts typed lists and temporal ranges on both paths without coercion', async () => {
    const input = { model: 'sales', metric: 'paid', date: 'closed', period: ['2026-01-01','2026-02-01'], filters: [
      { field: 'company', op: 'eq', value: '9007199254740993' },
      { field: 'amount', op: 'gt', value: 50000.5 },
      { field: 'amount', op: 'lte', value: 90000 },
      { field: 'stage', op: 'ne', value: 'trial' },
      { field: 'x.name', op: 'in', value: ['1', '2'] },
      { field: 'x.active', op: 'in', value: [false, true] },
      { field: 'x.number', op: 'in', value: [0, 1] },
      { field: 'x.day', op: 'gte', value: '2026-12-01' },
      { field: 'x.day', op: 'lt', value: '2026-12-02T00:00Z' },
    ] };
    expect(buildSupaflowArgv('metric_query',input)).toEqual(['metric','query','--stdin','--json']);
    const rpc = vi.fn().mockResolvedValue({data: id});
    await runMetricTool({ rpc } as unknown as SupabaseClient, 'w', 'metric_query', input);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('create_query_job', {
      p_workspace_id: 'w', p_command: 'metric_query', p_args: input,
    });
  });
  it('keeps the workspace and raw SQL out of stdio argv', () => {
    expect(buildSupaflowArgv('query_execute',{datasource:id,sql:'SELECT 1'})).toEqual(['query','execute','--stdin','--json']);
    expect(() => buildSupaflowArgv('metric_query',{model:'m',metric:'x',draft_revision_id:id})).toThrow();
    expect(() => buildSupaflowArgv('query_results',{job_id:id,workspace_id:id})).toThrow();
    expect(() => buildSupaflowArgv('query_results',{job_id:id,row_limit:1001})).toThrow();
  });
  it('distinguishes worker truncation, stored rows and nulls', async () => {
    const {poll,rpc} = fixture(ready);
    const reply = await poll();
    expect(reply).toMatchObject({result:{row_count:100,has_more:true,truncated:true}});
    expect(JSON.stringify(reply)).not.toMatch(/private|logs\/tenants/);
    expect(rpc).toHaveBeenCalledWith('published_query_results',{p_job_id:id,p_workspace_id:'w',p_row_limit:100,p_governed_only:false});
    expect(await poll(1000)).toMatchObject({result:{row_count:101,has_more:false,truncated:true,rows:Array.from({length:101},()=>[null])}});
  });
  it('blocks missing, expired, wrong workspace and draft results', async () => {
    await expect(fixture(null).poll()).rejects.toThrow('ACCESS_DENIED');
    const expired = fixture({...ready,expires_at:'2001-01-01'});
    expect(await expired.poll()).toMatchObject({status:'expired'});
    expect(expired.download).not.toHaveBeenCalled();
    expect(await fixture({...ready,path:ready.path.replace('/w/','/other/')}).poll()).toMatchObject({status:'unavailable'});
    expect(await fixture(ready,'draft_validation').poll()).toMatchObject({status:'unavailable'});
  });
});

it.runIf(existsSync('../supaflow-app/src/lib/api/publishedMetrics.ts'))('keeps the bundled reader and tool contract current', () => {
  execFileSync(process.execPath, ['scripts/sync-metrics.mjs', '--check']);
});

it('pages review paths and offers without hiding skipped tables or leaking them into history', async () => {
  const model = 'sales';
  const definition={name:model,format_version:2,binding:{datasource_id:id,catalog:'lake',schema:'sales'},
    source:{timezone:'UTC',currency:'home'},entities:{orders:{table:'orders',fields:{id:{column:'id',type:'id'}},key:['id']}},
    scopes:{orders:{entity:'orders',breakdowns:[],filters:[]}},measures:{count:{entity:'orders',op:'count'}},metrics:{}};
  const offers = Array.from({ length: 23 }, (_, i) => ({
    path: ['metric', 'sales', 'orders', String(i)], name:'count_'+i,metric:{scope:'orders',value:'count',unit:'count',date:null},
  }));
  const generated = {
    status: 'generated', revision_id: 'gen', definition,
    provenance: {
      generation: { metric_offers: offers, declarations: { skipped: ['aaa_large'] } },
      current_review: { suggest: offers.map(o => o.path) },
    },
  };
  const old = '33333333-3333-4333-8333-333333333333';
  const rpc = vi.fn(async (method: string, args: { p_revision_id?: string }) => {
    if (method === 'model_authoring_access') return { data: { editor: true, owner: true, actor: 'editor' } };
    if (method === 'editable_models') return { data: { models: [{ model, draft_id: 'head', generation_id: 'gen' }] } };
    if (method === 'get_semantic_model_revisions') return { data: args.p_revision_id
      ? [{ revision_id: old, definition }]
      : [{ revision_id: 'head', definition }, generated] };
    throw new Error(method);
  });
  const client = { rpc } as unknown as SupabaseClient;
  const read = (extra: Record<string, unknown>) =>
    runModelTool(client, 'w', 'models_get', { datasource: id, model, section: 'review', ...extra });
  const pages = await Promise.all([read({}), read({page: 2}), read({page: 3})]);
  expect(pages.map(p => p.next_page)).toEqual([2, 3, null]);
  expect(pages.flatMap(p => p.metric_offers)).toEqual(offers);
  expect(pages.flatMap(p => (p.review as {suggest: string[][]}).suggest)).toEqual(offers.map(o => o.path));
  for (const page of pages) expect(page).toMatchObject({ skipped: ['aaa_large'], metric_offers_total: 23 });
  const history = await read({ revision_id: old });
  expect(history.review).toBeNull();
  expect(history).not.toHaveProperty('skipped');
  expect(history).not.toHaveProperty('metric_offers');
});

it.each(['models_publish', 'models_revert_draft'] as const)('keeps %s pages bound to the approved revision', async tool => {
  const header = { model: 'sales', draft_id: id, is_default: true, state_version: 1 };
  const definition={name:'sales',format_version:2,binding:{datasource_id:id,catalog:'lake',schema:'sales'},
    source:{timezone:'UTC',currency:'home'},entities:{facts:{table:'facts',fields:{id:{column:'id',type:'id'}},key:['id']}},
    scopes:{facts:{entity:'facts',breakdowns:[],filters:[]}},measures:{count:{entity:'facts',op:'count'}},
    metrics:Object.fromEntries(Array.from({length:180},(_,i)=>['m'+i,{scope:'facts',value:'count',unit:'count',date:null,description:'review'.repeat(100)}]))};
  const rpc = vi.fn(async (method: string) => {
    if (method === 'model_authoring_access') return { data: { actor: 'u', editor: true, owner: true, validate: true } };
    if (method === 'editable_models') return { data: { models: [header] } };
    if (method === 'get_semantic_model_revisions') return { data: [{ revision_id: id, status: 'draft', definition }] };
    if (method === 'semantic_validation') return { data: { ready: true, approval: 'ok', checks: [] } };
    throw new Error('Unexpected write: ' + method);
  });
  const client = { rpc } as unknown as SupabaseClient;
  const input = { datasource: id, model: 'sales', ...(tool === 'models_revert_draft' && { action: 'discard' }) };
  const review = (extra = {}) => runModelTool(client, 'w', tool, { ...input, ...extra });
  let page = await review();
  expect(page.next_cursor).toBeTruthy();
  const next = { preview_cursor: page.next_cursor };
  expect(buildSupaflowArgv(tool, { ...input, ...next })).toContain('--stdin');
  let metrics = 0;
  for (let n = 0; n < 10; n++) {
    metrics += (page.items as {section:string}[]).filter(item => item.section.endsWith('.metrics')).length;
    if (page.next_cursor === null) break;
    expect(page).not.toHaveProperty('approval');
    page = await review({ preview_cursor: page.next_cursor });
  }
  expect(metrics).toBe(180);
  expect(page.approval).toMatch(/^[a-f0-9]{64}$/);
  header.state_version++;
  await expect(review(next)).rejects.toThrow('REVIEW_CHANGED');
  await expect(review({ confirm: true, approval: page.approval })).rejects.toThrow('REVIEW_CHANGED');
});

it.each(['','closed','owner.name','owner.users.team.name','filtered'])('stdio and CLI reuse won_bookings for %s', async variant=>{
  const group=variant==='filtered'?'owner.name':variant;
  const input={model:'sales',revision:'published',metric:'won_bookings',
    dimensions:group==='closed'?[{field:'closed',grain:'month'}]:group?[group]:[],
    ...(variant==='filtered'?{filters:[{field:'pipeline',op:'eq',value:'Direct'}],date:'closed',period:['2026-03-01','2026-04-01']}:{})};
  expect(buildSupaflowArgv('metric_query',input)).toEqual(['metric','query','--stdin','--json']);
  const rpc=vi.fn().mockResolvedValue({data:id});
  await runMetricTool({rpc} as unknown as SupabaseClient,'w','metric_query',input);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith('create_query_job',{p_workspace_id:'w',p_command:'metric_query',p_args:input});
});
