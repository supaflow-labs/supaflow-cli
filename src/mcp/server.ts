// Supaflow stdio MCP server (runs as `supaflow mcp`).
//
// Exposes the Supaflow CLI as mcp__supaflow__* tools by shelling out to the
// bundled CLI entrypoint. Runs on the host with the CLI credentials and selected
// workspace; local plugin packages launch it in Claude Code or local Codex.
// Hosted chat integrations use the separate hosted MCP endpoint.
//
// The TOOLS table mirrors every CLI operation suitable for a local MCP tool.
// An executable parity test derives the CLI leaf-command surface and verifies
// both the deliberate exclusions and the two MCP-only guided pipeline tools.
// Every data/action tool runs with `--json`; `docs` returns markdown.
//
// Deliberately NOT exposed:
//   - auth login   (interactive browser consent belongs to the user; keys must not enter tools)
//   - auth logout  (would clear the host auth this server relies on)
//   - encrypt      (local env-file utility, not a workspace operation)
//   - datasources export-dbt-test-snapshot (internal encrypted dbt E2E artifact)
//   - mcp           (the server cannot recursively expose its own entrypoint)
// Auth is taken from SUPAFLOW_API_KEY/SUPAFLOW_WORKSPACE_ID (this server's env)
// or the host ~/.supaflow/config.json (OAuth or API key). Each child invocation
// rereads credentials; the CLI refreshes OAuth tokens without exposing them to MCP.

import { z } from 'zod';
import { canAuthor, modelTools, type ModelAccess, type ModelTool } from '../lib/modelAuthoring.js';
import { metricTools } from '../lib/publishedMetrics.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { dbtInterfaces, dbtFieldSchema, dbtPositionals, dbtFlag, dbtOptionKind } from '../lib/dbtOperations.js';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  McpServer,
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  inputRequired,
  type ClientCapabilities,
  type Tool,
  type ServerContext,
  type ServerExtension,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { VERSION } from '../version.js';
import { enrollmentQuestion } from '../commands/agents.js';
import { isSchemaObjectUnavailable } from '../lib/schema-availability.js';
import { parseKeylessObjectHandling } from '../lib/pipeline-config.js';
import { CONTRACT_SUITES } from '../lib/connector-toolchain.js';
import { CONNECTOR_AUTHORING_ENABLED } from '../lib/connector-authoring-feature.js';

const execFileP = promisify(execFile);
const SERVER_VERSION = VERSION;
const DEFAULT_PLAN_ROOT =
  process.env.SUPAFLOW_MCP_PLAN_DIR || path.join(os.tmpdir(), 'supaflow-mcp-plans');
const DEFAULT_OBJECT_PREVIEW_LIMIT = 1000;
const MAX_OBJECT_PREVIEW_LIMIT = 1000;

export const INTENTIONALLY_UNEXPOSED_CLI_COMMANDS = [
  'auth_login',
  'auth_logout',
  'connectors_dev_deploy', // Local Docker filesystem operation; no hosted MCP target.
  'connectors_dev_register',
  'connectors_dev_status',
  'connectors_group_register',
  'datasources_export_dbt_test_snapshot',
  'encrypt',
  'mcp',
] as const;

export const MCP_ONLY_TOOL_NAMES = [
  'pipelines_prepare_create',
  'pipelines_create_from_plan',
] as const;

// Re-invoke THIS package's CLI for each tool call (subprocess boundary).
// Bundled, import.meta.url === dist/index.js; the env override keeps tests hermetic.
const CLI_ENTRY = process.env.SUPAFLOW_CLI_ENTRY ?? fileURLToPath(import.meta.url);

// Parent global-flag overrides (--workspace / --api-key / --supabase-url), forwarded to every
// child CLI invocation so tool calls hit the same workspace/identity/backend the server was
// launched with. Set by main(); empty for the default `supaflow mcp` registration.
let CHILD_OVERRIDE_ENV: Record<string, string> = {};
let CHILD_OVERRIDE_ARGV: string[] = [];

// ---- shared types (loose: tool args are validated by inputSchema at the MCP layer) ----
// MCP tools marshal dynamically-typed CLI args / JSON validated by inputSchema at the
// protocol boundary (deep dynamic access), so a single loose bag type is intentional here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type ToolArgs = Json;

interface ToolSpec {
  name: string;
  description: string;
  readOnly?: boolean;
  write?: boolean;
  destructive?: boolean;
  json?: boolean;
  timeoutMs?: number;
  stdinField?: string;
  jsonStdin?: boolean;
  inputSchema?: { type: 'object'; [keyword: string]: unknown };
  outputSchema?: Tool['outputSchema'];
  build?: (args: ToolArgs) => string[];
  handler?: (args: ToolArgs) => Promise<CallToolResult>;
}

// ---- argv builder helpers (keep the table declarative + exact) ----
const S = (v: unknown) => String(v);
function opt(argv: string[], flag: string, val: unknown) {
  if (val !== undefined && val !== null && val !== '') argv.push(flag, S(val));
}
function bool(argv: string[], flag: string, val: unknown) {
  if (val === true) argv.push(flag);
}
function multi(argv: string[], flag: string, vals: unknown) {
  if (Array.isArray(vals)) for (const v of vals) argv.push(flag, S(v));
}

function parseJson(text: string, label: string) {
  try {
    return JSON.parse(text || '{}');
  } catch (err) {
    throw new Error(
      `Failed to parse ${label} JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseCliJson(text: string, label: string) {
  const data = parseJson(text, label);
  if (data && typeof data === 'object' && data.error) {
    const message = data.error.message || JSON.stringify(data.error);
    throw new Error(`${label} failed: ${message}`);
  }
  return data;
}

function ensurePlanRoot() {
  fs.mkdirSync(DEFAULT_PLAN_ROOT, { recursive: true, mode: 0o700 });
}

function assertPlanId(planId: string) {
  if (typeof planId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(planId)) {
    throw new Error('Invalid plan_id.');
  }
}

function planPaths(planId: string) {
  assertPlanId(planId);
  const dir = path.join(DEFAULT_PLAN_ROOT, planId);
  return {
    dir,
    planFile: path.join(dir, 'plan.json'),
    configFile: path.join(dir, 'pipeline-config.json'),
    referenceFile: path.join(dir, 'pipeline-config-reference.txt'),
    objectsFile: path.join(dir, 'pipeline-objects.json'),
    selectedObjectsFile: path.join(dir, 'pipeline-selected-objects.json'),
  };
}

function loadPlan(planId: string) {
  const paths = planPaths(planId);
  if (!fs.existsSync(paths.planFile)) {
    throw new Error(`Pipeline create plan "${planId}" not found or expired.`);
  }
  return { paths, plan: parseJson(fs.readFileSync(paths.planFile, 'utf8'), 'pipeline plan') };
}

export function configSummary(config: Json) {
  return {
    pipeline_prefix: config?.pipeline_prefix,
    ingestion_mode: config?.ingestion_mode,
    load_mode: config?.load_mode,
    keyless_object_handling: parseKeylessObjectHandling(config?.keyless_object_handling),
    schema_evolution_mode: config?.schema_evolution_mode,
    perform_hard_deletes: config?.perform_hard_deletes,
    full_sync_frequency: config?.full_sync_frequency ?? null,
    error_handling: config?.error_handling ?? null,
    upload_error_files_to_control_plane: config?.upload_error_files_to_control_plane === true,
  };
}

function safeDatasourceIdentity(ds: Json) {
  return {
    id: ds?.id || '',
    api_name: ds?.api_name || '',
    name: ds?.name || '',
    state: ds?.state || '',
    connector_name: ds?.connector_name || '',
    connector_type: ds?.connector_type || '',
    workspace_id: ds?.workspace_id || '',
  };
}

function safeProjectIdentity(project: Json) {
  return {
    id: project?.id || '',
    api_name: project?.api_name || '',
    name: project?.name || '',
    state: project?.state || '',
    warehouse_datasource_id: project?.warehouse_datasource_id || '',
    warehouse_name: project?.warehouse_name || '',
    warehouse_connector_name: project?.warehouse_connector_name || '',
  };
}

async function getCurrentWorkspace() {
  const status = parseCliJson(
    await execSupaflowArgv(['auth', 'status', '--json'], 60000),
    'auth status',
  );
  if (status.authenticated !== true) {
    throw new Error(
      'Supaflow CLI is not authenticated. Run supaflow auth login in your own terminal.',
    );
  }
  if (!status.workspace_id) {
    throw new Error(
      'No Supaflow workspace is selected. Run supaflow workspaces select in your own terminal.',
    );
  }
  return {
    id: status.workspace_id,
    name: status.workspace_name || '',
  };
}

async function resolveDatasourceIdentity(identifier: string) {
  const ds = parseCliJson(
    await execSupaflowArgv(['datasources', 'get', identifier, '--json'], 120000),
    'datasources get',
  );
  const identity = safeDatasourceIdentity(ds);
  if (!identity.id) {
    throw new Error(`Datasource "${identifier}" did not resolve to an id.`);
  }
  return identity;
}

async function resolveProjectIdentity(identifier: string) {
  const projects = parseCliJson(
    await execSupaflowArgv(['projects', 'list', '--json'], 120000),
    'projects list',
  );
  const rows = Array.isArray(projects?.data) ? projects.data : [];
  const project = rows.find((p: Json) => p?.id === identifier || p?.api_name === identifier);
  if (!project) {
    throw new Error(`Project "${identifier}" not found in the active workspace.`);
  }
  const identity = safeProjectIdentity(project);
  if (!identity.id) {
    throw new Error(`Project "${identifier}" did not resolve to an id.`);
  }
  if (!identity.warehouse_datasource_id) {
    throw new Error(
      `Project "${identity.name || identifier}" has no destination datasource configured.`,
    );
  }
  return identity;
}

export function normalizeObjectPreviewLimit(value: unknown) {
  const parsed = Number.parseInt(String(value ?? DEFAULT_OBJECT_PREVIEW_LIMIT), 10);
  const limit = Number.isNaN(parsed) ? DEFAULT_OBJECT_PREVIEW_LIMIT : parsed;
  return Math.min(Math.max(limit, 1), MAX_OBJECT_PREVIEW_LIMIT);
}

export function validatePlanBinding(plan: Json, current: Json) {
  const expectedWorkspaceId = plan?.workspace?.id;
  const expectedSourceId = plan?.resolved?.source?.id;
  const expectedProjectId = plan?.resolved?.project?.id;

  if (!expectedWorkspaceId || !expectedSourceId || !expectedProjectId) {
    throw new Error(
      'Prepared pipeline plan is missing workspace/source/project bindings. Re-run pipelines_prepare_create.',
    );
  }
  validatePlanWorkspace(plan, current?.workspace);
  if (current?.source?.id !== expectedSourceId) {
    throw new Error(
      `Source datasource changed since prepare: expected ${expectedSourceId}, got ${current?.source?.id || 'none'}. Re-run pipelines_prepare_create.`,
    );
  }
  if (current?.project?.id !== expectedProjectId) {
    throw new Error(
      `Project changed since prepare: expected ${expectedProjectId}, got ${current?.project?.id || 'none'}. Re-run pipelines_prepare_create.`,
    );
  }
  return true;
}

export function validatePlanWorkspace(plan: Json, currentWorkspace: Json) {
  const expectedWorkspaceId = plan?.workspace?.id;
  if (!expectedWorkspaceId || !plan?.resolved?.source?.id || !plan?.resolved?.project?.id) {
    throw new Error(
      'Prepared pipeline plan is missing workspace/source/project bindings. Re-run pipelines_prepare_create.',
    );
  }
  if (currentWorkspace?.id !== expectedWorkspaceId) {
    throw new Error(
      `Active workspace changed since prepare: expected ${expectedWorkspaceId}, got ${currentWorkspace?.id || 'none'}. Re-run pipelines_prepare_create in the target workspace.`,
    );
  }
  return true;
}

export function applyConfigPatch(baseConfig: Json, patch: Json = {}) {
  const next = { ...(baseConfig || {}) };
  for (const [key, value] of Object.entries(patch || {})) {
    next[key] = value;
  }
  if (
    Object.prototype.hasOwnProperty.call(patch || {}, 'pipeline_prefix') &&
    patch.pipeline_prefix !== baseConfig?.pipeline_prefix
  ) {
    next.is_custom_prefix = true;
  }
  next.keyless_object_handling = parseKeylessObjectHandling(next.keyless_object_handling);
  return next;
}

export function applyObjectSelection(objects: Json[], selection: Json) {
  if (!selection || selection.mode === 'all') {
    return {
      mode: 'all',
      objects: objects.map((object) => ({
        ...object,
        selected: !isSchemaObjectUnavailable(object),
      })),
      selected: availableObjectNames(objects),
      missing: [],
    };
  }

  if (selection.mode !== 'subset') {
    throw new Error('object_selection.mode must be "all" or "subset".');
  }

  const include = Array.isArray(selection.include) ? [...new Set(selection.include)] : [];
  if (include.length === 0) {
    throw new Error('object_selection.include is required when mode is "subset".');
  }

  const objectsByName = new Map(objects.map((object) => [object.fully_qualified_name, object]));
  const missing = include.filter((name) => !objectsByName.has(name));
  if (missing.length > 0) {
    throw new Error(`Unknown object(s) in selection: ${missing.join(', ')}`);
  }

  const unavailable = include.filter((name) => {
    const object = objectsByName.get(name);
    return object ? isSchemaObjectUnavailable(object) : false;
  });
  if (unavailable.length > 0) {
    throw new Error(`Unavailable object(s) in selection: ${unavailable.join(', ')}`);
  }

  const includeSet = new Set(include);
  return {
    mode: 'subset',
    objects: objects.map((o) => ({ ...o, selected: includeSet.has(o.fully_qualified_name) })),
    selected: include,
    missing: [],
  };
}

export function buildPipelineCreateFromPlanArgv({
  name,
  description,
  source,
  project,
  configFile,
  objectsFile,
  confirmSchemaReuse,
}: {
  name: string;
  description?: string;
  source: string;
  project: string;
  configFile: string;
  objectsFile: string;
  confirmSchemaReuse?: boolean;
}) {
  const argv = [
    'pipelines',
    'create',
    '--name',
    name,
    '--source',
    source,
    '--project',
    project,
    '--config',
    configFile,
    '--objects',
    objectsFile,
  ];
  if (description) {
    argv.push('--description', description);
  }
  if (confirmSchemaReuse) argv.push('--confirm-schema-reuse');
  argv.push('--json');
  return argv;
}

function availableObjectNames(objects: Json[]) {
  return objects
    .filter((object) => !isSchemaObjectUnavailable(object))
    .map((o) => o.fully_qualified_name)
    .filter((name) => typeof name === 'string' && name.length > 0);
}

function toolResult(message: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent,
  };
}

const idSchema = (label = 'UUID or api_name') => ({
  type: 'object' as const,
  properties: { identifier: { type: 'string', description: label } },
  required: ['identifier'],
  additionalProperties: false,
});
const jobIdSchema = {
  type: 'object' as const,
  properties: { id: { type: 'string', description: 'Job UUID' } },
  required: ['id'],
  additionalProperties: false,
};

const pipelinePrepareCreateOutputSchema = {
  type: 'object' as const,
  properties: {
    plan_id: { type: 'string' },
    plan_dir: { type: 'string' },
    workspace_id: { type: 'string' },
    workspace_name: { type: 'string' },
    source: { type: 'string' },
    source_id: { type: 'string' },
    source_api_name: { type: 'string' },
    project: { type: 'string' },
    project_id: { type: 'string' },
    project_api_name: { type: 'string' },
    destination_id: { type: 'string' },
    source_name: { type: 'string' },
    source_type: { type: 'string' },
    destination_name: { type: 'string' },
    project_name: { type: 'string' },
    config: { type: 'object', additionalProperties: true },
    config_summary: { type: 'object', additionalProperties: true },
    object_count: { type: 'number' },
    objects_preview: { type: 'array', items: { type: 'string' } },
    objects_truncated: { type: 'boolean' },
    host_files: { type: 'object', additionalProperties: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'plan_id',
    'plan_dir',
    'workspace_id',
    'workspace_name',
    'source',
    'source_id',
    'source_api_name',
    'project',
    'project_id',
    'project_api_name',
    'destination_id',
    'source_name',
    'source_type',
    'destination_name',
    'project_name',
    'config',
    'config_summary',
    'object_count',
    'objects_preview',
    'objects_truncated',
    'host_files',
    'warnings',
  ],
  additionalProperties: false,
};

const pipelineCreateFromPlanOutputSchema = {
  type: 'object' as const,
  properties: {
    plan_id: { type: 'string' },
    pipeline: { type: 'object', additionalProperties: true },
    config_summary: { type: 'object', additionalProperties: true },
    object_selection: { type: 'object', additionalProperties: true },
    verification: { type: 'object', additionalProperties: true },
  },
  required: ['plan_id', 'pipeline', 'config_summary', 'object_selection', 'verification'],
  additionalProperties: false,
};

// ---- the tool table: 1:1 with the CLI ----
const authoringProjectProperties = {
  project_dir: {
    type: 'string',
    minLength: 1,
    description: 'Local connector project path; omitted uses the MCP process working directory.',
  },
  offline: {
    type: 'boolean',
    description: 'Use only locally available uv inputs; fail on a cold cache miss.',
  },
};
function authoringArgv(command: string[], args: ToolArgs) {
  const argv = ['connectors', ...command];
  if (args.prerequisites) {
    if (args.project_dir) throw new Error('The prerequisite check is independent of a project.');
    argv.push('--prerequisites');
  }
  opt(argv, '--project', args.project_dir);
  bool(argv, '--offline', args.offline);
  return argv;
}
const AUTHORING_TOOLS: ToolSpec[] = [
  {
    name: 'connectors_init',
    description:
      'Create a local Python source or destination with the public SDK. Use custom-destination for a staged append example. Requires Python and uv, without login. Does not deploy or reserve a group.',
    write: true,
    timeoutMs: 300000,
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', minLength: 1 },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Canonical local connector name, for example ACME.',
        },
        group: {
          type: 'string',
          minLength: 1,
          description: 'Package group, for example com.acme. Ownership is checked at deployment.',
        },
        template: {
          type: 'string',
          enum: ['custom-source', 'custom-destination', 'api-source', 'sql-source'],
        },
        display_name: { type: 'string' },
        connector_version: { type: 'string' },
        requires_python: { type: 'string' },
        offline: authoringProjectProperties.offline,
      },
      required: ['directory', 'name', 'group'],
      additionalProperties: false,
    },
    build: (args) => {
      const argv = [
        'connectors',
        'init',
        S(args.directory),
        '--name',
        S(args.name),
        '--group',
        S(args.group),
      ];
      opt(argv, '--template', args.template);
      opt(argv, '--display-name', args.display_name);
      opt(argv, '--connector-version', args.connector_version);
      opt(argv, '--requires-python', args.requires_python);
      bool(argv, '--offline', args.offline);
      return argv;
    },
  },
  ...(
    [
      [
        'check',
        'Check committed source, manifest and locks without repairing them. Preparation may create or sync the local .venv.',
      ],
      [
        'doctor',
        'Set prerequisites=true before scaffolding to check installed Python and uv offline without a project or installation. Otherwise report project authoring and runtime compatibility.',
      ],
      [
        'manifest_check',
        'Check canonical connector.yaml without rewriting it. Preparation may sync the local .venv.',
      ],
      [
        'manifest_generate',
        'Explicitly regenerate canonical connector.yaml using the single bundled sanitizer.',
      ],
    ] as const
  ).map(([name, description]) => ({
    name: 'connectors_' + name,
    description: description + ' No Supaflow login required.',
    readOnly: name === 'doctor',
    write: name !== 'doctor',
    timeoutMs: 300000,
    inputSchema: {
      type: 'object' as const,
      properties: name === 'doctor' ? {
        ...authoringProjectProperties,
        prerequisites: { type: 'boolean', description: 'Check the default scaffold prerequisites only. Omit project_dir.' },
      } : authoringProjectProperties,
      additionalProperties: false,
    },
    build: (args: ToolArgs) => authoringArgv(name.split('_'), args),
  })),
  {
    name: 'connectors_test',
    description:
      'Run project tests and SDK checks against the installed wheel. Choose one suite for a focused run. Live project tests require live=true without a suite.',
    write: true,
    timeoutMs: 300000,
    inputSchema: {
      type: 'object',
      properties: {
        ...authoringProjectProperties,
        live: { type: 'boolean' },
        suite: { type: 'string', enum: [...CONTRACT_SUITES] },
      },
      additionalProperties: false,
    },
    build: (args) => {
      const argv = authoringArgv(['test'], args);
      opt(argv, '--suite', args.suite);
      bool(argv, '--live', args.live);
      return argv;
    },
  },
  {
    name: 'connectors_build',
    description:
      'Build/rebuild the local dist/<artifact>/<version> artifact. Explicit output uses a fresh exact directory. Never deploys or publishes; no Supaflow login required.',
    write: true,
    timeoutMs: 300000,
    inputSchema: {
      type: 'object',
      properties: { ...authoringProjectProperties, output: { type: 'string', minLength: 1 } },
      additionalProperties: false,
    },
    build: (args) => {
      const argv = authoringArgv(['build'], args);
      opt(argv, '--output', args.output);
      return argv;
    },
  },
  {
    name: 'connectors_lock',
    description:
      'Select an initial runtime or refresh dependency locks while preserving an existing runtime.lock. check=true is read-only; replacing a runtime requires upgrade_runtime=true. No Supaflow login required.',
    write: true,
    timeoutMs: 300000,
    inputSchema: {
      type: 'object',
      properties: {
        ...authoringProjectProperties,
        check: { type: 'boolean' },
        upgrade_runtime: { type: 'boolean' },
        to: {
          type: 'string',
          minLength: 1,
          description:
            'Explicit SDK version for SDK-only projects; runtime version otherwise. Requires upgrade_runtime=true.',
        },
      },
      additionalProperties: false,
    },
    build: (args) => {
      const argv = authoringArgv(['lock'], args);
      bool(argv, '--check', args.check);
      bool(argv, '--upgrade-runtime', args.upgrade_runtime);
      opt(argv, '--to', args.to);
      return argv;
    },
  },
];

const datasourceEnvGuidance =
  'One line per env value. For PEM keys or multiline JSON, have the user enter an unquoted ${VAR} reference. Never request or read the secret.';
const datasourceShellHandoff = (action: 'create' | 'edit <identifier>') =>
  `${datasourceEnvGuidance} MCP cannot see later shell exports. If the file references a shell variable, skip this tool. Have the user run supaflow --workspace <workspace-id> datasources ${action} --from <file> in the same terminal as the export, then verify by ID.`;

export const TOOLS: ToolSpec[] = [
  ...Object.entries(modelTools).map(([name, spec]): ToolSpec => ({
    name, description: spec.description, readOnly: spec.readOnly, write: !spec.readOnly,
    destructive: spec.destructive, timeoutMs: 90000,
    inputSchema: z.toJSONSchema(spec.inputSchema, { target: 'draft-7', io: 'input' }) as ToolSpec['inputSchema'],
    jsonStdin: true,
    build: () => ['models', name.slice(7).replaceAll('_', '-'), '--stdin'],
  })),
  ...Object.entries(metricTools).map(([name, spec]): ToolSpec => ({
    name, description: spec.description, readOnly: spec.readOnly, write: !spec.readOnly,
    inputSchema: z.toJSONSchema(spec.inputSchema, { target: 'draft-7' }) as ToolSpec['inputSchema'],
    jsonStdin: true,
    build: () => [...name.split('_'), '--stdin'],
  })),
  ...dbtInterfaces.map((spec): ToolSpec => {
    const fields = [...spec.required, ...spec.optional];
    return {
      name: spec.tool,
      timeoutMs: 90000,
      description: spec.destructive && spec.tool !== 'dbt_git_discard'
        ? spec.description + ' Obtain explicit user confirmation of the affected target and scope.'
        : spec.description,
      readOnly: spec.readOnly,
      write: !spec.readOnly,
      destructive: spec.destructive,
      stdinField: fields.includes('content') ? 'content' : undefined,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(fields.map((f) => [f, dbtFieldSchema(f)])),
        required: spec.required,
        additionalProperties: false,
      },
      build: (args) => {
        const argv = ['dbt', ...spec.command.split(' ')];
        if (fields.includes('content') && typeof args.content !== 'string') {
          throw new Error('File content is required.');
        }
        const positional = dbtPositionals(spec);
        for (const field of fields) {
          const value = args[field];
          if (positional.includes(field) || value === undefined) continue;
          const flag = dbtFlag(field);
          const kind = dbtOptionKind(field);
          if (field === 'content') argv.push('--file=-');
          else if (kind === 'boolean') {
            if (value) argv.push(flag);
          } else if (kind === 'selectors') {
            for (const selector of value) argv.push(flag + '=' + selector);
          } else argv.push(flag + '=' + (kind === 'json' ? JSON.stringify(value) : String(value)));
        }
        if (positional.length) argv.push('--', ...positional.map(field => args[field]));
        return argv;
      },
    };
  }),
  ...(CONNECTOR_AUTHORING_ENABLED ? AUTHORING_TOOLS : []),
  // ---------- read-only ----------
  {
    name: 'auth_status',
    description:
      'Show local CLI authentication method, source and workspace without credentials. Set verify=true to verify the principal, organization name and ID, app URL and workspace access with Supaflow. If unauthenticated, have the user run supaflow auth login in their own terminal.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { verify: { type: 'boolean', description: 'Verify remotely (default false).' } },
      additionalProperties: false,
    },
    build: (a) => a.verify ? ['auth', 'status', '--verify'] : ['auth', 'status'],
  },
  {
    name: 'workspaces_list',
    description: 'List accessible workspaces.',
    readOnly: true,
    build: () => ['workspaces', 'list'],
  },
  {
    name: 'connectors_list',
    description: 'List available connector types (use the `type` for datasource init).',
    readOnly: true,
    build: () => ['connectors', 'list'],
  },
  {
    name: 'datasources_list',
    description:
      'List datasources in the active workspace. Offset pages are fresh live views. For a shift-resistant full inventory traversal, set sort=id and pass the last returned ID as after_id until an empty page. Returns { data, total, limit, offset }. Rows include supported_source_object_count (available objects) and total_source_object_count; null means not counted yet, zero means empty.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Max results (default 25). Use 200 for broad scans.',
          default: 25,
        },
        offset: {
          type: 'number',
          description: 'Offset into a fresh live view; concurrent updates can move rows.',
          default: 0,
        },
        sort: {
          type: 'string',
          enum: ['updated_at', 'id'],
          description: 'Use id with after_id for immutable-cursor pagination.',
          default: 'updated_at',
        },
        after_id: {
          type: 'string',
          description: 'Immutable ID cursor from the last row of the prior ID-sorted page.',
        },
        filter: {
          type: 'array',
          items: { type: 'string' },
          description: 'field=value filters (repeatable).',
        },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'list'];
      opt(v, '--limit', a.limit);
      opt(v, '--offset', a.offset);
      opt(v, '--sort', a.sort);
      opt(v, '--after-id', a.after_id);
      multi(v, '--filter', a.filter);
      return v;
    },
  },
  {
    name: 'datasources_get',
    description:
      'Get datasource details by UUID or api_name, including supported_source_object_count (available objects) and total_source_object_count. Null means not counted yet, zero means empty. Use output_file to export the full env file for datasources_edit. Preserve unchanged enc: values. ' +
      datasourceEnvGuidance,
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'UUID or api_name' },
        output_file: {
          type: 'string',
          description:
            'Private host path for the edit file. Keep the exported configuration and encrypted values out of chat.',
        },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'get', a.identifier];
      opt(v, '--output', a.output_file);
      return v;
    },
  },
  {
    name: 'datasources_catalog',
    description:
      'List discovered objects for a datasource. Can be large -- pass output_file to write objects.json to disk instead of returning it inline.',
    readOnly: false,
    timeoutMs: 180000,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Datasource UUID or api_name' },
        output_file: {
          type: 'string',
          description: 'Write selectable objects JSON to this host path (for pipeline creation).',
        },
        refresh: { type: 'boolean', description: 'Trigger a schema refresh before listing.' },
        with_fields: {
          type: 'boolean',
          description: 'Include full per-object field-level metadata (large).',
        },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'catalog', a.identifier];
      opt(v, '--output', a.output_file);
      bool(v, '--refresh', a.refresh);
      bool(v, '--with-fields', a.with_fields);
      return v;
    },
  },
  {
    name: 'pipelines_list',
    description:
      'List pipelines in the active workspace. Offset pages are fresh live views. For a shift-resistant full inventory traversal, set sort=id and order=asc, then pass the last returned ID as after_id until an empty page. Returns { data, total, limit, offset }.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', default: 25 },
        offset: {
          type: 'number',
          description: 'Offset into a fresh live view; concurrent updates can move rows.',
          default: 0,
        },
        state: { type: 'string', description: 'Filter by state (e.g. active, inactive).' },
        sort: {
          type: 'string',
          description:
            'id | name | state | created_at | updated_at | last_sync_at; use id with after_id for cursor pagination',
          default: 'name',
        },
        order: { type: 'string', enum: ['asc', 'desc'], default: 'asc' },
        after_id: {
          type: 'string',
          description: 'Immutable ID cursor from the last row of the prior ID-sorted page.',
        },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['pipelines', 'list'];
      opt(v, '--limit', a.limit);
      opt(v, '--offset', a.offset);
      opt(v, '--state', a.state);
      opt(v, '--sort', a.sort);
      opt(v, '--order', a.order);
      opt(v, '--after-id', a.after_id);
      return v;
    },
  },
  {
    name: 'pipelines_get',
    description: 'Get pipeline details by UUID or api_name.',
    readOnly: true,
    inputSchema: idSchema(),
    build: (a) => ['pipelines', 'get', a.identifier],
  },
  {
    name: 'pipelines_schema_list',
    description:
      "List a pipeline's selectable objects (raw array consumable by pipelines create --objects and schema select --from).",
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Pipeline UUID or api_name' },
        all: { type: 'boolean', description: 'Include deselected objects.' },
        with_fields: {
          type: 'boolean',
          description: 'Include per-object field selections in the raw JSON output.',
        },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['pipelines', 'schema', 'list', a.identifier];
      bool(v, '--all', a.all);
      bool(v, '--with-fields', a.with_fields);
      return v;
    },
  },
  {
    name: 'projects_list',
    description: 'List projects in the active workspace.',
    readOnly: true,
    build: () => ['projects', 'list'],
  },
  {
    name: 'jobs_list',
    description:
      'List jobs in the active workspace. Offset pages are fresh live views; concurrent inserts can move rows between calls.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'array',
          items: { type: 'string' },
          description: 'status=<v>, type=<v>, pipeline=<uuid> (repeatable).',
        },
        limit: { type: 'number', default: 25 },
        offset: {
          type: 'number',
          description: 'Offset into a fresh live view; concurrent inserts can move rows.',
          default: 0,
        },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['jobs', 'list'];
      multi(v, '--filter', a.filter);
      opt(v, '--limit', a.limit);
      opt(v, '--offset', a.offset);
      return v;
    },
  },
  {
    name: 'jobs_status',
    description: 'Returns lightweight status for polling one job.',
    readOnly: true,
    inputSchema: jobIdSchema,
    build: (a) => ['jobs', 'status', a.id, '--summary'],
  },
  {
    name: 'jobs_cancel',
    description:
      'Cancel a queued, picked, or running job by UUID. The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    inputSchema: jobIdSchema,
    build: (a) => ['jobs', 'cancel', a.id],
  },
  {
    name: 'jobs_get',
    description:
      'Get a job by UUID including per-object metrics (execution_duration_ms, ended_at, object_details).',
    readOnly: true,
    inputSchema: jobIdSchema,
    build: (a) => ['jobs', 'get', a.id],
  },
  {
    name: 'jobs_logs',
    description: 'Show stored job response/logs for a job.',
    readOnly: true,
    inputSchema: jobIdSchema,
    build: (a) => ['jobs', 'logs', a.id],
  },
  {
    name: 'agent_start',
    description:
      'Start a Docker agent after reviewing agent_status and receiving separate confirmation. A changed plan requires new consent. Enrollment requires organization-admin access and an interactive confirmation. Resume waits for a fresh registration or heartbeat. Success includes verified status. Use this result directly without another agent_status call. Report agent_registration_status separately from approval_granted_by_request and use can_receive_jobs and reason for eligibility. On failure preserve the volume and never retry through another interface.',
    write: true,
    timeoutMs: 420000,
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Container name (required for enrollment, otherwise defaults to supaflow-agent).',
        },
        enroll: {
          type: 'boolean',
          description: 'Request an interactive name check only after the user confirms the reviewed unused target. Omit for resume.',
        },
        image: {
          type: 'string',
          description: 'Agent image (default supaflow/supaflow-agent:latest).',
        },
        api_url: {
          type: 'string',
          description: 'Supaflow app URL override for the agent (local dev).',
        },
        approve: {
          type: 'boolean',
          description: 'Only true authorizes new job routing. False leaves a new agent pending and preserves any existing approval.',
        },
        timeout: { type: 'number', description: 'Registration or recovery wait in seconds (default 180).' },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const argv = ['agent', 'start'];
      opt(argv, '--name', a.name);
      bool(argv, '--enroll', a.enroll);
      opt(argv, '--image', a.image);
      opt(argv, '--api-url', a.api_url);
      if (a.approve === true) argv.push('--approve');
      else argv.push('--no-approve');
      opt(argv, '--timeout', a.timeout);
      return argv;
    },
  },
  {
    name: 'agent_upgrade',
    description:
      'Available in CLI 0.5.0+. Pull and install a newer local Docker agent image while preserving the named identity/keystore volume. This stops and replaces the current container, so the skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation. Pulling and identity validation finish before the existing container is stopped. The replacement startup is checked and restoration of the previous immutable image is attempted on failure. Set pull=false only to install a local image that is already present.',
    write: true,
    destructive: true,
    timeoutMs: 420000,
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Container name (default supaflow-agent; volume is <name>-data).',
        },
        image: {
          type: 'string',
          description: 'Agent image (default supaflow/supaflow-agent:latest).',
        },
        api_url: {
          type: 'string',
          description:
            'Override the bootstrap URL preserved from the current container; required when the existing container has no SUPAFLOW_API_URL.',
        },
        pull: {
          type: 'boolean',
          description: 'Pull from the registry before upgrading (default true).',
        },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const argv = ['agent', 'upgrade'];
      opt(argv, '--name', a.name);
      opt(argv, '--image', a.image);
      opt(argv, '--api-url', a.api_url);
      if (a.pull === false) argv.push('--no-pull');
      return argv;
    },
  },
  {
    name: 'agent_stop',
    description:
      'Stop the local Docker agent container. Identity is preserved; agent_start resumes it without a new token.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Container name (default supaflow-agent).' },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const argv = ['agent', 'stop'];
      opt(argv, '--name', a.name);
      return argv;
    },
  },
  {
    name: 'agent_status',
    description:
      'Inspect workspace, container and identity before confirmation. A missing container can retain approval. Report agent_registration_status separately from connectivity_status. Use can_receive_jobs and reason for current eligibility. Null means unknown. A successful agent_start already includes this status. Use check_purge for a read-only retirement check.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Container name (default supaflow-agent).' },
        check_purge: { type: 'boolean', description: 'Check deactivation and encryption dependencies without removing anything.' },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const argv = ['agent', 'status'];
      opt(argv, '--name', a.name);
      bool(argv, '--check-purge', a.check_purge);
      return argv;
    },
  },
  {
    name: 'agent_logs',
    description: 'Trailing logs from the local Docker agent container (raw text, not JSON).',
    readOnly: true,
    json: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Container name (default supaflow-agent).' },
        tail: { type: 'number', description: 'Number of trailing lines (default 200).' },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const argv = ['agent', 'logs'];
      opt(argv, '--name', a.name);
      opt(argv, '--tail', a.tail);
      return argv;
    },
  },
  {
    name: 'agent_remove',
    description:
      'Force-remove the named container after explicit user confirmation of the plan. MCP approval alone is insufficient. Keep the volume by default. Purge permanently deletes its identity and requires a successful agent_status check_purge, explicit confirmation of identity loss and the deactivated agent ID. A fresh agent needs approval.',
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*$', description: 'Target container name.' },
        confirm_name: { type: 'string', description: 'Repeat the exact target name after the user confirms removal.' },
        purge: { type: 'boolean', description: 'Also delete the identity volume.' },
        confirm_agent_id: { type: 'string', format: 'uuid', description: 'For purge only, the agent ID the user confirmed.' },
      },
      required: ['name', 'confirm_name'],
      additionalProperties: false,
    },
    build: (a) => {
      if (a.confirm_name !== a.name) throw new Error('confirm_name must match the target container name.');
      if (a.purge && !a.confirm_agent_id) throw new Error('Purge requires confirm_agent_id.');
      if (!a.purge && a.confirm_agent_id) throw new Error('confirm_agent_id is only valid for purge.');
      const argv = ['agent', 'remove', '--yes', '--name', S(a.name)];
      bool(argv, '--purge', a.purge);
      opt(argv, '--confirm-agent-id', a.confirm_agent_id);
      return argv;
    },
  },
  {
    name: 'schedules_list',
    description:
      'List schedules in the active workspace. Uses cron_schedule, target_type, target_id.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { state: { type: 'string', description: 'Filter by state (active, inactive).' } },
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['schedules', 'list'];
      opt(v, '--state', a.state);
      return v;
    },
  },
  {
    name: 'schedules_history',
    description: 'View execution history for a schedule.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Schedule UUID or name' },
        limit: { type: 'number', description: 'Number of executions to show.', default: 10 },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['schedules', 'history', a.identifier];
      opt(v, '--limit', a.limit);
      return v;
    },
  },
  {
    name: 'docs',
    description:
      'Show Supaflow documentation for a connector or topic. Pass output_file for large docs; use list:true to list topics.',
    readOnly: false,
    json: false,
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Connector or topic name.' },
        list: { type: 'boolean', description: 'List all available topics.' },
        output_file: {
          type: 'string',
          description: 'Write documentation to this host file instead of returning it inline.',
        },
        refresh: { type: 'boolean', description: 'Force refresh the docs cache before reading.' },
      },
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['docs'];
      if (a.topic) v.push(a.topic);
      bool(v, '--list', a.list);
      opt(v, '--output', a.output_file);
      bool(v, '--refresh', a.refresh);
      return v;
    },
  },

  // ---------- write / action ----------
  {
    name: 'datasources_init',
    description:
      'Write a new datasource env template for the user to fill in locally. ' + datasourceEnvGuidance,
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        connector: {
          type: 'string',
          description: 'Connector type (e.g. postgres, snowflake, s3).',
        },
        name: { type: 'string', description: 'Datasource name.' },
        role: {
          type: 'string',
          enum: ['SOURCE', 'DESTINATION'],
          description: 'Role for new-connection defaults.',
        },
        output_file: { type: 'string', description: 'Output .env path (default <api_name>.env).' },
      },
      required: ['connector', 'name'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'init', '--connector', a.connector, '--name', a.name];
      opt(v, '--output', a.output_file);
      opt(v, '--role', a.role);
      return v;
    },
  },
  {
    name: 'datasources_create',
    description:
      'Create from a user-prepared env file. Saves a draft, then tests the saved connection. ' +
      datasourceShellHandoff('create'),
    write: true,
    timeoutMs: 330000,
    inputSchema: {
      type: 'object',
      properties: {
        from_file: { type: 'string', description: 'Path to the env file.' },
        role: { type: 'string', enum: ['SOURCE', 'DESTINATION'] },
      },
      required: ['from_file'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'create', '--from', a.from_file];
      opt(v, '--role', a.role);
      return v;
    },
  },
  {
    name: 'datasources_edit',
    description:
      'Replace settings from a full exported env file. Preserve unchanged enc: values. Disabled datasources save without testing. Other edits require a passing connection test. ' +
      datasourceShellHandoff('edit <identifier>'),
    write: true,
    timeoutMs: 330000,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Datasource UUID or api_name' },
        from_file: { type: 'string', description: 'Path to the env file.' },
      },
      required: ['identifier', 'from_file'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['datasources', 'edit', a.identifier, '--from', a.from_file];
      return v;
    },
  },
  {
    name: 'datasources_test',
    description: 'Test the connection for an existing datasource.',
    write: true,
    timeoutMs: 330000,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'test', a.identifier],
  },
  {
    name: 'datasources_enable',
    description: 'Enable a datasource (set state to active).',
    write: true,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'enable', a.identifier],
  },
  {
    name: 'datasources_disable',
    description: 'Disable a datasource (set state to inactive).',
    write: true,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'disable', a.identifier],
  },
  {
    name: 'datasources_delete',
    description:
      'Delete a datasource and its dependent projects and pipelines, matching the Supaflow UI. The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'delete', a.identifier, '--yes'],
  },
  {
    name: 'datasources_refresh',
    description: 'Trigger a schema refresh for a datasource (waits for completion).',
    write: true,
    timeoutMs: 180000,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'refresh', a.identifier],
  },
  {
    name: 'datasources_reset_catalog',
    description:
      'Exceptional recovery action that rediscovers a datasource catalog while preserving pipelines and selections. It temporarily pauses affected pipeline activity and may change cursor, type, or schema behavior on the next run. The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    timeoutMs: 900000,
    inputSchema: idSchema('Datasource UUID or api_name'),
    build: (a) => ['datasources', 'reset-catalog', a.identifier, '--yes'],
  },
  {
    name: 'pipelines_init',
    description:
      'Generate a pipeline config file from source + project destination capabilities. ALWAYS use before pipelines_create.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source datasource (UUID or api_name).' },
        project: {
          type: 'string',
          description: 'Project (UUID or api_name; destination resolved from project).',
        },
        output_file: {
          type: 'string',
          description: 'Output path (default pipeline-config.json).',
          default: 'pipeline-config.json',
        },
      },
      required: ['source', 'project'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['pipelines', 'init', '--source', a.source, '--project', a.project];
      opt(v, '--output', a.output_file);
      return v;
    },
  },
  {
    name: 'pipelines_prepare_create',
    description:
      'Guided Desktop-safe pipeline creation step 1. Generates host-side config/catalog files internally and returns structured JSON for review; does not create a pipeline.',
    write: true,
    timeoutMs: 240000,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source datasource UUID or api_name.' },
        project: {
          type: 'string',
          description: 'Project UUID or api_name; destination is resolved from project.',
        },
        object_preview_limit: {
          type: 'number',
          description:
            'Max object names to return in structured preview (default 1000, max 1000). Full catalog remains in the host-side plan.',
          default: DEFAULT_OBJECT_PREVIEW_LIMIT,
        },
        refresh_catalog: {
          type: 'boolean',
          description:
            'Trigger schema refresh before catalog export. Use only after the user asks for a refresh.',
        },
      },
      required: ['source', 'project'],
      additionalProperties: false,
    },
    outputSchema: pipelinePrepareCreateOutputSchema,
    handler: preparePipelineCreate,
  },
  {
    name: 'pipelines_create_from_plan',
    description:
      'Guided Desktop-safe pipeline creation step 2. Creates a pipeline from a prepared plan after explicit user confirmation; MCP writes required host files internally and verifies selected objects.',
    write: true,
    timeoutMs: 180000,
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'plan_id returned by pipelines_prepare_create.' },
        name: { type: 'string', description: 'Pipeline name confirmed by the user.' },
        confirm_schema_reuse: {
          type: 'boolean',
          description:
            'Set true only after the user explicitly approves sharing the named destination schema with the other connector type.',
        },
        description: { type: 'string', description: 'Optional pipeline description.' },
        confirmed: {
          type: 'boolean',
          enum: [true],
          description:
            'Must be true only after the user explicitly confirms the final config and object scope.',
        },
        config_patch: {
          type: 'object',
          description: 'Shallow config overrides relative to the prepared config.',
          additionalProperties: true,
        },
        object_selection: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['all', 'subset'] },
            include: {
              type: 'array',
              items: { type: 'string' },
              description: 'Fully-qualified object names to include when mode is subset.',
            },
          },
          required: ['mode'],
          additionalProperties: false,
        },
      },
      required: ['plan_id', 'name', 'confirmed', 'object_selection'],
      additionalProperties: false,
    },
    outputSchema: pipelineCreateFromPlanOutputSchema,
    handler: createPipelineFromPlan,
  },
  {
    name: 'pipelines_create',
    description:
      'Create a new pipeline. Use pipelines_init first and present config + object scope for confirmation.',
    write: true,
    timeoutMs: 120000,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Pipeline name.' },
        source: { type: 'string', description: 'Source datasource (UUID or api_name).' },
        project: {
          type: 'string',
          description: 'Project (UUID or api_name; destination comes from project).',
        },
        config_file: { type: 'string', description: 'JSON file with pipeline config overrides.' },
        objects_file: {
          type: 'string',
          description:
            'JSON file with object selections (default: select all available discovered objects).',
        },
        confirm_schema_reuse: {
          type: 'boolean',
          description:
            'Set true only after the user explicitly approves sharing the named destination schema with the other connector type.',
        },
        description: { type: 'string', description: 'Pipeline description.' },
      },
      required: ['name', 'source', 'project'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = [
        'pipelines',
        'create',
        '--name',
        a.name,
        '--source',
        a.source,
        '--project',
        a.project,
      ];
      opt(v, '--config', a.config_file);
      opt(v, '--objects', a.objects_file);
      opt(v, '--description', a.description);
      if (a.confirm_schema_reuse === true) v.push('--confirm-schema-reuse');
      return v;
    },
  },
  {
    name: 'pipelines_edit',
    description: 'Update pipeline configuration.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Pipeline UUID or api_name' },
        config_file: { type: 'string', description: 'JSON file with config overrides.' },
        name: { type: 'string', description: 'Update pipeline name.' },
        description: { type: 'string', description: 'Update pipeline description.' },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['pipelines', 'edit', a.identifier];
      opt(v, '--config', a.config_file);
      opt(v, '--name', a.name);
      opt(v, '--description', a.description);
      return v;
    },
  },
  {
    name: 'pipelines_schema_select',
    description:
      "Set a pipeline's object selection from a JSON file (use selected-only pipelines_schema_list output by default; use all:true only when adding currently deselected objects). This can overwrite saved selections. Review the changes and obtain explicit user confirmation immediately before applying them.",
    write: true,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Pipeline UUID or api_name' },
        from_file: { type: 'string', description: 'JSON file with object selections.' },
      },
      required: ['identifier', 'from_file'],
      additionalProperties: false,
    },
    build: (a) => ['pipelines', 'schema', 'select', a.identifier, '--from', a.from_file],
  },
  {
    name: 'pipelines_schema_add',
    description: "Add a single object to a pipeline's selection.",
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Pipeline UUID or api_name' },
        object: { type: 'string', description: 'Fully-qualified object name to add.' },
      },
      required: ['identifier', 'object'],
      additionalProperties: false,
    },
    build: (a) => ['pipelines', 'schema', 'add', a.identifier, a.object],
  },
  {
    name: 'pipelines_enable',
    description: 'Enable a pipeline (set state to active).',
    write: true,
    inputSchema: idSchema('Pipeline UUID or api_name'),
    build: (a) => ['pipelines', 'enable', a.identifier],
  },
  {
    name: 'pipelines_disable',
    description: 'Disable a pipeline (set state to inactive).',
    write: true,
    inputSchema: idSchema('Pipeline UUID or api_name'),
    build: (a) => ['pipelines', 'disable', a.identifier],
  },
  {
    name: 'pipelines_delete',
    description:
      'Delete a pipeline (soft delete). The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    inputSchema: idSchema('Pipeline UUID or api_name'),
    build: (a) => ['pipelines', 'delete', a.identifier, '--yes'],
  },
  {
    name: 'pipelines_sync',
    description:
      'Trigger a pipeline sync. Obtain explicit user confirmation before full_resync (resets cursors) or reset_target (drops and recreates destination tables). Returns the job; poll with jobs_status.',
    write: true,
    destructive: true,
    timeoutMs: 120000,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Pipeline UUID or api_name' },
        full_resync: {
          type: 'boolean',
          description: 'Reset cursors and re-sync all data from scratch.',
        },
        reset_target: {
          type: 'boolean',
          description: 'Drop and recreate destination tables (use with full_resync).',
        },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['pipelines', 'sync', a.identifier];
      bool(v, '--full-resync', a.full_resync);
      bool(v, '--reset-target', a.reset_target);
      return v;
    },
  },
  {
    name: 'projects_create',
    description: 'Create a new project (links pipelines to a destination warehouse).',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Project name.' },
        destination: { type: 'string', description: 'Destination datasource UUID or api_name.' },
        target_namespace: {
          type: 'string',
          description: 'Target namespace for a scratch dbt project.',
        },
        type: {
          type: 'string',
          enum: ['pipeline', 'transformation'],
          default: 'pipeline',
        },
      },
      required: ['name', 'destination'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['projects', 'create', '--name', a.name, '--destination', a.destination];
      opt(v, '--type', a.type);
      opt(v, '--target-namespace', a.target_namespace);
      return v;
    },
  },
  {
    name: 'projects_delete',
    description:
      'Delete a project and its pipelines (soft delete), matching the Supaflow UI. The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    inputSchema: idSchema('Project UUID or api_name'),
    build: (a) => ['projects', 'delete', a.identifier, '--yes'],
  },
  {
    name: 'schedules_create',
    description:
      'Create a schedule (cron is 5-field, UTC). Target one of pipeline/task/orchestration.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Schedule name.' },
        cron: { type: 'string', description: 'Cron expression (5-field, UTC).' },
        pipeline: { type: 'string', description: 'Target pipeline (UUID or api_name).' },
        task: { type: 'string', description: 'Target task (UUID or api_name).' },
        orchestration: { type: 'string', description: 'Target orchestration (UUID or api_name).' },
        timezone: {
          type: 'string',
          description: 'Display timezone (e.g. America/New_York).',
          default: 'UTC',
        },
        description: { type: 'string' },
      },
      required: ['name', 'cron'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['schedules', 'create', '--name', a.name, '--cron', a.cron];
      opt(v, '--pipeline', a.pipeline);
      opt(v, '--task', a.task);
      opt(v, '--orchestration', a.orchestration);
      opt(v, '--timezone', a.timezone);
      opt(v, '--description', a.description);
      return v;
    },
  },
  {
    name: 'schedules_edit',
    description: 'Update a schedule.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Schedule UUID or name' },
        name: { type: 'string' },
        cron: { type: 'string' },
        timezone: { type: 'string' },
        description: { type: 'string' },
        pipeline: { type: 'string' },
        task: { type: 'string' },
        orchestration: { type: 'string' },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => {
      const v = ['schedules', 'edit', a.identifier];
      opt(v, '--name', a.name);
      opt(v, '--cron', a.cron);
      opt(v, '--timezone', a.timezone);
      opt(v, '--description', a.description);
      opt(v, '--pipeline', a.pipeline);
      opt(v, '--task', a.task);
      opt(v, '--orchestration', a.orchestration);
      return v;
    },
  },
  {
    name: 'schedules_delete',
    description:
      'Delete a schedule. The skill must get explicit user confirmation before this tool call; MCP approval alone is not the workflow confirmation.',
    write: true,
    destructive: true,
    inputSchema: idSchema('Schedule UUID or name'),
    build: (a) => ['schedules', 'delete', a.identifier, '--yes'],
  },
  {
    name: 'schedules_enable',
    description: 'Enable a schedule (set state to active).',
    write: true,
    inputSchema: idSchema('Schedule UUID or name'),
    build: (a) => ['schedules', 'enable', a.identifier],
  },
  {
    name: 'schedules_disable',
    description: 'Disable a schedule (set state to inactive).',
    write: true,
    inputSchema: idSchema('Schedule UUID or name'),
    build: (a) => ['schedules', 'disable', a.identifier],
  },
  {
    name: 'schedules_run',
    description: 'Trigger immediate execution of a schedule.',
    write: true,
    timeoutMs: 120000,
    inputSchema: idSchema('Schedule UUID or name'),
    build: (a) => ['schedules', 'run', a.identifier],
  },
  {
    name: 'workspaces_select',
    description:
      'Set the active workspace (by UUID, api_name, or name). Changes host CLI state for subsequent calls.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'Workspace UUID, api_name, or name.' },
      },
      required: ['identifier'],
      additionalProperties: false,
    },
    build: (a) => ['workspaces', 'select', a.identifier],
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function getToolSpec(name: string) {
  return BY_NAME.get(name) || null;
}

const emptyInputSchema = { type: 'object' as const, properties: {}, additionalProperties: false };
const schemaValidator = new AjvJsonSchemaValidator();

function validateToolInput(spec: ToolSpec, args: ToolArgs) {
  const validate = schemaValidator.getValidator(spec.inputSchema ?? emptyInputSchema);
  const result = validate(args);
  if (!result.valid) {
    const message = result.errorMessage
      .replace(/(^|, )data((?:\/[\w.-]+)+)/g, (_, prefix, path: string) =>
        prefix + path.slice(1).replaceAll('/', '.'))
      .replace(/\bmust be (array|integer|object|string|number|boolean)\b/g, (_, type: string) =>
        'must be ' + (/^[aio]/.test(type) ? 'an ' : 'a ') + type)
      .replace(/(^|, )data must have required property '([^']+)'/g, '$1$2 is required');
    throw new Error(`Invalid arguments for ${spec.name}: ${message}`);
  }
}

export function buildSupaflowArgv(name: string, args: ToolArgs = {}) {
  const spec = BY_NAME.get(name);
  if (!spec) throw new Error(`Unknown tool: ${name}`);
  if (!spec.build) throw new Error(`Tool ${name} does not map directly to one CLI argv.`);
  validateToolInput(spec, args);
  const argv = [...spec.build(args)];
  if (spec.json !== false) {
    const endOptions = argv.indexOf('--');
    if (endOptions < 0) argv.push('--json');
    else argv.splice(endOptions, 0, '--json');
  }
  return argv;
}

async function execSupaflowArgv(
  argv: string[],
  timeoutMs = 60000,
  input?: string,
  signal?: AbortSignal,
): Promise<string> {
  const child = execFileP(process.execPath, [CLI_ENTRY, ...CHILD_OVERRIDE_ARGV, ...argv], {
    env: { ...process.env, ...CHILD_OVERRIDE_ENV },
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
    signal,
  });
  if (input !== undefined) {
    child.child.stdin?.on('error', () => {
      /* The exit status reports an early child failure. */
    });
    child.child.stdin?.end(input);
  }
  const { stdout } = await child;
  return stdout;
}

/**
 * Raw-text variant for json:false tools (e.g. agent_logs): container/CLI
 * output may land on either stream (docker logs mirrors the container's
 * own stdout/stderr split), so returning stdout alone silently drops
 * anything the process wrote to stderr.
 */
async function execSupaflowArgvRaw(argv: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const { stdout, stderr } = await execFileP(
    process.execPath,
    [CLI_ENTRY, ...CHILD_OVERRIDE_ARGV, ...argv],
    {
      env: { ...process.env, ...CHILD_OVERRIDE_ENV },
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
      signal,
    },
  );
  if (!stderr || !stderr.trim()) return stdout;
  if (!stdout || !stdout.trim()) return stderr;
  return `${stdout}${stdout.endsWith('\n') ? '' : '\n'}${stderr}`;
}

// A stdio connection owns its prompts. Only a random single-use handle crosses
// the wire. Consume it before any asynchronous work, even for a declined form.
function enrollmentPrompts() {
  const pending = new Map<string, { digest: string; expires: number; signal: AbortSignal }>();
  return {
    issue(digest: string, signal: AbortSignal) {
      // Bound abandoned prompts, including clients that disconnect mid-form.
      if (pending.size >= 32) pending.delete(pending.keys().next().value!);
      const id = crypto.randomUUID();
      pending.set(id, { digest, expires: Date.now() + 600_000, signal });
      return id;
    },
    verify(id: string) {
      const prompt = pending.get(id);
      pending.delete(id);
      if (!prompt || prompt.signal.aborted || prompt.expires <= Date.now()) {
        throw new Error('Invalid or expired enrollment prompt');
      }
      return prompt.digest;
    },
  };
}

async function enrollAgent(
  args: ToolArgs,
  argv: string[],
  req: ServerContext['mcpReq'],
  prompts: ReturnType<typeof enrollmentPrompts>,
  supportsForm: boolean,
  timeout?: number,
) {
  const { signal, inputResponses } = req;
  const name = args.name;
  if (!name) throw new Error('Fresh enrollment requires an explicit container name.');
  if (!supportsForm) {
    throw new Error('Enrollment requires a client with interactive confirmation. Stop here. The user can enroll in their own terminal.');
  }
  const prior = req.requestState<string>();
  const answer = acceptedContent(inputResponses, 'enrollment');
  if (prior !== undefined && (
    !answer || answer.container !== name || Object.keys(answer).length !== 1 ||
    Object.keys(inputResponses ?? {}).length !== 1 || req.droppedInputResponseKeys?.length
  )) {
    throw new Error(
      'Enrollment was not confirmed. This request created no identity and changed no approval. ' +
      'Agent registration status: not_checked. Existing registration and routing are unknown. Stop without retrying.',
    );
  }
  const status = parseCliJson(
    await execSupaflowArgv(buildSupaflowArgv('agent_status', { name }), 60000, undefined, signal),
    'agent status',
  );
  signal.throwIfAborted();
  if (status.container !== name || status.container_status !== 'missing' ||
      status.identity_volume_exists !== false || status.identity_state !== 'absent' ||
      typeof status.workspace_id !== 'string' || !status.workspace_id) {
    throw new Error('Cannot verify an unused enrollment target. Review agent_status before continuing.');
  }
  const question = enrollmentQuestion(name, status.workspace_id, args.image, args.api_url, args.approve);
  // Include the full argv because the operator-facing question redacts URL details.
  const digest = crypto.createHash('sha256').update(JSON.stringify([argv, question])).digest('hex');
  if (prior === undefined) {
    return inputRequired({
      requestState: prompts.issue(digest, signal),
      inputRequests: {
        enrollment: inputRequired.elicit({
          message: `${question} Type the container name to confirm.`,
          requestedSchema: {
            type: 'object',
            properties: { container: { type: 'string', title: 'Container name' } },
            required: ['container'],
          },
        }),
      },
    });
  }
  if (prior !== digest) throw new Error('Enrollment target changed. Stop and review the new plan.');
  const out = await execEnrollment(argv, {
    workspace: status.workspace_id,
    decision: { type: 'confirm-enrollment', question, container: name },
  }, signal, timeout);
  return { content: [{ type: 'text' as const, text: out || '(no output)' }] };
}

// Only a completed client form gets an IPC channel to the CLI. Keep consent
// out of tool arguments, shell flags, environment variables and stdin.
function execEnrollment(
  argv: string[],
  confirmation: {
    workspace: string;
    decision: { type: 'confirm-enrollment'; question: string; container: string };
  },
  signal: AbortSignal,
  timeout = 60000,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      CLI_ENTRY, ...CHILD_OVERRIDE_ARGV, ...argv, '--workspace', confirmation.workspace,
    ], {
      env: { ...process.env, ...CHILD_OVERRIDE_ENV },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      timeout,
      signal,
    });
    let failure: Error | undefined;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const fail = (error: Error) => {
      failure ??= error;
      if (!child.killed) child.kill();
    };
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
      if (!stream) continue;
      stream.on('error', fail);
      stream.on('data', (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) return fail(new Error('Enrollment output exceeded its limit.'));
        chunks.push(chunk);
      });
    }
    child.on('error', fail);
    child.once('close', (code) => {
      if (failure) return reject(failure);
      const output = Buffer.concat(stdout).toString();
      if (code === 0) return resolve(output);
      reject(new Error(output.trim() || Buffer.concat(stderr).toString().trim() || 'Enrollment failed. Check agent_status before continuing.'));
    });
    child.once('spawn', () => {
      if (!signal.aborted) child.send(confirmation.decision, (error) => { if (error) fail(error); });
    });
  });
}

async function runSupaflow(spec: ToolSpec, args: ToolArgs, signal: AbortSignal) {
  const argv = buildSupaflowArgv(spec.name, args);
  // Let writes finish or roll back even if the caller disconnects. This also
  // covers raw-text tools such as docs that write to the host filesystem.
  const childSignal = spec.readOnly ? signal : undefined;
  if (spec.json === false) return execSupaflowArgvRaw(argv, spec.timeoutMs || 60000, childSignal);
  return execSupaflowArgv(
    argv,
    spec.timeoutMs || 60000,
    spec.jsonStdin ? JSON.stringify(args) : spec.stdinField ? args[spec.stdinField] : undefined,
    childSignal,
  );
}

async function preparePipelineCreate(args: ToolArgs) {
  ensurePlanRoot();
  const planId = crypto.randomUUID();
  const paths = planPaths(planId);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const workspace = await getCurrentWorkspace();
  const sourceIdentity = await resolveDatasourceIdentity(args.source);
  const projectIdentity = await resolveProjectIdentity(args.project);

  const initArgv = [
    'pipelines',
    'init',
    '--source',
    sourceIdentity.id,
    '--project',
    projectIdentity.id,
    '--output',
    paths.configFile,
    '--json',
  ];
  const init = parseCliJson(await execSupaflowArgv(initArgv, 120000), 'pipelines init');
  const config =
    init.config || parseJson(fs.readFileSync(paths.configFile, 'utf8'), 'pipeline config');

  const catalogArgv = ['datasources', 'catalog', sourceIdentity.id, '--output', paths.objectsFile];
  if (args.refresh_catalog === true) catalogArgv.push('--refresh');
  catalogArgv.push('--json');
  const catalog = parseCliJson(await execSupaflowArgv(catalogArgv, 240000), 'datasources catalog');
  const objects = fs.existsSync(paths.objectsFile)
    ? parseJson(fs.readFileSync(paths.objectsFile, 'utf8'), 'pipeline objects')
    : [];
  if (!Array.isArray(objects)) {
    throw new Error('datasources catalog output file did not contain an object array.');
  }

  const names = availableObjectNames(objects);
  const previewLimit = normalizeObjectPreviewLimit(args.object_preview_limit);
  const warnings: string[] = [];
  if (objects.length === 0) {
    warnings.push(
      'No discovered source objects were found. Refresh the datasource catalog before creating a pipeline.',
    );
  }
  const unavailableCount = objects.length - names.length;
  if (unavailableCount > 0) {
    warnings.push(
      `${unavailableCount} permanently unavailable source object(s) will remain deselected when object_selection.mode is "all".`,
    );
  }

  const plan = {
    schema_version: 2,
    created_at: new Date().toISOString(),
    requested: {
      source: args.source,
      project: args.project,
    },
    workspace,
    source: sourceIdentity.api_name || sourceIdentity.id,
    project: projectIdentity.api_name || projectIdentity.id,
    resolved: {
      source: sourceIdentity,
      project: projectIdentity,
      destination: {
        id: projectIdentity.warehouse_datasource_id,
        name: projectIdentity.warehouse_name,
        connector_name: projectIdentity.warehouse_connector_name,
      },
    },
    init,
    catalog,
    config,
    files: {
      config: paths.configFile,
      reference: paths.referenceFile,
      objects: paths.objectsFile,
      selected_objects: paths.selectedObjectsFile,
    },
  };
  fs.writeFileSync(paths.planFile, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });

  const structuredContent = {
    plan_id: planId,
    plan_dir: paths.dir,
    workspace_id: workspace.id,
    workspace_name: workspace.name,
    source: sourceIdentity.api_name || sourceIdentity.id,
    source_id: sourceIdentity.id,
    source_api_name: sourceIdentity.api_name,
    project: projectIdentity.api_name || projectIdentity.id,
    project_id: projectIdentity.id,
    project_api_name: projectIdentity.api_name,
    destination_id: projectIdentity.warehouse_datasource_id,
    source_name: init.source || '',
    source_type: init.source_type || '',
    destination_name: init.destination || '',
    project_name: init.project || '',
    config,
    config_summary: configSummary(config),
    object_count: names.length,
    objects_preview: names.slice(0, previewLimit),
    objects_truncated: names.length > previewLimit,
    host_files: {
      config: paths.configFile,
      reference: paths.referenceFile,
      objects: paths.objectsFile,
      plan: paths.planFile,
    },
    warnings,
  };

  return toolResult(
    `Prepared pipeline create plan ${planId}. Review config_summary and object scope before calling pipelines_create_from_plan.`,
    structuredContent,
  );
}

async function createPipelineFromPlan(args: ToolArgs) {
  if (args.confirmed !== true) {
    throw new Error('confirmed must be true after explicit user confirmation.');
  }

  const { paths, plan } = loadPlan(args.plan_id);
  const currentWorkspace = await getCurrentWorkspace();
  validatePlanWorkspace(plan, currentWorkspace);
  const currentSource = await resolveDatasourceIdentity(plan.resolved.source.id);
  const currentProject = await resolveProjectIdentity(plan.resolved.project.id);
  validatePlanBinding(plan, {
    workspace: currentWorkspace,
    source: currentSource,
    project: currentProject,
  });
  const baseConfig =
    plan.config || parseJson(fs.readFileSync(paths.configFile, 'utf8'), 'pipeline config');
  const finalConfig = applyConfigPatch(baseConfig, args.config_patch || {});
  fs.writeFileSync(paths.configFile, JSON.stringify(finalConfig, null, 2) + '\n', 'utf8');

  const objects = parseJson(fs.readFileSync(paths.objectsFile, 'utf8'), 'pipeline objects');
  if (!Array.isArray(objects)) {
    throw new Error('Prepared object file did not contain an object array.');
  }

  const selection = applyObjectSelection(objects, args.object_selection);
  fs.writeFileSync(
    paths.selectedObjectsFile,
    JSON.stringify(selection.objects, null, 2) + '\n',
    'utf8',
  );
  const createArgv = buildPipelineCreateFromPlanArgv({
    name: args.name,
    description: args.description,
    source: plan.resolved.source.id,
    project: plan.resolved.project.id,
    configFile: paths.configFile,
    objectsFile: paths.selectedObjectsFile,
    confirmSchemaReuse: args.confirm_schema_reuse === true,
  });

  const created = parseCliJson(await execSupaflowArgv(createArgv, 180000), 'pipelines create');

  let verification: {
    status: string;
    selected_count: number | null;
    excluded_count: number | null;
    selected_preview: string[];
    error: string | null;
  } = {
    status: 'not_verified',
    selected_count: null,
    excluded_count: null,
    selected_preview: [],
    error: null,
  };
  try {
    const verifyIdentifier = created.api_name || created.id;
    const verifyOut = await execSupaflowArgv(
      ['pipelines', 'schema', 'list', verifyIdentifier, '--json'],
      120000,
    );
    const schema = parseCliJson(verifyOut, 'pipelines schema list');
    if (Array.isArray(schema)) {
      const selected = schema
        .filter((o) => o.selected !== false)
        .map((o) => o.fully_qualified_name);
      verification = {
        status: 'verified',
        selected_count: selected.length,
        excluded_count: null,
        selected_preview: selected.slice(0, DEFAULT_OBJECT_PREVIEW_LIMIT),
        error: null,
      };
    } else {
      verification.error = 'Schema verification did not return an array.';
    }
  } catch (err) {
    verification.error = err instanceof Error ? err.message : String(err);
  }

  const structuredContent = {
    plan_id: args.plan_id,
    pipeline: created,
    config_summary: configSummary(finalConfig),
    object_selection: {
      mode: selection.mode,
      selected_count: selection.selected.length,
      total_count: availableObjectNames(objects).length,
      selected_preview: selection.selected.slice(0, DEFAULT_OBJECT_PREVIEW_LIMIT),
      objects_file: paths.selectedObjectsFile,
    },
    verification,
  };

  return toolResult(
    `Created pipeline ${created.api_name || created.name || created.id}. Verification status: ${verification.status}.`,
    structuredContent,
  );
}

export function listToolDefinitions() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema ?? emptyInputSchema,
    outputSchema: t.outputSchema,
    annotations: {
      readOnlyHint: !!t.readOnly,
      destructiveHint: !!t.destructive,
      idempotentHint: !!t.readOnly,
      openWorldHint: true,
    },
  }));
}

export function createServer(era: 'legacy' | 'modern', skills: ServerExtension) {
  const prompts = enrollmentPrompts();
  const { server } = new McpServer(
    { name: 'supaflow', version: SERVER_VERSION },
    {
      extensions: [skills],
      requestState: { verify: prompts.verify },
      instructions:
        'Use dbt_projects_import for Git projects, dbt_git_status before branch edits, and dbt_files_list/get/save for source. Queue individual jobs with dbt_compile, dbt_run and dbt_test, wait for the job with jobs_status, then inspect each test with dbt_run_results. Use dbt_docs_get, dbt_lineage, dbt_catalog and dbt_preview for exploration.',
    },
  );

  // Keep the existing low-level tool handlers, including enrollment confirmation.
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler('tools/list', async () => {
    let access: Partial<ModelAccess> = {};
    try {
      access = parseCliJson(await execSupaflowArgv(['models','list','--capabilities','--json'], 15000), 'models list');
    } catch {
      // Unauthenticated clients can still discover setup and sign-in tools.
    }
    return { tools: listToolDefinitions().filter(t =>
      !Object.hasOwn(modelTools,t.name) || canAuthor(t.name as ModelTool, access)) };
  });

  server.setRequestHandler('tools/call', async (req, { mcpReq }) => {
    const { name, arguments: args = {} } = req.params;
    const spec = BY_NAME.get(name);
    if (!spec) {
      return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
    }
    try {
      mcpReq.signal.throwIfAborted();
      const enrollment = name === 'agent_start' && args.enroll === true;
      const hasState = mcpReq.requestState() !== undefined;
      const hasResponse = mcpReq.inputResponses !== undefined || !!mcpReq.droppedInputResponseKeys?.length;
      if ((hasState || hasResponse) && (!enrollment || !hasState)) {
        throw new Error('Unexpected confirmation. Stop and review the target.');
      }
      if (enrollment) {
        const envelope: { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined = mcpReq.envelope;
        const capabilities = era === 'modern'
          ? envelope?.[CLIENT_CAPABILITIES_META_KEY]
          : server.getClientCapabilities();
        // A bare elicitation declaration implies a form. URL-only clients cannot confirm.
        const elicitation = capabilities?.elicitation;
        const supportsForm = !!elicitation && (!!elicitation.form || !elicitation.url);
        return await enrollAgent(
          args, buildSupaflowArgv(name, args), mcpReq, prompts, supportsForm, spec.timeoutMs,
        );
      }
      if (spec.handler) {
        validateToolInput(spec, args);
        return server.projectCallToolResult(await spec.handler(args), spec.outputSchema);
      }
      const out = await runSupaflow(spec, args, mcpReq.signal);
      return { content: [{ type: 'text', text: out || '(no output)' }] };
    } catch (err) {
      // CLI errors emit {"error":{code,message}} on stdout with a non-zero exit.
      const e = err as {
        stdout?: { toString(): string };
        stderr?: { toString(): string };
        message?: string;
      };
      const body =
        e?.stdout?.toString?.().trim() ||
        e?.stderr?.toString?.().trim() ||
        e?.message ||
        String(err);
      return { isError: true, content: [{ type: 'text', text: body }] };
    }
  });

  return server;
}

export async function main(overrides: { env?: Record<string, string>; argv?: string[] } = {}) {
  CHILD_OVERRIDE_ENV = overrides.env ?? {};
  CHILD_OVERRIDE_ARGV = overrides.argv ?? [];
  const { SkillsExtension, memorySkillFiles } = await import('@modelcontextprotocol/server/ext/skills');
  const { default: files } = await import('./mcpSkills.generated.json', { with: { type: 'json' } });
  const skills = await SkillsExtension.load(memorySkillFiles(files), { strict: true });
  serveStdio(({ era }) => createServer(era, skills));
}
