import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerMetricCommands } from '../src/commands/metrics.js';
import { reviewedDefinition } from '../src/lib/modelValidation.js';
import { modelTools } from '../src/lib/modelAuthoring.js';
import { buildSupaflowArgv } from '../src/mcp/server.js';

const target = { datasource: '12345678-1234-4123-8123-123456789012', model: 'sales' };
const rpc = vi.fn().mockResolvedValue({ data: { editor: true, owner: true, actor: 'reviewer' } });
vi.mock('../src/lib/middleware.js', () => ({
  withAuth: (handler: (ctx: object) => Promise<void>) => () =>
    handler({ workspaceId: 'workspace', supabase: { rpc } }),
}));

it.each(['prepare-draft', 'save-draft'])(
  'models %s stops malformed patches before model lookup',
  async (action) => {
    rpc.mockClear();
    const program = new Command().exitOverride();
    registerMetricCommands(program);
    const changes = [{ section: 'metrics', name: 'orders', patch: { description: 123 } }];
    const args = [
      'models',
      action,
      '--datasource',
      target.datasource,
      '--model',
      target.model,
      '--changes',
      JSON.stringify(changes),
    ];
    if (action === 'save-draft') args.push('--approval', 'a'.repeat(64), '--confirm');
    await expect(program.parseAsync(args, { from: 'user' })).rejects.toThrow('INVALID_REQUEST');
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['model_authoring_access']);
  },
);

it.each(['models_prepare_draft', 'models_save_draft'] as const)(
  '%s accepts the same typed patches in CLI and stdio MCP',
  (tool) => {
    const args =
      tool === 'models_save_draft'
        ? { ...target, confirm: true, approval: 'a'.repeat(64) }
        : target;
    const valid = {
      ...args,
      changes: [
        { section: 'metrics', name: 'count', patch: { description: null, extra_filters: [] } },
        {
          section: 'entities',
          name: 'orders',
          patch: { fields: { id:{column:'ID',type:'id'} } },
        },
        { section: 'scopes', name: 'buyer', remove: true },
      ],
    };
    expect(modelTools[tool].inputSchema.parse(valid)).toMatchObject(valid);
    expect(buildSupaflowArgv(tool, valid)).toEqual([
      'models',
      tool.slice(7).replace('_', '-'),
      '--stdin',
      '--json',
    ]);
    for (const change of [
      { section: 'datasets', patch: { fields: [{ name: 'id', precision: '20' }] } },
      { section: 'relationships', patch: { from_columns: 'id' } },
      { section: 'metrics', patch: { description: 100 } },
      { section: 'metrics', patch: { description: { text: 'Count orders' } } },
      { section: 'metrics', patch: { allowed_filtres: [] } },
      { section: 'metrics', patch: { fields: [{ name: 'id' }] } },
      { section: 'metrics', remove: true, patch: { description: null } },
    ]) {
      const invalid = { ...args, changes: [{ ...change, name: 'count' }] };
      expect(modelTools[tool].inputSchema.safeParse(invalid).success).toBe(false);
      expect(() => buildSupaflowArgv(tool, invalid)).toThrow(/Invalid arguments/);
    }
  },
);

it('keeps the imported ANSI column binding during unrelated edits', () => {
  const source = {
    datasource_id: target.datasource,
    catalog: 'warehouse',
    schema: 'sales',
    table: 'orders',
  };
  const expression = {
    sql: 'o_orderkey',
    nonportable_dialects: [{ dialect: 'ANSI_SQL', expression: 'o_orderkey' }],
  };
  const fields = [{ name: 'order_id', expression }];
  const original = {
    format_version: 2,
    name: target.model,
    datasets: [{ name: 'orders', source, fields }],
    metrics: [],
  };
  const edited = { ...structuredClone(original), description: 'Sales summary' };
  expect(reviewedDefinition(edited, original, target.datasource)).toEqual(edited);
  edited.datasets[0].fields[0].expression = {
    nonportable_dialects: [{ expression: 'o_orderkey', dialect: 'ANSI_SQL' }],
    sql: 'o_orderkey',
  };
  expect(reviewedDefinition(edited, original, target.datasource)).toEqual(edited);
  edited.datasets[0].fields[0].expression.nonportable_dialects = [];
  expect(() => reviewedDefinition(edited, original, target.datasource)).toThrow(
    'Conflicting expression dialects',
  );
});

it('exports YAML on stdout, with the portability warning kept separate from the file', async () => {
  const program = new Command().exitOverride().option('--json');
  registerMetricCommands(program);
  const source = { catalog: 'lake', schema: 'sales', table: 'orders', datasource_id: target.datasource };
  const definition = {
    format_version: 2, name: target.model, binding:source, source:{timezone:'UTC',currency:'home'},
    scopes:{},measures:{},metrics:{},entities:{orders:{table:'orders',key:['order_id'],fields:{order_id:{column:'id',type:'id'}}}},
  };
  rpc.mockResolvedValueOnce({ data: { editor: true, owner: false } })
    .mockResolvedValueOnce({ data: { models: [{ model: target.model, publication_id: 'live' }] } })
    .mockResolvedValueOnce({ data: [{ definition, status: 'published', revision_id: 'live' }] });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await program.parseAsync(['models', 'get', '--datasource', target.datasource, '--model',
      target.model, '--section', 'ossie'], { from: 'user' });
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining('sql: id'));
    expect(stdout).toHaveBeenCalledWith(expect.not.stringContaining(target.datasource));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('may ignore'));
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

it('reports a missing Ossie file before calling the server', async () => {
  const program = new Command().exitOverride();
  registerMetricCommands(program);
  rpc.mockClear();
  await expect(program.parseAsync(['models', 'prepare-draft', '--datasource', target.datasource,
    '--model', target.model, '--ossie-file', 'missing-ossie-test-file.yaml'], { from: 'user' }))
    .rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/Ossie file not found/i) });
  expect(rpc).not.toHaveBeenCalled();
});

it.each([
  ['DB.SALES', 'Enter only the schema name, such as SALES, without the database.'],
  [
    'SALES',
    "This model can't check, create or update warehouse views. Use a live Snowflake or Databricks model. If its source tables were recreated, refresh the Catalog and publish the model again.",
  ],
])('explains warehouse preview errors for %s in the CLI', async (schema, message) => {
  rpc.mockClear();
  rpc.mockResolvedValueOnce({ data: { editor: true, owner: true, actor: 'reviewer' } });
  rpc.mockResolvedValueOnce({ data: { models: [{ publication_id: 'live' }] } });
  if (schema === 'SALES') {
    rpc.mockResolvedValueOnce({ error: { message: 'Publication changed. Preview again.' } });
  }
  const program = new Command().exitOverride();
  registerMetricCommands(program);
  const args = [
    'models',
    'publish-to-warehouse',
    '--datasource',
    target.datasource,
    '--model',
    target.model,
    '--schema',
    schema,
  ];
  await expect(program.parseAsync(args, { from: 'user' })).rejects.toThrow(message);
  expect(rpc.mock.calls.filter(([method]) => method === 'native_publication_preview')).toHaveLength(
    schema === 'SALES' ? 1 : 0,
  );
});

it('routes --check-status to the read-only warehouse job', async () => {
  rpc.mockClear();
  rpc.mockResolvedValueOnce({ data: { editor: true, owner: true, actor: 'reviewer' } })
    .mockResolvedValueOnce({ data: { models: [{ publication_id: 'live' }] } })
    .mockResolvedValueOnce({ data: null });
  const program = new Command().exitOverride();
  registerMetricCommands(program);
  await expect(program.parseAsync(['models', 'publish-to-warehouse', '--datasource', target.datasource,
    '--model', target.model, '--schema', 'analytics', '--check-status'], { from: 'user' }))
    .rejects.toThrow('No job was submitted');
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['model_authoring_access', 'editable_models', 'check_native_views']);
});

it.each([['--confirm'], ['--approval', 'a'.repeat(64)]])(
  'explains why --check-status cannot be used with %s',
  async (flag, value) => {
    rpc.mockClear();
    rpc.mockResolvedValueOnce({ data: { editor: true, owner: true, actor: 'reviewer' } })
      .mockResolvedValueOnce({ data: { models: [{ publication_id: 'live' }] } });
    const program = new Command().exitOverride();
    registerMetricCommands(program);
    await expect(program.parseAsync(['models', 'publish-to-warehouse', '--datasource', target.datasource,
      '--model', target.model, '--schema', 'analytics', '--check-status', flag, ...(value ? [value] : [])],
    { from: 'user' })).rejects.toThrow("check_status can't be combined with confirm or approval.");
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['model_authoring_access', 'editable_models']);
  },
);

it('requires a reviewed job and approval for --confirm', async () => {
  rpc.mockClear();
  rpc.mockResolvedValueOnce({ data: { editor: true, owner: true, actor: 'reviewer' } })
    .mockResolvedValueOnce({ data: { models: [{ publication_id: 'live' }] } });
  const program = new Command().exitOverride();
  registerMetricCommands(program);
  await expect(program.parseAsync(['models', 'publish-to-warehouse', '--datasource', target.datasource,
    '--model', target.model, '--schema', 'analytics', '--confirm'], { from: 'user' }))
    .rejects.toThrow('Confirm with the completed review job_id');
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['model_authoring_access', 'editable_models']);
});
