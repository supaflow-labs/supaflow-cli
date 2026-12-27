import { Readable } from 'node:stream';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerMetricCommands } from '../src/commands/metrics.js';
import { runModelTool } from '../src/lib/modelAuthoring.js';

vi.mock('../src/lib/middleware.js', () => ({
  withAuth: (handler: (ctx: object) => Promise<void>) => () =>
    handler({ workspaceId: 'workspace' }),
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
      options: { description: 'Total café sales' },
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
      undefined,
      'workspace',
      'models_prepare_draft',
      input,
    );
  } finally {
    stdin.mockRestore();
  }
});
