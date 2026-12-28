import { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), insert: vi.fn(), update: vi.fn() }));
vi.mock('../src/lib/middleware.js', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<void>) =>
    async (...args: unknown[]) => {
      await handler(
        {
          supabase: mocks,
          workspaceId: 'workspace-1',
          conn: {
            bearerToken: `test.${Buffer.from('{"sub":"test-user"}').toString('base64url')}.test`,
          },
          outputOptions: { json: true },
        },
        ...args.slice(0, -1),
      );
    },
}));

import { registerPipelinesCommands } from '../src/commands/pipelines.js';
import { applyConfigPatch, buildSupaflowArgv } from '../src/mcp/server.js';

let directory: string;
let configPath: string;
let objectsPath: string;
let capabilities: Record<string, unknown> | null;
let currentConfig: Record<string, unknown>;
let destinationError: boolean;
let conflictingConnectorType: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'supaflow-keyless-policy-'));
  configPath = path.join(directory, 'config.json');
  objectsPath = path.join(directory, 'objects.json');
  fs.writeFileSync(
    objectsPath,
    JSON.stringify([{ fully_qualified_name: 'public.events', selected: true, fields: null }]),
  );
  capabilities = { supports_row_hash_merge: { supported: true } };
  currentConfig = {
    keyless_object_handling: 'ROW_HASH',
    load_mode: 'APPEND',
    custom_backend_field: 'preserve',
  };
  destinationError = false;
  conflictingConnectorType = undefined;
  mocks.from.mockImplementation((table: string) => {
    const filters: Record<string, unknown> = {};
    const query = {
      select: vi.fn(() => query),
      eq: vi.fn((key: string, value: unknown) => {
        filters[key] = value;
        return query;
      }),
      neq: vi.fn(() => query),
      insert: mocks.insert.mockImplementation(() => query),
      update: mocks.update.mockImplementation(() => query),
      single: vi.fn(async () => {
        if (table === 'datasources_with_access') {
          if (filters.id === 'destination-1' && destinationError)
            return { data: null, error: { message: 'unavailable' } };
          return {
            data: {
              id: filters.id ?? 'source-1',
              name: 'Fixture',
              api_name: 'fixture',
              state: 'active',
              connector_type: 'MYSQL',
              connector_version_capabilities_config: capabilities,
            },
            error: null,
          };
        }
        if (table === 'projects')
          return {
            data: { id: 'project-1', name: 'Project', warehouse_datasource_id: 'destination-1' },
            error: null,
          };
        if (table === 'pipelines_and_datasources')
          return {
            data: {
              pipeline_id: 'pipeline-1',
              source_datasource_id: 'source-1',
              pipeline_configs: currentConfig,
              destination_datasource_id: 'destination-1',
            },
            error: null,
          };
        if (table === 'pipelines') return { data: { id: 'pipeline-1' }, error: null };
        throw new Error(`Unexpected table: ${table}`);
      }),
      maybeSingle: vi.fn(async () => ({ data: { id: 'pipeline-1' }, error: null })),
    };
    return query;
  });
  mocks.rpc.mockImplementation(async (name: string, params?: Record<string, unknown>) => {
    if (name === 'get_and_reserve_schema_prefix') {
      const prefix = params?.p_requested_prefix;
      const data = conflictingConnectorType && !params?.p_confirm_cross_type
        ? { prefix, requires_confirmation: true, conflicting_connector_type: conflictingConnectorType }
        : { prefix, reservation_id: 'reservation-1' };
      return { data, error: null };
    }
    if (name === 'release_reserved_schema_prefix') return { data: null, error: null };
    if (name === 'get_active_pipeline_version') return { data: [{ id: 'version-1' }], error: null };
    if (name === 'get_pipeline_object_fields' || name === 'get_pipeline_metadata_mappings_keyset') {
      const catalog = [
        { fully_qualified_source_object_name: 'public.events',
          source_metadata: { skipped_reason: 'MISSING_CURSOR', fields: [{ name: 'id' }, { name: ' Email ' }] },
          selected_source_metadata: { selected: true, fields: [{ name: 'old_name', selected: true }] } },
        { fully_qualified_source_object_name: 'public.blocked', source_metadata: { skipped_reason: 'UNSUPPORTED_TYPE' } },
        { fully_qualified_source_object_name: 'public.removed', merged_metadata: { deleted: true },
          selected_source_metadata: { selected: true } },
      ];
      const data = params?.p_after_fully_qualified_name ? [] : catalog.filter(row =>
        name !== 'get_pipeline_object_fields' ||
        row.fully_qualified_source_object_name === params?.p_fully_qualified_source_object_name);
      return { data, error: null };
    }
    if (name === 'save_pipeline_metadata_mappings')
      return {
        data: [
          {
            processed_count: (params?.p_mappings as unknown[]).length,
            inserted_count: (params?.p_mappings as unknown[]).length,
            updated_count: 0,
            snapshotted_count: 0,
            error_count: 0,
            error_messages: [],
          },
        ],
        error: null,
      };
    throw new Error(`Unexpected RPC: ${name}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function run(
  action: 'create' | 'edit',
  config: Record<string, unknown>,
  viaMcp = false,
  confirmSchemaReuse = false,
) {
  fs.writeFileSync(configPath, JSON.stringify(config));
  const args =
    action === 'create'
      ? {
          name: 'Policy test',
          source: 'source',
          project: 'project',
          config_file: configPath,
          objects_file: objectsPath,
          confirm_schema_reuse: confirmSchemaReuse,
        }
      : { identifier: 'pipeline', config_file: configPath };
  const argv = viaMcp
    ? buildSupaflowArgv(`pipelines_${action}`, args)
    : action === 'create'
      ? [
          'pipelines',
          'create',
          '--name',
          'Policy test',
          '--source',
          'source',
          '--project',
          'project',
          '--config',
          configPath,
          '--objects',
          objectsPath,
          ...(confirmSchemaReuse ? ['--confirm-schema-reuse'] : []),
        ]
      : ['pipelines', 'edit', 'pipeline', '--config', configPath];
  const program = new Command().exitOverride().option('--json');
  registerPipelinesCommands(program);
  await program.parseAsync(['node', 'test', ...argv]);
}

describe('pipeline config input', () => {
  it.each(['create', 'edit'] as const)('blocks invalid %s overrides on both CLI and MCP before writing', async action => {
    for (const patch of [
      { load_mod: 'APPEND' }, { load_mode: 'APEND' }, { perform_hard_deletes: 'false' },
      { upload_error_files_to_control_plane: 'true' }, { ingestion_parallelism: 1.5 },
      { checksum_threshold_percent: '2' }, { pipeline_prefix: 0 }, { is_custom_prefix: 1 },
      { file_format: 'CSV' }, { namespace_rules: 'unknown' }, { source_config: [] },
      { file_format: { type: 'CSV', skip_header: 'oops' } },
      { file_format: { type: 'CSV', skip_hedaer: 1 } },
      { file_format: { type: 'JSON', skip_header: 1 } },
    ]) {
      for (const viaMcp of [false, true]) {
        await expect(run(action, patch, viaMcp)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      }
      expect(() => applyConfigPatch(currentConfig, patch)).toThrow();
    }
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalledWith('get_and_reserve_schema_prefix', expect.anything());
  });
});

describe('pipeline object availability at save time', () => {
  const blocked = { fully_qualified_name: 'public.blocked', selected: true };
  const valid = { fully_qualified_name: 'public.events', selected: true };
  const removed = { fully_qualified_name: 'public.removed', selected: true };

  async function select(objects: typeof valid[], viaMcp = false) {
    fs.writeFileSync(objectsPath, JSON.stringify(objects));
    const program = new Command().exitOverride().option('--json');
    registerPipelinesCommands(program);
    const argv = viaMcp
      ? buildSupaflowArgv('pipelines_schema_select', { identifier: 'existing', from_file: objectsPath })
      : ['pipelines', 'schema', 'select', 'existing', '--from', objectsPath];
    await program.parseAsync(['node', 'test', ...argv]);
  }

  it.each([false, true])('rejects malformed field selections before create or save (MCP=%s)', async viaMcp => {
    for (const fields of [{ name: 'id', selected: true }, [{ name: 'id', selected: 'false' }]]) {
      const input = [{ ...valid, fields }];
      await expect(select(input, viaMcp)).rejects.toThrow(/fields/i);
      await expect(run('create', {}, viaMcp)).rejects.toThrow(/fields/i);
    }
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.anything());
    expect(mocks.rpc).not.toHaveBeenCalledWith('get_and_reserve_schema_prefix', expect.anything());
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it.each([false, true])('checks exact current field names before create and save (MCP=%s)', async viaMcp => {
    for (const name of ['ID', 'id ', 'old_name']) {
      const input = [{ ...valid, fields: [{ name, selected: true }] }];
      await expect(select(input, viaMcp)).rejects.toThrow(/Unknown field.*public.events/);
      await expect(run('create', {}, viaMcp)).rejects.toThrow(/Unknown field.*public.events/);
    }
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.anything());
    expect(mocks.rpc).not.toHaveBeenCalledWith('get_and_reserve_schema_prefix', expect.anything());
    expect(mocks.insert).not.toHaveBeenCalled();

    const exact = [{ ...valid, fields: [{ name: ' Email ', selected: true }] }];
    await select(exact, viaMcp);
    expect(mocks.rpc).toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.objectContaining({
      p_mappings: exact,
    }));
  });

  it('checks only explicit fields on sparse keyset pages before saving any mappings', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map(fully_qualified_source_object_name => ({
      fully_qualified_source_object_name, source_metadata: { fields: [{ name: 'id' }] },
    }));
    mocks.rpc.mockResolvedValueOnce({ data: rows, error: null })
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: rows.slice(1, 3), error: null })
      .mockResolvedValueOnce({ data: rows.slice(4), error: null });
    const mapping = (fully_qualified_name: string, name: string) => ({
      fully_qualified_name, selected: true, fields: [{ name, selected: true }],
    });
    const inputs = [
      mapping('e', 'idd'), { fully_qualified_name: 'a', selected: true, fields: null }, mapping('c', 'id'),
      { fully_qualified_name: 'd', selected: true, fields: [] }, mapping('b', 'id'),
    ];
    await expect(select(inputs)).rejects.toThrow('Unknown field "idd" on e');
    expect(mocks.rpc.mock.calls.map(([method, args]) => [
      method, args.p_include_fields, args.p_after_fully_qualified_name, args.p_limit,
    ])).toEqual([
      ['get_pipeline_metadata_mappings_keyset', false, null, 500],
      ['get_pipeline_metadata_mappings_keyset', false, 'e', 500],
      ['get_pipeline_metadata_mappings_keyset', true, 'a', 2],
      ['get_pipeline_metadata_mappings_keyset', true, 'd', 1],
    ]);
  });

  it('fails closed when the requested object has moved out of its expected page', async () => {
    const rows = ['a', 'b', 'c'].map(fully_qualified_source_object_name => ({
      fully_qualified_source_object_name, source_metadata: { fields: [{ name: 'id' }] },
    }));
    mocks.rpc.mockResolvedValueOnce({ data: rows, error: null })
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [rows[2]], error: null });
    const inputs = [
      { fully_qualified_name: 'a', selected: true },
      { fully_qualified_name: 'b', selected: true, fields: [{ name: 'id', selected: true }] },
    ];
    await expect(select(inputs)).rejects.toThrow('Cannot verify fields for b');
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.anything());
  });

  it.each([false, true])('rechecks a supplied selection before reserving or creating (MCP=%s)', async viaMcp => {
    fs.writeFileSync(objectsPath, JSON.stringify([{ ...blocked, deleted: false, skipped_reason: null }]));
    await expect(run('create', {}, viaMcp)).rejects.toThrow('public.blocked');
    expect(mocks.rpc).toHaveBeenCalledWith('get_pipeline_object_fields', expect.objectContaining({
      p_pipeline_id: null, p_datasource_id: 'source-1', p_deleted_object_mode: 'EXCLUDE',
    }));
    expect(mocks.rpc).not.toHaveBeenCalledWith('get_and_reserve_schema_prefix', expect.anything());
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('rejects the complete batch before saving any blocked or unknown selections', async () => {
    await expect(select([valid, blocked])).rejects.toThrow('public.blocked');
    await expect(select([{ fully_qualified_name: 'public.unknown', selected: true }])).rejects.toThrow('public.unknown');
    expect(mocks.rpc).not.toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.anything());
  });

  it('keeps existing unavailable selections and permits explicit removal', async () => {
    await select([valid, removed]);
    expect(mocks.rpc).toHaveBeenCalledWith('save_pipeline_metadata_mappings', expect.objectContaining({
      p_mappings: [valid, removed],
    }));
    mocks.rpc.mockClear();
    const deselected = [{ ...removed, selected: false, fields: [{ name: 'stale', selected: false }] }];
    await select(deselected);
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual(['save_pipeline_metadata_mappings']);
  });
});

describe('destination prefix reservation before pipeline create', () => {
  it.each([false, true])('requires cross-type confirmation before inserting (MCP=%s)', async (viaMcp) => {
    conflictingConnectorType = 'ZENDESK';
    await expect(run('create', { pipeline_prefix: 'zendesk' }, viaMcp)).rejects.toThrow('ZENDESK');
    expect(mocks.insert).not.toHaveBeenCalled();
    await run('create', { pipeline_prefix: 'zendesk' }, viaMcp, true);
    expect(mocks.rpc).toHaveBeenCalledWith('get_and_reserve_schema_prefix', expect.objectContaining({
      p_workspace_id: 'workspace-1',
      p_source_datasource_id: 'source-1',
      p_destination_id: 'destination-1',
      p_requested_prefix: 'zendesk',
      p_confirm_cross_type: true,
    }));
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });
});

describe('keyless policy command persistence', () => {
  it.each([undefined, null, 'UUID', 'ROW_HASH'])(
    'creates with %s through CLI and MCP arguments',
    async (policy) => {
      for (const viaMcp of [false, true]) {
        const config = { keyless_object_handling: policy, load_mode: 'APPEND' };
        await run(
          'create',
          viaMcp ? applyConfigPatch({}, config) : config,
          viaMcp,
        );
        expect(mocks.insert).toHaveBeenLastCalledWith(
          expect.objectContaining({
            configs: expect.objectContaining({
              keyless_object_handling: policy ?? 'UUID',
              load_mode: 'APPEND',
            }),
          }),
        );
      }
    },
  );

  it('defaults an ordinary create without the field to UUID', async () => {
    await run('create', {});
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        configs: expect.objectContaining({ keyless_object_handling: 'UUID' }),
      }),
    );
  });

  it.each(['create', 'edit'] as const)(
    '%s rejects invalid and unsupported policies before writing',
    async (action) => {
      for (const policy of ['APPEND', false, '', 'ROW_HASH']) {
        capabilities = { supports_row_hash_merge: { supported: false } };
        await expect(run(action, { keyless_object_handling: policy })).rejects.toMatchObject({
          code: 'INVALID_INPUT',
        });
        expect(mocks.insert).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
      }
    },
  );

  it.each([null, 'UUID', 'ROW_HASH'])(
    'edits %s through CLI and MCP without replacing other config or creating a job',
    async (policy) => {
      for (const viaMcp of [false, true]) {
        await run('edit', { keyless_object_handling: policy }, viaMcp);
        expect(mocks.update).toHaveBeenLastCalledWith(
          expect.objectContaining({
            configs: { ...currentConfig, keyless_object_handling: policy ?? 'UUID' },
          }),
        );
        expect(mocks.rpc).not.toHaveBeenCalled();
      }
    },
  );

  it('preserves an omitted policy on unrelated edits without fetching capabilities', async () => {
    await run('edit', { error_handling: 'STRICT' });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ configs: { ...currentConfig, error_handling: 'STRICT' } }),
    );
    expect(mocks.from).not.toHaveBeenCalledWith('datasources_with_access');
  });

  it('rejects a hash-policy edit if destination capabilities cannot be read', async () => {
    destinationError = true;
    await expect(run('edit', { keyless_object_handling: 'ROW_HASH' })).rejects.toMatchObject({
      code: 'API_ERROR',
    });
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
