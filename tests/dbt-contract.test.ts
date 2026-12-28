import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbtInterfaces } from '../src/lib/dbtOperations.js';
import { afterEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { formatDbtResult, registerDbtCommands, requestDbt } from '../src/commands/dbt.js';
import { listToolDefinitions, buildSupaflowArgv, getToolSpec } from '../src/mcp/server.js';
import type { AuthContext } from '../src/lib/middleware.js';

vi.mock('../src/lib/middleware.js', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<void>) =>
    (...args: unknown[]) =>
      handler(
        {
          workspaceId: 'workspace',
          conn: { bearerToken: 'test-placeholder' },
          outputOptions: { json: true },
        },
        ...args.slice(0, -1),
      ),
}));

const fixtureId = '11111111-1111-4111-8111-111111111111';
const contractPath =
  process.env.SUPAFLOW_HOSTED_TOOLS_CONTRACT ??
  new URL('../../supaflow-ai-plugins/contracts/hosted-tools.json', import.meta.url);
// Standalone offline clones can run the CLI suite without the separate plugin repository.
// In CI the checkout is mandatory and a missing or unreadable contract fails the test.
const standalone =
  !process.env.CI && !process.env.SUPAFLOW_HOSTED_TOOLS_CONTRACT && !existsSync(contractPath);
it.skipIf(standalone)(
  'advertises the same dbt operations and required inputs as hosted MCP',
  () => {
    const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
    const tools = listToolDefinitions().filter((t) => t.name.startsWith('dbt_'));
    expect(tools.map((t) => t.name).sort()).toEqual(
      contract.tools.filter((name: string) => name.startsWith('dbt_')).sort(),
    );
    for (const t of tools) {
      const options = contract.dbtCommandOptionalFields[t.name];
      if (options) {
        expect(Object.keys(t.inputSchema.properties).sort()).toEqual(['project_id', ...options].sort());
        expect(t.annotations.readOnlyHint).toBe(false);
        expect(t.annotations.destructiveHint).toBe(
          ['dbt_compile', 'dbt_seed', 'dbt_run', 'dbt_test', 'dbt_snapshot', 'dbt_build', 'dbt_docs_generate'].includes(t.name),
        );
      }
      // The local CLI session supplies workspace_id for every request.
      expect(['workspace_id', ...t.inputSchema.required].sort()).toEqual(
        [...contract.dbtRequiredFields[t.name]].sort(),
      );
    }
  },
);

for (const tool of ['dbt_git_commit', 'dbt_git_discard']) {
  it.each(['expected_working_blob_sha256', 'expected_head_blob_sha256'])(
    `${tool} requires %s as a hash or explicit null without an Inspector type union`,
    (field) => {
      const schema = listToolDefinitions().find((t) => t.name === tool)!.inputSchema;
      const path = `properties.changes.items.properties.${field}`;
      expect(schema).not.toHaveProperty(`${path}.type`, expect.any(Array));
      expect(schema).toHaveProperty(
        `${path}.anyOf`,
        expect.arrayContaining([expect.objectContaining({ type: 'string' }), { type: 'null' }]),
      );

      const args = {
        project_id: fixtureId,
        status_token: 'reviewed',
        ...(tool === 'dbt_git_commit' && { credential_id: fixtureId, message: 'Update orders' }),
      };
      const change = {
        path: 'models/orders.sql',
        kind: 'upsert',
        expected_working_blob_sha256: 'a'.repeat(64),
        expected_head_blob_sha256: 'b'.repeat(64),
      };
      const missing: Record<string, unknown> = { ...change };
      delete missing[field];
      expect(() => buildSupaflowArgv(tool, { ...args, changes: [missing] })).toThrow(field);
      const invalid = [false, 42, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)];
      for (const value of invalid) {
        const changes = [{ ...change, [field]: value }];
        expect(() => buildSupaflowArgv(tool, { ...args, changes })).toThrow(field);
      }
    },
  );
}

it('publishes the app field limits and routes run results through the plural command', () => {
  const defs = listToolDefinitions();
  const schema = (name: string) => defs.find((t) => t.name === name)!.inputSchema.properties;
  expect(schema('dbt_run').threads).toMatchObject({ minimum: 1, maximum: 32 });
  expect(schema('dbt_files_save').content).toMatchObject({ maxLength: 1048576 });
  expect(schema('dbt_run_results').job_id).toMatchObject({ format: 'uuid' });
  const program = new Command();
  registerDbtCommands(program);
  const runs = program.commands[0].commands.find((cmd) => cmd.name() === 'runs')!;
  expect(runs.commands.map((cmd) => cmd.name()).sort()).toEqual(['list', 'results']);
  expect(buildSupaflowArgv('dbt_run_results', { job_id: fixtureId })).toEqual([
    'dbt',
    'runs',
    'results',
    '--json',
    '--',
    fixtureId,
  ]);
});

afterEach(() => vi.restoreAllMocks());
it.each(['<html>Bad gateway</html>', ''])(
  'reports an unreadable upstream error as a CLI API error',
  async (body) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 502 }));
    const ctx = {
      workspaceId: 'workspace',
      conn: { bearerToken: 'test-placeholder' },
    } as AuthContext;
    await expect(requestDbt(ctx, 'dbt_projects_list', {})).rejects.toMatchObject({
      name: 'CliError',
      code: 'API_ERROR',
      message: expect.stringContaining('502'),
    });
  },
);

it('passes every dbt tool through Commander to the shared API without changing its input', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const fields: Record<string, unknown> = {
    project_id: fixtureId,
    job_id: fixtureId,
    credential_id: fixtureId,
    warehouse_datasource_id: fixtureId,
    content: 'select 1',
    path: '--model.sql',
    changes: [
      {
        path: 'models/x.sql',
        kind: 'upsert',
        expected_working_blob_sha256: '0'.repeat(64),
        expected_head_blob_sha256: null,
      },
      {
        path: 'models/removed.sql',
        kind: 'delete',
        expected_working_blob_sha256: null,
        expected_head_blob_sha256: 'a'.repeat(64),
      },
      {
        path: 'models/modified.sql',
        kind: 'upsert',
        expected_working_blob_sha256: 'a'.repeat(64),
        expected_head_blob_sha256: 'b'.repeat(64),
      },
    ],
    limit: 10,
    offset: 0,
    expected_revision: 2,
    threads: 3,
    full_refresh: true,
    include_logs: true,
    select: ['model_a', 'model_b'],
    exclude: ['tag:slow'],
    command: 'build',
    vars: { value: 'two words' },
    columns: { col: 'description' },
  };
  const dir = mkdtempSync(join(tmpdir(), 'dbt-cli-test-'));
  try {
    const file = join(dir, 'model.sql');
    writeFileSync(file, String(fields.content));
    for (const spec of dbtInterfaces) {
      const input = Object.fromEntries(
        [...spec.required, ...spec.optional].map((key) => [key, fields[key] ?? key]),
      );
      const argv = buildSupaflowArgv(spec.tool, input).map((arg) =>
        arg === '--file=-' ? '--file=' + file : arg,
      );
      const program = new Command().option('--json').exitOverride();
      registerDbtCommands(program);
      await program.parseAsync(argv, { from: 'user' });
      const body = JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
      expect(body, spec.tool).toEqual({
        operation: spec.tool,
        input: { ...input, workspace_id: 'workspace' },
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects the retired execute command', () => {
  const result = spawnSync(process.execPath, ['bin/supaflow.mjs', 'dbt', 'execute', 'project', '--command', 'run'], { encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/unknown command ['"]execute['"]/i);
});

it('consumes exactly one selector per flag before a project ID', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command().exitOverride();
  registerDbtCommands(program);
  await program.parseAsync(
    [
      'dbt',
      'run',
      '--select',
      'a',
      '--select',
      'b',
      '--exclude',
      'slow',
      'project',
    ],
    { from: 'user' },
  );
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).input).toMatchObject({
    project_id: 'project',
    select: ['a', 'b'],
    exclude: ['slow'],
  });
});

it.each([
  ['run', ['p', '--vars', 'sensitive-marker'], '--vars'],
  ['git', ['commit', 'p', '--changes', 'sensitive-marker'], '--changes'],
])('reports an invalid %s flag through the built CLI', (command, args, flag) => {
  const result = spawnSync(process.execPath, ['dist/index.js', '--json', 'dbt', command, ...args], {
    encoding: 'utf8',
    env: { ...process.env, SUPAFLOW_API_KEY: '', SUPAFLOW_APP_URL: 'http://127.0.0.1:1' },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).not.toContain('SyntaxError');
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: 'INVALID_INPUT',
    message: expect.stringContaining(flag),
  });
  expect(result.stdout).not.toContain('sensitive-marker');
});

it('gives each dbt subprocess 90 seconds to outlast the 60-second HTTP request', () => {
  for (const spec of dbtInterfaces) expect(getToolSpec(spec.tool)?.timeoutMs).toBe(90000);
});
it('removes the unshipped singular alias', () => {
  const program = new Command();
  registerDbtCommands(program);
  expect(program.commands[0].commands.find((c) => c.name() === 'runs')?.aliases()).not.toContain(
    'run',
  );
});

it('rejects a nonnumeric limit before sending a request', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = new Command().exitOverride();
  registerDbtCommands(program);
  await expect(
    program.parseAsync(['dbt', 'projects', 'list', '--limit', 'abc'], { from: 'user' }),
  ).rejects.toMatchObject({
    name: 'CliError',
    code: 'INVALID_INPUT',
    message: expect.stringContaining('--limit'),
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('preserves a stale save as a conflict for CLI and stdio callers', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(
    { code: 'CONFLICT', error: 'Re-read the file and retry with the current revision.' }, { status: 409 },
  ));
  const ctx = { workspaceId: 'workspace', conn: { bearerToken: 'test-placeholder' } } as AuthContext;
  await expect(requestDbt(ctx, 'dbt_files_save', {})).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('names an invalid selector in plain language', () => {
  expect(() => buildSupaflowArgv('dbt_run', { project_id: fixtureId, select: 'orders' }))
    .toThrow('select must be an array');
});

it('can poll a job through stdio without loading its response', () => {
  expect(getToolSpec('jobs_status')!.inputSchema.properties).not.toHaveProperty('summary');
  expect(buildSupaflowArgv('jobs_status', { id: fixtureId }))
    .toEqual(['jobs', 'status', fixtureId, '--summary', '--json']);
});

it('renders node failures and run selectors in human-readable tables', () => {
  expect(formatDbtResult({nodes:[{unique_id:'test.demo.orders', status:'fail', failures:1}]}))
    .toMatch(/UNIQUE_ID\s+STATUS\s+FAILURES[\s\S]*test\.demo\.orders\s+fail\s+1/);
  expect(formatDbtResult({jobs:[{job_command:'run', command_args:{select:['orders']}}]}))
    .toContain('orders');
  expect(formatDbtResult({files:[]})).toBe('No files.');
});

it('renders empty warnings and absent run arguments without JSON containers', () => {
  expect(formatDbtResult({ warnings: [] })).toBe('warnings  -');
  expect(formatDbtResult({ jobs: [{ command_args: {} }] }).trimEnd()).toMatch(/-$/);
});
