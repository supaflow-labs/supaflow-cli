export interface DbtInterface {
  tool: string;
  command: string;
  description: string;
  readOnly: boolean;
  required: string[];
  optional: string[];
  positional?: string[];
  destructive?: boolean;
}
const commandDescriptions = {
  parse: 'Parse the project and validate its manifest.',
  list: 'List matching project resources.',
  compile: 'Compile selected nodes to SQL. Project macros can execute SQL and change warehouse data during compilation.',
  seed: 'Load selected seed files into warehouse tables. A full refresh can replace tables.',
  run: 'Materialize selected models in the warehouse. A full refresh can replace tables.',
  test: 'Run selected data tests. Configured tests can replace stored failure tables.',
  snapshot: 'Update snapshot history in the warehouse.',
  build: 'Build selected seeds, snapshots and models and run tests. A full refresh can replace tables.',
  docs_generate: 'Compile and publish project documentation and catalog artifacts. Project macros can change warehouse data during compilation.',
  source_freshness: 'Check selected sources against their configured freshness thresholds.',
};
export const dbtInterfaces: DbtInterface[] = [
  ...Object.entries(commandDescriptions).map(([command, description]) => ({
    tool: 'dbt_' + command,
    command: command.replaceAll('_', '-'),
    description: description + ' Returns a job ID.',
    readOnly: false,
    destructive: ['compile', 'seed', 'run', 'test', 'snapshot', 'build', 'docs_generate'].includes(command),
    required: ['project_id'],
    optional: [
      ...(command === 'parse' ? [] : ['select', 'exclude']),
      ...(command === 'list' ? [] : ['threads']),
      'vars',
      ...(['seed', 'run', 'build'].includes(command) ? ['full_refresh'] : []),
    ],
  })),
  {
    tool: 'dbt_projects_list',
    command: 'projects list',
    description: 'List accessible dbt projects.',
    readOnly: true,
    required: [],
    optional: ['limit', 'offset'],
  },
  {
    tool: 'dbt_projects_get',
    command: 'projects get',
    description: 'Read a dbt project.',
    readOnly: true,
    required: ['project_id'],
    optional: [],
  },
  {
    tool: 'dbt_files_list',
    command: 'files list',
    description: 'List project files and the current revision.',
    readOnly: true,
    required: ['project_id'],
    optional: [],
  },
  {
    tool: 'dbt_files_get',
    command: 'files get',
    description: 'Read one project file and its revision.',
    readOnly: true,
    required: ['project_id', 'path'],
    optional: [],
    positional: ['project_id', 'path'],
  },
  {
    tool: 'dbt_files_save',
    destructive: true,
    command: 'files save',
    description: 'Create or overwrite one project source file at the expected revision.',
    readOnly: false,
    required: ['project_id', 'path', 'content', 'expected_revision'],
    optional: [],
    positional: ['project_id', 'path'],
  },
  {
    tool: 'dbt_run_results',
    command: 'runs results',
    description:
      'Read per-node outcomes and compiled SQL, preview rows, or source freshness for a specific job. Read compiled_sql on nodes; compiled contains additional manifest SQL. Set include_logs for published dbt output.',
    readOnly: true,
    required: ['job_id'],
    optional: ['include_logs'],
    positional: ['job_id'],
  },
  {
    tool: 'dbt_projects_import',
    command: 'projects import',
    description: 'Create a new project from a Git repository and queue its initial checkout. Existing projects and the remote repository are unchanged.',
    readOnly: false,
    required: ['name', 'api_name', 'warehouse_datasource_id', 'remote_url', 'default_ref'],
    optional: ['target_namespace', 'project_subdirectory', 'credential_id', 'description'],
  },
  {
    tool: 'dbt_runs_list',
    command: 'runs list',
    description: 'List project jobs, commands, and their selection and execution options.',
    readOnly: true,
    required: ['project_id'],
    optional: ['limit', 'offset'],
  },
  {
    tool: 'dbt_preview',
    command: 'preview',
    description: 'Preview a saved SQL model.',
    readOnly: false,
    required: ['project_id', 'model_path'],
    optional: [],
  },
  {
    tool: 'dbt_lineage',
    command: 'lineage',
    description: 'Read the model graph from a published docs job.',
    readOnly: true,
    required: ['project_id', 'job_id'],
    optional: [],
  },
  {
    tool: 'dbt_catalog',
    command: 'catalog',
    description:
      'Read warehouse relations or columns. Supply a docs_generate job ID to include published dbt model paths and column descriptions.',
    readOnly: true,
    required: ['project_id'],
    optional: ['relation', 'job_id'],
  },
  {
    tool: 'dbt_docs_get',
    command: 'docs get',
    description: 'Read published model and column documentation.',
    readOnly: true,
    required: ['project_id', 'job_id', 'model_path'],
    optional: [],
  },
  {
    tool: 'dbt_docs_save',
    destructive: true,
    command: 'docs save',
    description: 'Replace the specified model or column descriptions in project YAML at the expected revision.',
    readOnly: false,
    required: ['project_id', 'job_id', 'model_path', 'expected_revision'],
    optional: ['description', 'columns'],
  },
  {
    tool: 'dbt_git_status',
    command: 'git status',
    description: 'Read the current branch, changes, linked accounts and status token.',
    readOnly: true,
    required: ['project_id'],
    optional: ['credential_id'],
  },
  {
    tool: 'dbt_git_diff',
    command: 'git diff',
    description: 'Compare a changed file at the reviewed Git status.',
    readOnly: true,
    required: ['project_id', 'path', 'status_token'],
    optional: [],
  },
  {
    tool: 'dbt_git_switch',
    command: 'git switch',
    description: 'Switch to an existing project branch.',
    readOnly: false,
    required: ['project_id', 'name', 'expected_revision', 'binding_sha256'],
    optional: [],
  },
  {
    tool: 'dbt_git_branch',
    command: 'git branch',
    description: 'Create a personal project branch.',
    readOnly: false,
    required: ['project_id', 'name', 'status_token'],
    optional: [],
  },
  {
    tool: 'dbt_git_commit',
    command: 'git commit',
    description: 'Commit selected changes using their reviewed blob hashes.',
    readOnly: false,
    required: ['project_id', 'message', 'changes', 'credential_id', 'status_token'],
    optional: [],
  },
  {
    tool: 'dbt_git_discard',
    destructive: true,
    command: 'git discard',
    description:
      'Discard selected changes using their reviewed blob hashes. The skill must get explicit user confirmation before this tool call.',
    readOnly: false,
    required: ['project_id', 'changes', 'status_token'],
    optional: [],
  },
  {
    tool: 'dbt_git_pull',
    command: 'git pull',
    description: 'Pull the selected branch using a linked account.',
    readOnly: false,
    required: ['project_id', 'credential_id', 'status_token'],
    optional: [],
  },
  {
    tool: 'dbt_git_push',
    command: 'git push',
    description: 'Push the selected branch using a linked account.',
    readOnly: false,
    required: ['project_id', 'credential_id', 'status_token'],
    optional: [],
  },
];
export const dbtFieldDescriptions: Record<string, string> = {
  content: 'Read UTF-8 content from a file, or - for stdin',
  default_ref: 'Git branch, tag, or commit to import',
  credential_id: 'Linked account ID returned by Git status',
  project_subdirectory: 'Directory containing dbt_project.yml within the repository',
  job_id: 'Job ID for the requested result or docs publication',
  status_token: 'Status token from the Git state you reviewed',
  binding_sha256: 'Repository binding_sha256 from Git status',
  expected_revision: 'Source revision for an edit, or branch workspace_revision for a switch',
  model_path: 'Project-relative path of the saved model SQL file',
  changes:
    'JSON array of reviewed paths, kinds (upsert or delete), expected_working_blob_sha256 and expected_head_blob_sha256',
  columns: 'JSON object mapping column names to their new descriptions',
  relation: 'Fully qualified relation name returned by the warehouse catalog',
};

export function dbtPositionals(spec: DbtInterface): string[] {
  return spec.positional ?? (spec.required.includes('project_id') ? ['project_id'] : []);
}

const positive = { type: 'integer', minimum: 1 };
const uuid = { type: 'string', format: 'uuid' };
const selectors = {
  type: 'array',
  maxItems: 100,
  items: { type: 'string', minLength: 1, maxLength: 1000 },
};
const nullableHash = {
  anyOf: [{ type: 'string', pattern: '^[0-9a-f]{64}$' }, { type: 'null' }],
};
const fieldSchemas: Record<string, Record<string, unknown>> = {
  project_id: uuid,
  warehouse_datasource_id: uuid,
  credential_id: uuid,
  job_id: uuid,
  threads: { ...positive, maximum: 32 },
  limit: { ...positive, maximum: 200 },
  offset: { type: 'integer', minimum: 0 },
  expected_revision: positive,
  path: { type: 'string', minLength: 1, maxLength: 2048 },
  remote_url: { type: 'string', minLength: 1, maxLength: 2048 },
  project_subdirectory: { type: 'string' },
  description: { type: 'string' },
  content: { type: 'string', maxLength: 1048576 },
  full_refresh: { type: 'boolean' },
  include_logs: { type: 'boolean' },
  select: selectors,
  exclude: selectors,
  vars: { type: 'object', additionalProperties: true },
  columns: { type: 'object', additionalProperties: { type: 'string' } },
  changes: {
    type: 'array',
    minItems: 1,
    items: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        kind: { type: 'string', enum: ['upsert', 'delete'] },
        expected_working_blob_sha256: nullableHash,
        expected_head_blob_sha256: nullableHash,
      },
      required: ['path', 'kind', 'expected_working_blob_sha256', 'expected_head_blob_sha256'],
      additionalProperties: false,
    },
  },
};
export function dbtFieldSchema(field: string): Record<string, unknown> {
  return fieldSchemas[field] ?? { type: 'string', minLength: 1 };
}

export function dbtFlag(field: string) {
  return '--' + (field === 'content' ? 'file' : field.replaceAll('_', '-'));
}

export function dbtOptionKind(field: string) {
  const { type } = dbtFieldSchema(field);
  if (type === 'object' || field === 'changes') return 'json';
  if (type === 'array') return 'selectors';
  return type;
}
