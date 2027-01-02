import { Readable } from 'node:stream';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerMetricCommands } from '../src/commands/metrics.js';
import { runModelTool } from '../src/lib/modelAuthoring.js';

vi.mock('../src/lib/middleware.js', () => ({
  withAuth: (handler: (ctx: object) => Promise<void>) => () =>
    handler({ workspaceId: 'workspace', supabase:{rpc} }),
}));
vi.mock('../src/lib/output.js', () => ({ printOutput: vi.fn(), formatGetJson: vi.fn() }));
vi.mock('../src/lib/modelAuthoring.js', async (load) => ({
  ...(await load<typeof import('../src/lib/modelAuthoring.js')>()),
  runModelTool: vi.fn().mockResolvedValue({}),
}));

it('reads a full review batch across stdin chunks, including split UTF-8', async () => {
  const input = {
    datasource: '12345678-1234-4123-8123-123456789012',
    model: 'sales',
    decisions: Array.from({ length: 200 }, (_, i) => ({
      path: ['metric', 'store', 'orders', String(i)],
      decision: 'accepted',
      description: 'Total café sales',
    })),
  };
  const bytes = Buffer.from(JSON.stringify(input));
  const split = bytes.indexOf('é') + 1;
  const stdin = vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(
      Readable.from([bytes.subarray(0, split), bytes.subarray(split)]) as typeof process.stdin,
    );
  try {
    const program = new Command();
    registerMetricCommands(program);
    await program.parseAsync(['models', 'prepare-draft', '--stdin'], { from: 'user' });
    expect(runModelTool).toHaveBeenCalledWith(
      {rpc},
      'workspace',
      'models_prepare_draft',
      input,
    );
  } finally {
    stdin.mockRestore();
  }
});

const rpc = vi.fn();
it.each(['total','closed','owner.name','owner.users.team.name','filtered'])(
  'parses the same won_bookings request through CLI flags and MCP stdin for %s', async variant=>{
    rpc.mockReset().mockResolvedValue({data:'job'});
    const group=variant==='filtered'?'owner.name':variant;
    const input={model:'sales',revision:'published',metric:'won_bookings',
      dimensions:group==='total'?[]:group==='closed'?[{field:'closed',grain:'month'}]:[group],
      ...(variant==='filtered'?{filters:[{field:'pipeline',op:'eq',value:'Direct'}],date:'closed',period:['2026-03-01','2026-04-01']}:{})};
    const stdin=vi.spyOn(process,'stdin','get').mockReturnValue(Readable.from([Buffer.from(JSON.stringify(input))]) as typeof process.stdin);
    try {
      const flags=Object.entries(input).flatMap(([k,v])=>['--'+k,typeof v==='string'?v:JSON.stringify(v)]);
      for (const args of [flags,['--stdin']]) {
        const program = new Command();
        registerMetricCommands(program);
        await program.parseAsync(['metric','query',...args],{from:'user'});
      }
      expect(rpc).toHaveBeenCalledTimes(2);
      for(const call of rpc.mock.calls) expect(call).toEqual(['create_query_job',{p_workspace_id:'workspace',p_command:'metric_query',p_args:input}]);
    } finally { stdin.mockRestore(); }
  });
