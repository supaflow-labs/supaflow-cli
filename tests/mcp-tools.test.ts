import { registerDbtCommands } from '../src/commands/dbt.js';
import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import {
  INTENTIONALLY_UNEXPOSED_CLI_COMMANDS,
  MCP_ONLY_TOOL_NAMES,
  TOOLS,
  listToolDefinitions,
  buildSupaflowArgv,
  buildPipelineCreateFromPlanArgv,
  normalizeObjectPreviewLimit,
  applyConfigPatch,
  configSummary,
  applyObjectSelection,
  validatePlanBinding,
  validatePlanWorkspace,
} from '../src/mcp/server.js';
import { registerAgentsCommands } from '../src/commands/agents.js';
import { registerAuthCommands } from '../src/commands/auth.js';
import { registerConnectorsCommands } from '../src/commands/connectors.js';
import { registerDatasourcesCommands } from '../src/commands/datasources.js';
import { registerDocsCommand } from '../src/commands/docs.js';
import { registerEncryptCommand } from '../src/commands/encrypt.js';
import { registerMetricCommands } from '../src/commands/metrics.js';
import { registerJobsCommands } from '../src/commands/jobs.js';
import { registerPipelinesCommands } from '../src/commands/pipelines.js';
import { registerProjectsCommands } from '../src/commands/projects.js';
import { registerSchedulesCommands } from '../src/commands/schedules.js';
import { registerWorkspacesCommands } from '../src/commands/workspaces.js';
import {
  createPipelineConfig,
  generateConfigJson,
  generateCapabilityAwareConfig,
} from '../src/lib/pipeline-config.js';

const fixtureId = '11111111-1111-4111-8111-111111111111';
const defByName = new Map(listToolDefinitions().map((d) => [d.name, d]));

it('validates planned pipeline overrides through the advertised stdio schema', () => {
  const schema = defByName.get('pipelines_create_from_plan')!.inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const valid = (config_patch: unknown) => validate({
    plan_id: 'plan', name: 'orders', confirmed: true, object_selection: { mode: 'all' }, config_patch,
  }).valid;
  expect(valid({ load_mode: 'MERGE', source_config: { nested: [{ enabled: true }] } })).toBe(true);
  expect(valid({ load_mod: 'APPEND' })).toBe(false);
  expect(valid({ load_mode: 'INVALID' })).toBe(false);
  expect(valid({ perform_hard_deletes: 'false' })).toBe(false);
  expect(valid({ namespace_rules: { table_name_rule: { name_template: false } } })).toBe(false);
  expect(valid({ namespace_rules: { schema_name_rule: null } })).toBe(false);
  expect(valid({ namespace_rules: { table_name_rule: { identifier_quote_preference: 'TYPO' } } })).toBe(false);
  expect(valid({ namespace_rules: { table_name_rule: { identifier_quote_preference: 'QUOTE_NEVER' } } })).toBe(true);
});

describe('MCP keyless identity policy', () => {
  it('defaults to UUID and carries explicit policy through prepare, patch, create, and summary', () => {
    const prepared = JSON.parse(
      generateConfigJson(generateCapabilityAwareConfig(null, null, 'MYSQL')),
    );
    expect(configSummary(prepared).keyless_object_handling).toBe('UUID');
    expect(configSummary({}).keyless_object_handling).toBe('UUID');
    for (const policy of ['UUID', 'ROW_HASH']) {
      const patched = applyConfigPatch(prepared, {
        keyless_object_handling: policy,
        load_mode: 'APPEND',
      });
      const persisted = createPipelineConfig(patched);
      expect(configSummary(persisted).keyless_object_handling).toBe(policy);
      expect(persisted.load_mode).toBe('APPEND');
    }
  });

  it.each(['APPEND', 'HASH_AND_MERGE', 'uuid', '', true, 1])(
    'rejects malformed policy %p',
    (value) => {
      expect(() => applyConfigPatch({}, { keyless_object_handling: value })).toThrow(
        'keyless_object_handling',
      );
    },
  );
});

describe('MCP error file storage configuration', () => {
  it('carries the prepared default and explicit plan patches through CLI validation and review', () => {
    const prepared = JSON.parse(
      generateConfigJson(generateCapabilityAwareConfig(null, null, 'MYSQL')),
    );
    expect(configSummary(prepared).upload_error_files_to_control_plane).toBe(false);
    for (const enabled of [true, false]) {
      const patched = applyConfigPatch(prepared, { upload_error_files_to_control_plane: enabled });
      const persisted = createPipelineConfig(patched);
      expect(persisted.upload_error_files_to_control_plane).toBe(enabled);
      expect(configSummary(persisted).upload_error_files_to_control_plane).toBe(enabled);
    }
  });

  it('shows legacy and malformed configurations as off in the review summary', () => {
    expect(configSummary({}).upload_error_files_to_control_plane).toBe(false);
    expect(
      configSummary({ upload_error_files_to_control_plane: 'true' })
        .upload_error_files_to_control_plane,
    ).toBe(false);
  });
});

function cliLeafCommandNames(): string[] {
  const program = new Command();
  registerAuthCommands(program);
  registerWorkspacesCommands(program);
  registerDatasourcesCommands(program);
  registerPipelinesCommands(program);
  registerProjectsCommands(program);
  registerDbtCommands(program);
  registerMetricCommands(program);
  registerJobsCommands(program);
  registerEncryptCommand(program);
  registerConnectorsCommands(program);
  registerSchedulesCommands(program);
  registerDocsCommand(program);
  registerAgentsCommands(program);

  const names = new Set<string>(['mcp']);
  const visit = (command: Command, prefix: string[]) => {
    for (const child of command.commands) {
      const path = [...prefix, child.name()];
      if (child.commands.length > 0) visit(child, path);
      else {
        const name = path.join('_').replaceAll('-', '_');
        // The public MCP name predates the plural CLI command group.
        names.add(name === 'dbt_runs_results' ? 'dbt_run_results' : name);
      }
    }
  };
  visit(program, []);
  return [...names].sort();
}

describe('MCP tool surface', () => {
  it('passes dbt source on stdin and keeps paths separate from Commander options', () => {
    const argv = buildSupaflowArgv('dbt_files_save', {
      project_id: fixtureId,
      path: '--example.sql',
      expected_revision: 2,
      content: 'select 1',
    });
    expect(argv).toEqual([
      'dbt',
      'files',
      'save',
      '--file=-',
      '--expected-revision=2',
      '--json',
      '--',
      fixtureId,
      '--example.sql',
    ]);
  });
  it('exposes 107 unique tools', () => {
    const names = TOOLS.map((t) => t.name);
    expect(TOOLS.length).toBe(107);
    expect(new Set(names).size).toBe(names.length);
  });

  it('matches the generated CLI surface with only classified differences', () => {
    const cliNames = cliLeafCommandNames();
    const mcpNames = TOOLS.map((tool) => tool.name).sort();
    const missingFromMcp = cliNames.filter((name) => !mcpNames.includes(name));
    const mcpOnly = mcpNames.filter((name) => !cliNames.includes(name));

    expect(missingFromMcp).toEqual([...INTENTIONALLY_UNEXPOSED_CLI_COMMANDS]);
    expect(mcpOnly).toEqual([...MCP_ONLY_TOOL_NAMES].sort());
  });

  it('closes every input schema', () => {
    expect(
      listToolDefinitions().every(
        (t) => t.inputSchema && (t.inputSchema as any).additionalProperties === false,
      ),
    ).toBe(true);
  });

  it('documents live offsets and exposes immutable ordering for complete scans', () => {
    const datasources = TOOLS.find((tool) => tool.name === 'datasources_list')!;
    const pipelines = TOOLS.find((tool) => tool.name === 'pipelines_list')!;
    const jobs = TOOLS.find((tool) => tool.name === 'jobs_list')!;

    expect(datasources.description).toMatch(/fresh live view/i);
    expect(pipelines.description).toMatch(/fresh live view/i);
    expect(jobs.description).toMatch(/fresh live view/i);
    expect((datasources.inputSchema as any).properties.sort).toMatchObject({
      enum: ['updated_at', 'id'],
      default: 'updated_at',
    });
    expect((datasources.inputSchema as any).properties.after_id.description).toMatch(
      /immutable.*cursor/i,
    );
    expect((pipelines.inputSchema as any).properties.after_id.description).toMatch(
      /immutable.*cursor/i,
    );
    expect((pipelines.inputSchema as any).properties.sort.description).toMatch(/id.*cursor/i);
  });
});

describe('annotations', () => {
  it('marks reads read-only and deletes destructive', () => {
    expect(defByName.get('auth_status')!.annotations.readOnlyHint).toBe(true);
    expect(defByName.get('pipelines_prepare_create')!.annotations.readOnlyHint).toBe(false);
    expect(defByName.get('pipelines_create_from_plan')!.annotations.readOnlyHint).toBe(false);
    expect(defByName.get('datasources_get')!.annotations.readOnlyHint).toBe(false);
    expect(defByName.get('datasources_catalog')!.annotations.readOnlyHint).toBe(false);
    expect(defByName.get('pipelines_create')!.annotations.readOnlyHint).toBe(false);
    expect(defByName.get('docs')!.annotations.readOnlyHint).toBe(false);
    // Derive from the table so a new destructive tool cannot escape the
    // contract: destructiveHint annotation AND the explicit
    // workflow-confirmation wording in the description.
    const destructive = TOOLS.filter((t) => t.destructive === true);
    const destructiveNames = destructive.map((t) => t.name);
    expect(destructiveNames).toEqual(
      expect.arrayContaining([
        'pipelines_delete',
        'pipelines_schema_select',
        'pipelines_sync',
        'datasources_delete',
        'datasources_reset_catalog',
        'schedules_delete',
        'projects_delete',
        'jobs_cancel',
        'agent_remove',
        'agent_upgrade',
      ]),
    );
    for (const t of destructive) {
      expect(defByName.get(t.name)!.annotations.destructiveHint).toBe(true);
      expect(t.description).toMatch(/explicit user confirmation/i);
    }
  });

  it('gives the guided tools output schemas', () => {
    expect(defByName.get('pipelines_prepare_create')!.outputSchema).toBeTruthy();
    expect(defByName.get('pipelines_create_from_plan')!.outputSchema).toBeTruthy();
  });
});

describe('guided defaults + delete safety wording', () => {
  it('defaults the prepare-create object preview to 1000', () => {
    const schema = defByName.get('pipelines_prepare_create')!.inputSchema as any;
    expect(schema.properties.object_preview_limit.default).toBe(1000);
  });

  it('requires skill-side confirmation in every destructive delete description (not the MCP prompt)', () => {
    for (const name of [
      'pipelines_delete',
      'datasources_delete',
      'projects_delete',
      'schedules_delete',
    ]) {
      const desc = TOOLS.find((t) => t.name === name)!.description;
      expect(/skill must get explicit user confirmation before this tool call/i.test(desc)).toBe(
        true,
      );
      expect(/MCP approval prompt is the confirmation/i.test(desc)).toBe(false);
    }
  });

  it('documents the reversible agent-upgrade contract', () => {
    const tool = TOOLS.find((t) => t.name === 'agent_upgrade')!;
    expect(tool.destructive).toBe(true);
    expect(tool.description).toMatch(
      /restoration of the previous immutable image is attempted on failure/i,
    );
    expect((tool.inputSchema as any).properties.api_url.description).toMatch(
      /required.*no SUPAFLOW_API_URL/i,
    );
  });
});

describe('argv mapping', () => {
  // Assert the token array directly (tokens like "Test create" contain spaces, so a joined string is ambiguous).
  it('builds exact argv for representative tools', () => {
    expect(
      buildSupaflowArgv('datasources_get', { identifier: 'pg', output_file: '/tmp/pg.env' }),
    ).toEqual(['datasources', 'get', 'pg', '--output', '/tmp/pg.env', '--json']);
    expect(
      buildSupaflowArgv('datasources_catalog', {
        identifier: 'pg',
        output_file: '/tmp/objects.json',
        refresh: true,
        with_fields: true,
      }),
    ).toEqual([
      'datasources',
      'catalog',
      'pg',
      '--output',
      '/tmp/objects.json',
      '--refresh',
      '--with-fields',
      '--json',
    ]);
    expect(buildSupaflowArgv('datasources_reset_catalog', { identifier: 'pg' })).toEqual([
      'datasources',
      'reset-catalog',
      'pg',
      '--yes',
      '--json',
    ]);
    expect(buildSupaflowArgv('datasources_delete', { identifier: 'pg' })).toEqual([
      'datasources',
      'delete',
      'pg',
      '--yes',
      '--json',
    ]);
    expect(
      buildSupaflowArgv('pipelines_schema_list', {
        identifier: 'orders',
        all: true,
        with_fields: true,
      }),
    ).toEqual(['pipelines', 'schema', 'list', 'orders', '--all', '--with-fields', '--json']);
    expect(buildSupaflowArgv('pipelines_delete', { identifier: 'orders' })).toEqual([
      'pipelines',
      'delete',
      'orders',
      '--yes',
      '--json',
    ]);
    expect(buildSupaflowArgv('projects_delete', { identifier: 'analytics' })).toEqual([
      'projects',
      'delete',
      'analytics',
      '--yes',
      '--json',
    ]);
    expect(buildSupaflowArgv('schedules_delete', { identifier: 'daily-sync' })).toEqual([
      'schedules',
      'delete',
      'daily-sync',
      '--yes',
      '--json',
    ]);
    expect(
      buildSupaflowArgv('pipelines_sync', {
        identifier: 'orders',
        full_resync: true,
        reset_target: true,
      }),
    ).toEqual(['pipelines', 'sync', 'orders', '--full-resync', '--reset-target', '--json']);
    expect(
      buildSupaflowArgv('jobs_cancel', { id: '13cfe303-c67e-4a5b-8f9d-1e2f3a4b5c6d' }),
    ).toEqual(['jobs', 'cancel', '13cfe303-c67e-4a5b-8f9d-1e2f3a4b5c6d', '--json']);
    expect(
      buildSupaflowArgv('docs', {
        topic: 'postgres',
        output_file: '/tmp/postgres-docs.md',
        refresh: true,
      }),
    ).toEqual(['docs', 'postgres', '--output', '/tmp/postgres-docs.md', '--refresh']); // docs omits --json
    expect(buildSupaflowArgv('agent_upgrade', { name: 'edge-agent', pull: false })).toEqual([
      'agent',
      'upgrade',
      '--name',
      'edge-agent',
      '--no-pull',
      '--json',
    ]);
  });

  it('always passes the prepared objects file in guided create', () => {
    expect(
      buildPipelineCreateFromPlanArgv({
        name: 'Orders',
        description: 'Test create',
        source: 'sql_server',
        project: 'postgres_project',
        configFile: '/tmp/config.json',
        objectsFile: '/tmp/objects.json',
      }),
    ).toEqual([
      'pipelines',
      'create',
      '--name',
      'Orders',
      '--source',
      'sql_server',
      '--project',
      'postgres_project',
      '--config',
      '/tmp/config.json',
      '--objects',
      '/tmp/objects.json',
      '--description',
      'Test create',
      '--json',
    ]);
  });
});

describe('preview limit + selection + plan binding', () => {
  it('clamps the preview limit to 1..1000', () => {
    expect(normalizeObjectPreviewLimit(undefined)).toBe(1000);
    expect(normalizeObjectPreviewLimit(618)).toBe(618);
    expect(normalizeObjectPreviewLimit(5000)).toBe(1000);
    expect(normalizeObjectPreviewLimit(0)).toBe(1);
  });

  it('marks a changed pipeline_prefix as custom', () => {
    const patched = applyConfigPatch(
      { pipeline_prefix: 'postgres', ingestion_mode: 'incremental' },
      { pipeline_prefix: 'analytics' },
    );
    expect(patched.pipeline_prefix).toBe('analytics');
    expect(patched.is_custom_prefix).toBe(true);
  });

  it('keeps only included objects and rejects unknown ones', () => {
    const sel = applyObjectSelection(
      [{ fully_qualified_name: 'public.accounts' }, { fully_qualified_name: 'public.orders' }],
      { mode: 'subset', include: ['public.orders', 'public.orders'] },
    );
    expect(sel.objects.map((o: any) => `${o.fully_qualified_name}:${o.selected}`)).toEqual([
      'public.accounts:false',
      'public.orders:true',
    ]);
    expect(sel.selected).toEqual(['public.orders']);
    expect(() =>
      applyObjectSelection([{ fully_qualified_name: 'public.accounts' }], {
        mode: 'subset',
        include: ['public.missing'],
      }),
    ).toThrow();
  });

  it('selects only frontend-available objects in all mode', () => {
    const selection = applyObjectSelection(
      [
        { fully_qualified_name: 'public.accounts', selected: false },
        {
          fully_qualified_name: 'public.unsupported',
          selected: true,
          skipped_reason: 'UNSUPPORTED_TYPE',
        },
        {
          fully_qualified_name: 'public.deleted',
          selected: true,
          deleted: true,
        },
        {
          fully_qualified_name: 'public.fixable',
          selected: false,
          skipped_reason: 'MISSING_CURSOR',
        },
      ],
      { mode: 'all' },
    );

    expect(selection.selected).toEqual(['public.accounts', 'public.fixable']);
    expect(
      selection.objects.map((object: any) => `${object.fully_qualified_name}:${object.selected}`),
    ).toEqual([
      'public.accounts:true',
      'public.unsupported:false',
      'public.deleted:false',
      'public.fixable:true',
    ]);
  });

  it('rejects permanently unavailable objects in subset mode', () => {
    expect(() =>
      applyObjectSelection(
        [
          { fully_qualified_name: 'public.accounts' },
          {
            fully_qualified_name: 'public.unsupported',
            skipped_reason: 'UNSUPPORTED_TYPE',
          },
        ],
        { mode: 'subset', include: ['public.unsupported'] },
      ),
    ).toThrow('Unavailable object(s) in selection: public.unsupported');
  });

  it('enforces workspace/source/project plan binding', () => {
    const plan = {
      workspace: { id: 'ws_1' },
      resolved: { source: { id: 'src_1' }, project: { id: 'proj_1' } },
    };
    expect(
      validatePlanBinding(plan, {
        workspace: { id: 'ws_1' },
        source: { id: 'src_1' },
        project: { id: 'proj_1' },
      }),
    ).toBe(true);
    expect(() => validatePlanWorkspace(plan, { id: 'ws_2' })).toThrow();
    expect(() =>
      validatePlanBinding(
        { schema_version: 1 },
        { workspace: { id: 'ws_1' }, source: { id: 'src_1' }, project: { id: 'proj_1' } },
      ),
    ).toThrow();
  });
});

describe('MCP datasource env files', () => {
  it.each(['init', 'get', 'create', 'edit'])('explains multiline secrets at %s', (action) => {
    const description = defByName.get('datasources_' + action)!.description;
    expect(description).toContain('PEM');
    expect(description).toContain('${VAR}');
    if (action === 'create' || action === 'edit') {
      expect(description).toMatch(/same terminal/i);
      const operation = action === 'edit' ? 'edit <identifier>' : 'create';
      expect(description).toContain(`--workspace <workspace-id> datasources ${operation} --from <file>`);
      const args = { from_file: 'source.env', ...(action === 'edit' && { identifier: 'source' }) };
      expect(() => buildSupaflowArgv('datasources_' + action, { ...args, env: {} })).toThrow();
    }
  });

  it('passes source role through init and create', () => {
    expect(
      buildSupaflowArgv('datasources_init', {
        connector: 'bigquery',
        name: 'source',
        role: 'SOURCE',
      }),
    ).toContain('SOURCE');
    expect(
      buildSupaflowArgv('datasources_create', { from_file: 'source.env', role: 'SOURCE' }),
    ).toEqual(['datasources', 'create', '--from', 'source.env', '--role', 'SOURCE', '--json']);
  });
});

it('passes dbt variables and reviewed Git changes as literal arguments', () => {
  const argv = buildSupaflowArgv('dbt_seed', {
    project_id: fixtureId,
    vars: { label: 'two words' },
    threads: 3,
    full_refresh: true,
  });
  expect(argv).toEqual(
    expect.arrayContaining([
      'seed',
      '--vars={"label":"two words"}',
      '--threads=3',
      '--full-refresh',
    ]),
  );
  const changes = [
    {
      path: 'models/x.sql',
      kind: 'upsert',
      expected_head_blob_sha256: null,
      expected_working_blob_sha256: 'a'.repeat(64),
    },
  ];
  const gitArgs = buildSupaflowArgv('dbt_git_commit', {
    project_id: fixtureId,
    credential_id: fixtureId,
    status_token: 's',
    changes,
    message: '--literal',
  });
  expect(gitArgs).toEqual(
    expect.arrayContaining([
      '--message=--literal',
      '--changes=' + JSON.stringify(changes),
      '--status-token=s',
    ]),
  );
});
