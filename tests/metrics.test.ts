import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runMetricTool } from '../src/lib/publishedMetrics';
import { buildSupaflowArgv } from '../src/mcp/server';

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
