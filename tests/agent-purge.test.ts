import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerAgentsCommands } from '../src/commands/agents.js';
import { ExecError, type ExecRunner } from '../src/lib/docker.js';

const question = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question, close: () => {} }),
}));
vi.mock('../src/lib/config.js', async (original) => ({
  ...(await original<typeof import('../src/lib/config.js')>()),
  readConfig: () => ({}),
}));
vi.mock('../src/lib/errors.js', async (original) => ({
  ...(await original<typeof import('../src/lib/errors.js')>()),
  handleError: (error: unknown) => {
    throw error;
  },
}));

const agentId = '11111111-1111-4111-8111-111111111111';
const tenant = 'test-tenant';
const identity = {
  agent_id: agentId,
  tenant_id: tenant,
  instance_identifier: 'west-instance',
  signing_identity_id: 'signing-fixture',
  cloud_provider: 'aws',
  region: 'us-east-1',
};
const retired = { tenant_id: tenant, lifecycle_status: 'deactivated' };
const key = {
  tenant_id: tenant,
  version: 1,
  state: 'inactive',
  is_system_key: false,
  is_system_tenant: false,
  public_key_sha256: 'private-fingerprint',
  has_eligible_rotation_agent: false,
};
const purge = ['remove', '--purge', '--confirm-agent-id', agentId, '--yes'];
const preview = ['status', '--check-purge'];
const request = vi.fn();
let replies: Record<string, unknown>;
let missingContainer: boolean;
let probe: string;
let mount: string;
let failed: string;
let incomplete: string;
let changes: string[];
let output: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  question.mockReset();
  vi.stubEnv('SUPAFLOW_API_KEY', 'test-key');
  vi.stubEnv('SUPAFLOW_WORKSPACE_ID', 'workspace');
  vi.stubEnv('SUPAFLOW_SUPABASE_URL', '');
  vi.stubEnv('SUPAFLOW_APP_URL', 'http://localhost:3000');
  output = vi.spyOn(console, 'log').mockImplementation(() => {});
  missingContainer = false;
  failed = incomplete = '';
  mount = 'west-data';
  probe = JSON.stringify(identity);
  changes = [];
  replies = {
    bootstrap: {
      token: 'session-fixture',
      supabase_url: 'https://regional.example.test',
      supabase_anon_key: 'anon-fixture',
    },
    workspaces_with_access: { id: 'workspace', name: 'Test' },
    agent_monitoring: [],
    get_tenant_id: tenant,
    get_agent_status: retired,
    get_tenant_encryption_keys: [key],
    get_datasource_encryption_summary: [],
    get_linked_account_encryption_summary: [],
  };
  vi.stubGlobal(
    'fetch',
    request.mockReset().mockImplementation((url, init) => {
      const endpoint = new URL(String(url));
      const name = endpoint.pathname.split('/').at(-1)!;
      if (!(name in replies) || failed === name) {
        return Response.json({ message: 'unavailable-fixture' }, { status: 403 });
      }
      const data = replies[name];
      const headers = new Headers();
      if (Array.isArray(data) && new Headers(init.headers).get('prefer')?.includes('count=exact')) {
        headers.set('Content-Range', '*/' + (data.length + Number(incomplete === name)));
      }
      return Response.json(data, { headers });
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const docker: ExecRunner = async (_, args) => {
  const cmd = args.join(' ');
  let stdout: string;
  if (cmd.startsWith('inspect --format {{.State')) {
    if (missingContainer) throw new ExecError('No such container: west', { code: 1 });
    stdout = 'exited custom:v1 sha256:custom';
  } else if (cmd.startsWith('inspect --format {{.Id}}'))
    stdout = 'cid|RESOURCE_INSTANCE_ID=west-instance;';
  else if (cmd.startsWith('inspect --type=container')) stdout = 'cid|/west|' + mount;
  else if (cmd.startsWith('volume inspect')) stdout = '[]';
  else if (args[0] === 'run') stdout = probe;
  else {
    changes.push(cmd);
    stdout = '';
  }
  return { stdout, stderr: '' };
};

async function invoke(args: string[]) {
  const program = new Command().option('--json');
  registerAgentsCommands(program, docker);
  await program.parseAsync(['node', 'test', '--json', 'agent', ...args, '--name', 'west']);
  const json = String(output.mock.calls.at(-1)?.[0]);
  expect(json).not.toMatch(/fixture|fingerprint|tenant_id/);
  return JSON.parse(json);
}

it('keeps identity on ordinary removal without login or an encryption check', async () => {
  vi.stubEnv('SUPAFLOW_API_KEY', '');
  expect(await invoke(['remove', '--yes'])).toMatchObject({
    removed_container: true,
    removed_volume: false,
  });
  expect(request).not.toHaveBeenCalled();
  expect(changes).toEqual(['rm -f west']);
});

it('never prompts on a blocked purge and rechecks safety after interactive confirmation', async () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  const interactive = async () => {
    const program = new Command();
    registerAgentsCommands(program, docker);
    await program.parseAsync(['node', 'test', 'agent', ...purge.slice(0, -1), '--name', 'west']);
  };
  try {
    failed = 'get_linked_account_encryption_summary';
    await expect(interactive()).rejects.toThrow(/verify all encryption/);
    expect(question).not.toHaveBeenCalled();
    failed = '';
    question.mockResolvedValueOnce('no');
    await interactive();
    expect(question).toHaveBeenCalledWith(expect.stringContaining(agentId));
    expect(changes).toEqual([]);
    question.mockImplementationOnce(() => {
      missingContainer = true;
      return 'yes';
    });
    await expect(interactive()).rejects.toThrow(/target changed/);
    expect(changes).toEqual([]);
  } finally {
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
});

it.each([
  [['remove'], /--yes/],
  [['remove', '--purge', '--yes'], /--confirm-agent-id/],
  [purge.slice(0, -1), /--yes/],
  [['remove', '--yes', '--confirm-agent-id', agentId], /only valid/],
  [['remove', '--yes', '--purge', '--confirm-agent-id', 'other'], /confirmed agent ID/],
])('refuses incomplete or stale approval %j', async (args, error) => {
  await expect(invoke(args as string[])).rejects.toThrow(error as RegExp);
  expect(changes).toEqual([]);
});

it('previews without writes and rechecks immediately before removal', async () => {
  expect(await invoke(preview)).toMatchObject({
    purge_ready: true,
    purge_blocker: null,
    agent_id: agentId,
  });
  expect(changes).toEqual([]);
  replies.get_linked_account_encryption_summary = [
    { fingerprint: 'private-fingerprint', active_linked_account_count: 1 },
  ];
  await expect(invoke(purge)).rejects.toThrow(/linked account/);
  expect(changes).toEqual([]);
});

it.each([
  'get_tenant_encryption_keys',
  'get_datasource_encryption_summary',
  'get_linked_account_encryption_summary',
])('blocks when %s is denied or truncated', async (name) => {
  failed = name;
  expect(await invoke(preview)).toMatchObject({ purge_ready: false });
  await expect(invoke(purge)).rejects.toThrow(/verify all encryption/);
  failed = '';
  incomplete = name;
  await expect(invoke(purge)).rejects.toThrow(/verify all encryption/);
  expect(changes).toEqual([]);
});

it.each([
  [
    'missing key metadata',
    () => {
      replies.get_tenant_encryption_keys = [];
    },
  ],
  [
    'unknown registration',
    () => {
      replies.get_agent_status = null;
    },
  ],
  [
    'active agent',
    () => {
      replies.get_agent_status = { ...retired, lifecycle_status: 'active' };
    },
  ],
  [
    'another tenant',
    () => {
      replies.get_tenant_id = 'other';
    },
  ],
  [
    'corrupt volume',
    () => {
      probe = '{';
    },
  ],
  [
    'different volume',
    () => {
      mount = 'other-data';
    },
  ],
  [
    'no persisted agent ID',
    () => {
      probe = JSON.stringify({ ...identity, agent_id: null });
    },
  ],
  [
    'unreadable counts',
    () => {
      replies.get_linked_account_encryption_summary = [{ fingerprint: 'private-fingerprint' }];
    },
  ],
  [
    'an unmapped key',
    () => {
      replies.get_datasource_encryption_summary = [
        { fingerprint: 'unmapped', datasource_count: 1 },
      ];
    },
  ],
  [
    'in-use historical key',
    () => {
      replies.get_tenant_encryption_keys = [
        key,
        { ...key, public_key_sha256: 'unrelated', has_eligible_rotation_agent: true },
      ];
      replies.get_datasource_encryption_summary = [
        { fingerprint: 'private-fingerprint', datasource_count: 1, active_datasource_count: 0 },
      ];
    },
  ],
] as const)('leaves both resources intact for %s', async (_, setup) => {
  setup();
  expect(await invoke(preview)).toMatchObject({ purge_ready: false });
  await expect(invoke(purge)).rejects.toThrow();
  expect(changes).toEqual([]);
});

it('accepts migrated resources and a verified eligible peer sharing the exact private key', async () => {
  replies.get_tenant_encryption_keys = [
    { ...key, has_eligible_rotation_agent: true },
    { ...key, is_system_key: true, tenant_id: 'system', public_key_sha256: 'system-fingerprint' },
  ];
  replies.get_datasource_encryption_summary = [
    { fingerprint: 'system-fingerprint', datasource_count: 2 },
  ];
  replies.get_linked_account_encryption_summary = [
    { fingerprint: 'private-fingerprint', active_linked_account_count: 1 },
  ];
  expect(await invoke(purge)).toMatchObject({ removed_container: true, removed_volume: true });
  expect(changes).toEqual(['rm -f cid', 'volume rm west-data']);
  for (const [url] of request.mock.calls)
    expect(String(url)).not.toMatch(/deactivate_agent|datasource_details|configs/);
});

it('protects the current private key even when there are no existing dependencies', async () => {
  const active = { ...key, state: 'active' };
  replies.get_tenant_encryption_keys = [active];
  await expect(invoke(purge)).rejects.toThrow(/current private encryption key/);
  expect(changes).toEqual([]);
  replies.get_tenant_encryption_keys = [
    { ...active, version: 2, public_key_sha256: 'new', has_eligible_rotation_agent: true },
    active,
  ];
  expect(await invoke(purge)).toMatchObject({ removed_volume: true });
});

it('supports a verified retained identity with no container', async () => {
  missingContainer = true;
  expect(await invoke(purge)).toMatchObject({ removed_container: false, removed_volume: true });
  expect(changes).toEqual(['volume rm west-data']);
});
