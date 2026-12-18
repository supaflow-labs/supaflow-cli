import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentsCommands } from '../src/commands/agents.js';
import { ExecError, type ExecRunner } from '../src/lib/docker.js';

const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock('../src/lib/middleware.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/middleware.js')>()),
  withAuth:
    (handler: (...args: unknown[]) => Promise<void>) =>
    async (...args: unknown[]) => {
      const cmd = args.at(-1) as Command;
      await handler(
        { supabase: db, workspaceId: 'selected-workspace', outputOptions: cmd.optsWithGlobals() },
        ...args.slice(0, -1),
      );
    },
}));

const identity = {
  instance_identifier: 'private-1',
  tenant_id: 'tenant-1',
  agent_id: 'agent-1',
  cloud_provider: 'aws',
  region: 'us-east-1',
  signing_identity_id: 'fixture-signing-identity',
};
const row = {
  agent_id: identity.agent_id,
  agent_identifier: identity.instance_identifier,
  tenant_id: identity.tenant_id,
  lifecycle_status: 'active',
  connectivity_status: 'connected',
  last_heartbeat_at: '2026-11-14T12:00:00Z',
  seconds_since_heartbeat: 3,
};
const query = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn() };
const missing = new ExecError('No such volume: customer-data', { code: 1 });
const denied = new ExecError('fixture-sensitive-inspect-error', { code: 125 });
const empty = new ExecError('cat failed', {
  code: 1,
  stderr: 'cat: /data/identity.json: No such file or directory',
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  db.from.mockReturnValue(query);
  query.select.mockReturnThis();
  query.eq.mockReturnThis();
  query.maybeSingle.mockResolvedValue({ data: row });
});
afterEach(() => vi.restoreAllMocks());

async function status({
  state = 'missing',
  volume = true,
  probe = JSON.stringify(identity),
  identifier = identity.instance_identifier,
  human = false,
}: {
  state?: 'running' | 'exited' | 'missing';
  volume?: boolean | ExecError;
  probe?: string | ExecError;
  identifier?: string;
  human?: boolean;
} = {}) {
  const calls: string[][] = [];
  const run: ExecRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = args.join(' ');
    if (key.startsWith('inspect --format {{.State.Status}}')) {
      if (state === 'missing') throw new ExecError('No such container: customer', { code: 1 });
      return { stdout: `${state} custom:latest sha256:custom 2026-11-14T11:00:00Z`, stderr: '' };
    }
    if (key.startsWith('inspect --format {{.Id}}')) {
      return {
        stdout: `id|RESOURCE_INSTANCE_ID=${identifier};SECRET=fixture-private;`,
        stderr: '',
      };
    }
    if (key === 'volume inspect customer-data') {
      if (volume instanceof ExecError) throw volume;
      if (!volume) throw missing;
      return { stdout: '[]', stderr: '' };
    }
    if (args[0] === 'run') {
      if (probe instanceof ExecError) throw probe;
      return { stdout: probe, stderr: '' };
    }
    throw new Error(`Unexpected call: ${key}`);
  };
  const program = new Command().option('--json');
  registerAgentsCommands(program, run);
  await program.parseAsync([
    'node',
    'test',
    'agent',
    'status',
    '--name',
    'customer',
    ...(human ? [] : ['--json']),
  ]);
  const output = vi.mocked(console.log).mock.calls.flat().join('\n');
  expect(output).not.toMatch(/fixture-|signing_identity_id|instance_identifier|tenant_id/);
  expect(
    calls.every(
      ([cmd, action]) => cmd === 'docker' && ['inspect', 'volume', 'run'].includes(action),
    ),
  ).toBe(true);
  const probes = calls.filter(([, action]) => action === 'run');
  expect(probes).toHaveLength(volume === true ? 1 : 0);
  if (probes.length) {
    expect(probes[0]).toEqual([
      'docker',
      'run',
      '--rm',
      '--pull=never',
      '--entrypoint',
      'cat',
      '--network=none',
      '--read-only',
      '--mount',
      'type=volume,source=customer-data,target=/data,readonly,volume-nocopy',
      'supaflow/supaflow-agent:latest',
      '/data/identity.json',
    ]);
  }
  return human ? output : JSON.parse(output);
}

describe('agent status', () => {
  it.each([
    [{}, true],
    [{ connectivity_status: 'idle' }, true],
    [{ connectivity_status: 'disconnected' }, false],
    [{ connectivity_status: 'connecting' }, false],
    [{ connectivity_status: 'stale' }, false],
    [{ connectivity_status: 'lost' }, false],
    [{ connectivity_status: null }, null],
    [{ connectivity_status: 'unexpected' }, null],
    [{ lifecycle_status: 'registered' }, false],
    [{ lifecycle_status: 'pending_approval' }, false],
    [{ lifecycle_status: 'approved' }, false],
    [{ lifecycle_status: 'suspended' }, false],
    [{ lifecycle_status: 'terminated' }, false],
    [{ lifecycle_status: 'deactivated' }, false],
    [{ lifecycle_status: 'unexpected' }, null],
    [{ seconds_since_heartbeat: 89 }, true],
    [{ seconds_since_heartbeat: 90 }, false],
    [{ seconds_since_heartbeat: null }, null],
    [{ seconds_since_heartbeat: -1 }, null],
    [{ last_heartbeat_at: null }, null],
    [{ last_heartbeat_at: 'invalid' }, null],
    [{ last_heartbeat_at: '2026-11-14T10:59:00Z' }, false],
  ] as const)('reports current job eligibility for %j', async (fields, expected) => {
    query.maybeSingle.mockResolvedValue({ data: { ...row, ...fields } });
    const result = await status({ state: 'running' });
    expect(result.can_receive_jobs).toBe(expected);
    expect(result.reason).toEqual(expected ? null : expect.stringMatching(/\S/));
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining('seconds_since_heartbeat'));
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('explains why an approved but disconnected agent cannot receive jobs in text mode', async () => {
    query.maybeSingle.mockResolvedValue({ data: { ...row, connectivity_status: 'disconnected' } });
    const result = await status({ state: 'running', human: true });
    expect(result).toContain('Agent registration status: approved');
    expect(result).toContain('Can receive jobs: no. Agent is disconnected.');
  });

  it('leaves eligibility unknown for a conflicting identity on a running container', async () => {
    expect(await status({ state: 'running', identifier: 'another' })).toMatchObject({
      agent_registration_status: 'unknown', can_receive_jobs: null,
    });
  });

  it.each([
    ['registered', 'pending_approval'],
    ['pending_approval', 'pending_approval'],
    ['active', 'approved'],
    ['approved', 'approved'],
    ['suspended', 'suspended'],
    ['terminated', 'terminated'],
    ['deactivated', 'deactivated'],
    ['unrecognized', 'unknown'],
  ])('reports registration for %s independently of Docker and connectivity', async (lifecycle, expected) => {
    query.maybeSingle.mockResolvedValue({ data: { ...row, lifecycle_status: lifecycle, connectivity_status: 'offline' } });
    const result = await status();
    expect(result).toMatchObject({
      agent_registration_status: expected,
      lifecycle_status: lifecycle,
      connectivity_status: 'offline',
    });
    expect(result).not.toHaveProperty('approval_granted_by_request');
    expect(result).not.toHaveProperty('approved');
  });

  it.each(['running', 'exited', 'missing'] as const)(
    'verifies retained identity with a %s container',
    async (state) => {
      expect(await status({ state })).toEqual({
        workspace_id: 'selected-workspace',
        container: 'customer',
        container_status: state,
        image: state === 'missing' ? null : 'custom:latest',
        volume: 'customer-data',
        identity_volume_exists: true,
        identity_state: 'retained',
        agent_registration_status: 'approved',
        agent_id: row.agent_id,
        lifecycle_status: row.lifecycle_status,
        connectivity_status: row.connectivity_status,
        last_heartbeat_at: row.last_heartbeat_at,
        can_receive_jobs: state === 'running',
        reason: state === 'running' ? null : 'Agent container is not running.',
      });
      expect(db.from).toHaveBeenCalledWith('agent_monitoring');
      expect(query.eq).toHaveBeenCalledWith('agent_identifier', identity.instance_identifier);
      expect(db.rpc).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['absent', false, { volume: false }],
    ['missing', true, { probe: empty }],
    ['corrupt', true, { probe: '{bad' }],
    ['unknown', true, { probe: denied }],
    ['unknown', null, { volume: denied }],
  ] as const)(
    'reports %s identity without inferring registration (volume %s)',
    async (state, exists, opts) => {
      expect(await status(opts)).toMatchObject({
        volume: 'customer-data',
        identity_volume_exists: exists,
        identity_state: state,
        agent_registration_status: 'not_checked',
        agent_id: null,
      });
      expect(db.from).not.toHaveBeenCalled();
      expect(db.rpc).not.toHaveBeenCalled();
    },
  );

  it('preserves the running container lookup if the probe image is unavailable', async () => {
    expect(await status({ state: 'running', probe: denied })).toMatchObject({
      identity_state: 'unknown',
      agent_registration_status: 'approved',
      agent_id: row.agent_id,
    });
  });

  it('never substitutes a different identity for a mismatched container or volume', async () => {
    expect(await status({ state: 'exited', identifier: 'other' })).toMatchObject({
      agent_registration_status: 'unknown',
      agent_id: null,
    });
    expect(db.from).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { data: { ...row, tenant_id: 'other' } },
    { data: { ...row, agent_identifier: 'other' } },
    { data: { ...row, agent_id: null } },
    { data: { ...row, agent_id: 'replacement' } },
    { error: new Error('fixture-query-error') },
  ])('does not trust a conflicting or failed monitoring lookup', async (response) => {
    query.maybeSingle.mockResolvedValue(response);
    expect(await status()).toMatchObject({ agent_registration_status: 'unknown', agent_id: null });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('does not treat an absent monitoring row as deactivation without a persisted agent ID', async () => {
    query.maybeSingle.mockResolvedValue({ data: null });
    db.rpc.mockResolvedValueOnce({ data: identity.tenant_id });
    expect(await status({ probe: JSON.stringify({ ...identity, agent_id: null }) })).toMatchObject({
      identity_state: 'retained',
      agent_registration_status: 'not_visible',
      agent_id: null,
    });
    expect(db.rpc.mock.calls).toEqual([['get_tenant_id']]);
  });

  it('confirms deactivation only through the persisted ID in the authenticated tenant', async () => {
    query.maybeSingle.mockResolvedValue({ data: null });
    db.rpc.mockResolvedValueOnce({ data: identity.tenant_id }).mockResolvedValueOnce({
      data: { tenant_id: identity.tenant_id, lifecycle_status: 'deactivated' },
    });
    expect(await status()).toMatchObject({
      agent_registration_status: 'deactivated',
      agent_id: row.agent_id,
      lifecycle_status: 'deactivated',
      connectivity_status: null,
      last_heartbeat_at: null,
    });
    expect(db.rpc.mock.calls).toEqual([
      ['get_tenant_id'],
      ['get_agent_status', { p_agent_id: row.agent_id }],
    ]);
  });

  it('does not ask for status in the wrong tenant', async () => {
    query.maybeSingle.mockResolvedValue({ data: null });
    db.rpc.mockResolvedValueOnce({ data: 'other' });
    expect(await status()).toMatchObject({ agent_registration_status: 'unknown', agent_id: null });
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not_visible', { data: null }],
    ['unknown', { data: { tenant_id: 'other', lifecycle_status: 'deactivated' } }],
    ['unknown', { data: { tenant_id: identity.tenant_id, lifecycle_status: 'active' } }],
    ['unknown', { error: new Error('fixture-rpc-error') }],
  ])('keeps unresolved server state %s', async (expected, response) => {
    query.maybeSingle.mockResolvedValue({ data: null });
    db.rpc.mockResolvedValueOnce({ data: identity.tenant_id }).mockResolvedValueOnce(response);
    expect(await status()).toMatchObject({
      agent_registration_status: expected,
      agent_id: null,
      lifecycle_status: null,
    });
  });

  it('does not advise fresh enrollment when the container is missing', async () => {
    const output = await status({ human: true });
    expect(output).toContain('selected-workspace');
    expect(output).toContain('customer-data');
    expect(output).toContain('retained');
    expect(output).toContain('Agent registration status: approved');
    expect(output).not.toMatch(/agent start|not registered/);
  });
});
