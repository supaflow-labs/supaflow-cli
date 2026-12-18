import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CliConfig } from '../src/types/index.js';
import { registerAuthCommands } from '../src/commands/auth.js';

const { state } = vi.hoisted(() => ({ state: { config: {} as CliConfig } }));
vi.mock('../src/lib/config.js', async (original) => ({
  ...(await original<typeof import('../src/lib/config.js')>()),
  readConfig: () => state.config,
}));
let output: ReturnType<typeof vi.spyOn>;
const request = vi.fn();
beforeEach(() => {
  state.config = {
    api_key: 'stored-test-key',
    workspace_id: 'stored-workspace',
    workspace_name: 'Stored workspace',
  };
  vi.stubEnv('SUPAFLOW_API_KEY', '');
  vi.stubEnv('SUPAFLOW_APP_URL', 'http://localhost:3000/');
  vi.stubEnv('SUPAFLOW_SUPABASE_URL', '');
  vi.stubEnv('SUPAFLOW_SUPABASE_ANON_KEY', '');
  vi.stubEnv('SUPAFLOW_WORKSPACE_ID', 'env-workspace');
  vi.stubGlobal('fetch', request.mockReset());
  output = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run(args: string[] = [], verify = false, json = true) {
  const program = new Command()
    .option('--json')
    .option('--api-key <key>')
    .option('--supabase-url <url>')
    .option('--workspace <id>');
  registerAuthCommands(program);
  await program.parseAsync([
    'node',
    'supaflow',
    ...(json ? ['--json'] : []),
    ...args,
    'auth',
    'status',
    ...(verify ? ['--verify'] : []),
  ]);
}

async function status(args: string[] = [], verify = false) {
  await run(args, verify);
  return JSON.parse(String(output.mock.calls[0][0]));
}

it('reports explicit credentials and workspace ahead of environment and config', async () => {
  vi.stubEnv('SUPAFLOW_API_KEY', 'env-test-key');
  expect(
    await status(['--api-key', 'flag-test-key', '--workspace', 'flag-workspace']),
  ).toMatchObject({
    authenticated: true,
    method: 'api_key',
    source: 'flag',
    workspace_id: 'flag-workspace',
    workspace_source: 'flag',
    workspace_name: '(from flag)',
  });
  expect(request).not.toHaveBeenCalled();
});

it('reports environment workspace and credential ahead of stored defaults', async () => {
  vi.stubEnv('SUPAFLOW_API_KEY', 'env-test-key');
  expect(await status()).toMatchObject({
    source: 'env',
    workspace_id: 'env-workspace',
    workspace_source: 'env',
    workspace_name: '(from env)',
  });
});
it('recognizes an explicit key without any stored login', async () => {
  state.config = {};
  expect(await status(['--api-key', 'flag-test-key'])).toMatchObject({
    authenticated: true,
    method: 'api_key',
    source: 'flag',
  });
});

it('makes offline status explicit and shows how to request the account in the terminal', async () => {
  await run([], false, false);
  const text = output.mock.calls.flat().join('\n');
  expect(text).toContain('Configured');
  expect(text).toContain('supaflow auth status --verify');
  expect(request).not.toHaveBeenCalled();
});

function bootstrap(fields: Record<string, unknown> = {}) {
  request.mockResolvedValueOnce(
    Response.json({
      token: 'fixture-session',
      supabase_url: 'https://regional.example.test',
      supabase_anon_key: 'fixture-anon',
      org_id: 'org_demo',
      organization_name: 'Demo Organization',
      user_id: 'user_demo',
      principal_type: 'user',
      ...fields,
    }),
  );
}

async function verificationError(args: string[] = []) {
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('command failed');
  });
  await expect(status(args, true)).rejects.toThrow('command failed');
  const value = JSON.parse(String(output.mock.calls[0][0]));
  expect(value).not.toHaveProperty('verified');
  return value.error;
}

it('verifies the effective key and workspace via the app and regional session without exposing credentials', async () => {
  vi.stubEnv('SUPAFLOW_API_KEY', 'env-test-key');
  bootstrap({ principal_type: 'organization_api_key' });
  request.mockResolvedValueOnce(Response.json([{ id: 'flag-workspace', name: 'Live workspace' }]));
  const value = await status(['--api-key', 'flag-test-key', '--workspace', 'flag-workspace'], true);
  expect(value).toEqual({
    authenticated: true,
    verified: true,
    method: 'api_key',
    source: 'flag',
    app_url: 'http://localhost:3000',
    principal_type: 'organization_api_key',
    user_id: null,
    created_by_user_id: 'user_demo',
    organization_id: 'org_demo',
    organization_name: 'Demo Organization',
    workspace_source: 'flag',
    workspace_id: 'flag-workspace',
    workspace_name: 'Live workspace',
    workspace_status: 'accessible',
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0][0]).toBe('http://localhost:3000/api/cli/bootstrap');
  expect(request.mock.calls[0][1]).toMatchObject({
    method: 'POST',
    headers: { Authorization: 'Bearer flag-test-key' },
    body: JSON.stringify({ include_identity: true }),
  });
  const workspaceUrl = new URL(request.mock.calls[1][0]);
  expect(workspaceUrl.pathname).toBe('/rest/v1/workspaces_with_access');
  expect(workspaceUrl.searchParams.get('id')).toBe('eq.flag-workspace');
  expect(workspaceUrl.searchParams.get('state')).toBe('neq.deleted');
  expect(new Headers(request.mock.calls[1][1].headers).get('Authorization')).toBe(
    'Bearer fixture-session',
  );
});

it('verifies OAuth with no workspace and reports a personal account explicitly', async () => {
  vi.stubEnv('SUPAFLOW_WORKSPACE_ID', undefined);
  state.config = {
    oauth: {
      access_token: 'fixture-access',
      refresh_token: 'fixture-refresh',
      expires_at: Date.now() + 600_000,
      app_origin: 'http://localhost:3000',
      issuer: 'https://issuer.example.test',
      client_id: 'fixture-cli',
    },
  };
  bootstrap({ org_id: null, organization_name: null });
  expect(await status([], true)).toEqual({
    authenticated: true,
    verified: true,
    method: 'oauth',
    source: 'config',
    app_url: 'http://localhost:3000',
    principal_type: 'user',
    user_id: 'user_demo',
    organization_id: null,
    organization_name: null,
    workspace_id: null,
    workspace_source: 'none',
    workspace_name: null,
    workspace_status: 'not_selected',
  });
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-access');
});

it.each([
  [[], 200, 'inaccessible'],
  [{ message: 'private upstream detail' }, 403, 'unknown'],
  [[{ id: 'another-id', name: 'Other workspace' }], 200, 'unknown'],
] as const)(
  'reports workspace lookup %j (%i) as %s without showing a cached name',
  async (rows, code, expected) => {
    vi.stubEnv('SUPAFLOW_WORKSPACE_ID', undefined);
    bootstrap({ organization_name: null });
    request.mockResolvedValueOnce(Response.json(rows, { status: code }));
    const value = await status([], true);
    expect(value).toMatchObject({
      verified: true,
      organization_id: 'org_demo',
      organization_name: null,
      workspace_id: 'stored-workspace',
      workspace_source: 'config',
      workspace_status: expected,
      workspace_name: null,
    });
    expect(JSON.stringify(value)).not.toMatch(/Stored workspace|Other workspace|private upstream/);
  },
);

it('shows the organization, creator and selected workspace clearly in terminal output', async () => {
  bootstrap({ principal_type: 'organization_api_key' });
  request.mockResolvedValueOnce(Response.json([{ id: 'env-workspace', name: 'Workspace A' }]));
  await run([], true, false);
  const text = output.mock.calls.flat().join('\n');
  expect(text).toContain('Organization: Demo Organization (org_demo)');
  expect(text).toContain('Organization API key created by: user_demo');
  expect(text).toContain('Workspace: Workspace A (env-workspace) [source: env]');
  expect(text).not.toMatch(/fixture-session|fixture-anon|stored-test-key|User:/);
});

it('does not present a failed bootstrap as configured authentication or echo upstream text', async () => {
  request.mockResolvedValueOnce(
    Response.json({ error: 'private upstream detail' }, { status: 401 }),
  );
  expect((await verificationError()).message).toBe('Bootstrap failed (401)');
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  { principal_type: undefined },
  { user_id: '' },
  { org_id: undefined },
  { org_id: null, principal_type: 'organization_api_key' },
])('rejects incomplete or ambiguous identity metadata %j', async (fields) => {
  bootstrap(fields);
  expect((await verificationError()).message).toContain('verifiable identity');
  expect(request).toHaveBeenCalledOnce();
});

it('does not send a direct Supabase key to the app when asked to verify it', async () => {
  vi.stubEnv('SUPAFLOW_SUPABASE_URL', 'https://override.example.test');
  vi.stubEnv('SUPAFLOW_SUPABASE_ANON_KEY', 'fixture-anon');
  expect((await verificationError()).message).toContain('direct Supabase override');
  expect(request).not.toHaveBeenCalled();
});

it('does not verify when no login is configured', async () => {
  state.config = {};
  expect((await verificationError()).code).toBe('NOT_AUTHENTICATED');
  expect(request).not.toHaveBeenCalled();
});

it('rejects an OAuth session for another app without a network call', async () => {
  state.config = {
    oauth: {
      access_token: 'fixture-access',
      refresh_token: 'fixture-refresh',
      expires_at: Date.now() + 600_000,
      app_origin: 'https://other.example.test',
      issuer: 'https://issuer.example.test',
      client_id: 'fixture-cli',
    },
  };
  expect((await verificationError()).message).toContain('another Supaflow app');
  expect(request).not.toHaveBeenCalled();
});
