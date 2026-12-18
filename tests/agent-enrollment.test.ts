import { EventEmitter } from 'node:events';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentsCommands, enrollmentQuestion } from '../src/commands/agents.js';
import { ExecError, type ContainerStatus, type ExecRunner } from '../src/lib/docker.js';

const question = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question, close: () => {} }),
}));
vi.mock('../src/lib/middleware.js', () => ({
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
  instance_identifier: 'retained-west',
  signing_identity_id: 'fixture-identity',
  tenant_id: 'tenant-1',
  agent_id: 'agent-1',
  cloud_provider: 'aws',
  region: 'us-east-1',
};
const enroll = ['--enroll'];
const tokenRpc = 'generate_agent_enrollment_token';
const tokenEnv = 'AGENT_REGISTRATION_TOKEN=fixture-enrollment';
const missingFile = new ExecError('cat failed', {
  code: 1,
  stderr: 'cat: /data/identity.json: No such file or directory',
});

let container: ContainerStatus;
let volume: boolean;
let probe: string | ExecError;
let writes: string[][];
let routing: boolean;
let instance: string;
const started = '2026-12-17T12:00:00.000Z';
const prior = '2026-12-01T12:00:00.000Z';
const fresh = '2026-12-17T12:00:15.000Z';
let startedAt: string;
let inspectionFailed: boolean;
const registration = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('SUPAFLOW_APP_URL', 'http://localhost:3000');
  container = 'missing';
  volume = false;
  probe = JSON.stringify(identity);
  writes = [];
  routing = false;
  instance = identity.instance_identifier;
  startedAt = started;
  inspectionFailed = false;
  registration.mockImplementation((identifier: string) => ({
    agent_id: identity.agent_id,
    agent_identifier: identifier,
    tenant_id: identity.tenant_id,
    lifecycle_status: routing ? 'active' : 'registered',
    connectivity_status: 'connecting',
    last_heartbeat_at: container === 'running' ? fresh : prior,
  }));
  db.rpc.mockImplementation(async (name: string) => {
    if (name === tokenRpc) return { data: { token: 'fixture-enrollment', region: 'us-east-1' } };
    if (name !== 'approve_agent') throw new Error('Unexpected RPC: ' + name);
    routing = true;
    return { data: { success: true, agent_id: identity.agent_id, status: 'approved' }, error: null };
  });
  db.from.mockImplementation(() => ({
    select: vi.fn().mockReturnThis(),
    eq: (_: string, identifier: string) => ({
      maybeSingle: async () => ({ data: registration(identifier) }),
    }),
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const run: ExecRunner = async (cmd, args) => {
  const ok = (stdout: string) => ({ stdout, stderr: '' });
  if (cmd === 'df') return ok('/dev/disk 20000000 100 19999900 1% /');
  expect(cmd).toBe('docker');
  const key = args.join(' ');
  if (['version', '--version'].includes(args[0])) return ok('28.3.2');
  if (key.startsWith('image inspect ')) return ok('[]');
  if (key.startsWith('inspect --format {{.State.Status}}')) {
    if (inspectionFailed) throw new ExecError('fixture inspection failed', { code: 125 });
    if (container === 'missing') throw new ExecError('No such container: west', { code: 1 });
    return ok(container + ' supaflow/supaflow-agent:latest sha256:fixture ' + startedAt);
  }
  if (key.startsWith('inspect --format {{.Id}}')) {
    return ok('cid|RESOURCE_INSTANCE_ID=' + instance + ';');
  }
  if (key === 'volume inspect west-data') {
    if (!volume) throw new ExecError('No such volume: west-data', { code: 1 });
    return ok('[]');
  }
  if (key.startsWith('run --rm ') && args.includes('--read-only')) {
    if (probe instanceof ExecError) throw probe;
    return ok(probe);
  }
  writes.push(args);
  if (key.startsWith('volume create ')) {
    volume = true;
    return ok('west-data');
  }
  if (key.startsWith('run -d ') || key === 'start west') {
    if (args.includes(tokenEnv)) {
      instance = args.find(arg => arg.startsWith('RESOURCE_INSTANCE_ID='))!.split('=')[1];
      probe = JSON.stringify({ ...identity, instance_identifier: instance });
    }
    container = 'running';
    return ok('cid');
  }
  throw new Error('Unexpected Docker operation: ' + args[0]);
};

async function start(flags: string[], { json = true, tty = false } = {}) {
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
  try {
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} }).option('--json');
    registerAgentsCommands(program, run);
    const argv = ['node', 'test', 'agent', 'start', '--name', 'west', ...flags];
    if (json) argv.push('--json');
    await program.parseAsync(argv);
    const output = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(output).not.toContain('fixture-enrollment');
    return json ? JSON.parse(output) : output;
  } finally {
    if (original) Object.defineProperty(process.stdin, 'isTTY', original);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
}

function expectNoChange() {
  expect(db.rpc).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
}

// Keep the test runner's own IPC channel isolated from the simulated CLI child.
function mockParent(answer?: object) {
  const channel = new EventEmitter();
  channel.on('newListener', event => {
    if (event === 'message') queueMicrotask(() => channel.emit('message', answer));
  });
  vi.stubGlobal('process', Object.create(process, {
    connected: { value: !!answer },
    send: { value: vi.fn() },
    disconnect: { value: vi.fn() },
    once: { value: channel.once.bind(channel) },
    removeListener: { value: channel.removeListener.bind(channel) },
  }));
}

function consent(approve = false) {
  return {
    type: 'confirm-enrollment',
    question: enrollmentQuestion('west', 'selected-workspace', undefined, undefined, approve),
    container: 'west',
  };
}

describe('fresh agent enrollment', () => {
  it('rejects the old self-confirmation flag even for a matching target', async () => {
    await expect(start(['--confirm-enrollment', 'west'])).rejects.toThrow(/unknown option/);
    expectNoChange();
  });

  it.each([true, false])('an enrollment request alone cannot grant consent (json=%s)', async json => {
    mockParent();
    await expect(start(['--enroll', '--approve'], { json })).rejects.toThrow(/operator/);
    expectNoChange();
  });

  it.each([
    { container: 'east' },
    { type: 'invalid' },
    { question: enrollmentQuestion('west', 'another-workspace') },
    { question: enrollmentQuestion('west', 'selected-workspace', 'different-image') },
    { question: enrollmentQuestion('west', 'selected-workspace', undefined, 'https://example.invalid') },
    { question: consent(true).question },
  ])('rejects a client decision for a different plan %j', async change => {
    mockParent({ ...consent(), ...change });
    await expect(start(['--enroll','--no-approve'])).rejects.toThrow(/confirmation/);
    expectNoChange();
  });

  it.each([undefined, '--approve', '--no-approve'])(
    'refuses JSON enrollment without separate consent even on a terminal: %s',
    async (flag) => {
      await expect(start(flag ? [flag] : [], { tty: true })).rejects.toThrow(
        /enrollment confirmation/i,
      );
      expect(question).not.toHaveBeenCalled();
      expectNoChange();
    },
  );

  it('refuses a noninteractive text invocation without confirmation', async () => {
    await expect(start([], { json: false })).rejects.toThrow(/enrollment confirmation/i);
    expect(question).not.toHaveBeenCalled();
    expectNoChange();
  });

  it.each(['east', 'West', 'yes', 'y', ''])('rejects a confirmation for %s instead of west', async (name) => {
    question.mockResolvedValueOnce(name);
    await expect(start(['--enroll', '--approve'], { json: false, tty: true })).rejects.toThrow(/cancelled/i);
    expectNoChange();
  });

  it('shows the target and routing impact and honors a declined enrollment', async () => {
    question.mockResolvedValueOnce('no');
    await expect(start(['--enroll', '--approve'], { json: false, tty: true })).rejects.toThrow(/cancelled/i);
    const prompt = question.mock.calls[0][0];
    for (const context of ['west-data', 'selected-workspace', 'approve'])
      expect(prompt).toContain(context);
    expectNoChange();
  });

  it('waits for consent before writes, then asks separately about routing', async () => {
    question
      .mockImplementationOnce(() => {
        expectNoChange();
        return 'west';
      })
      .mockImplementationOnce(() => {
        expect(db.rpc.mock.calls).toEqual([[tokenRpc]]);
        expect(writes[1]).toContain(tokenEnv);
        return 'no';
      });
    await start(enroll, { json: false, tty: true });
    expect(question).toHaveBeenCalledTimes(2);
    expect(db.rpc.mock.calls).toEqual([[tokenRpc]]);
  });

  describe.each(['volume', 'container'])('a new %s appears', (item) => {
    const changeTarget = () => {
      if (item === 'volume') volume = true;
      else container = 'running';
    };

    it('rechecks after a terminal prompt', async () => {
      question.mockImplementationOnce(() => {
        changeTarget();
        return 'west';
      });
      await expect(start(['--enroll', '--no-approve'], { json: false, tty: true })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expectNoChange();
    });

    it('rechecks after token issuance before writing to Docker', async () => {
      db.rpc.mockImplementationOnce(() => {
        changeTarget();
        return { data: { token: 'fixture-enrollment' } };
      });
      mockParent(consent(true));
      await expect(start([...enroll, '--approve'])).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(db.rpc.mock.calls).toEqual([[tokenRpc]]);
      expect(writes).toEqual([]);
    });
  });

  it.each([undefined, '--no-approve', '--approve'])(
    'enrolls the confirmed target with routing flag %s',
    async (flag) => {
      const approve = flag === '--approve';
      mockParent(consent(approve));
      const result = await start(flag ? [...enroll, flag] : enroll);
      expect(question).not.toHaveBeenCalled();
      expect(db.rpc.mock.calls).toEqual([
        [tokenRpc],
        ...(approve ? [['approve_agent', { p_agent_id: identity.agent_id }]] : []),
      ]);
      expect(writes).toHaveLength(2);
      expect(writes[0].slice(0, 2)).toEqual(['volume', 'create']);
      expect(writes[0].at(-1)).toBe('west-data');
      expect(writes[1].slice(0, 2)).toEqual(['run', '-d']);
      expect(writes[1]).toEqual(expect.arrayContaining([tokenEnv, 'west-data:/data', 'west']));
      expect(result).toMatchObject({
        mode: 'enrolled',
        container: 'west',
        approval_granted_by_request: approve,
        agent_registration_status: approve ? 'approved' : 'pending_approval',
        lifecycle_status: approve ? 'active' : 'registered',
        workspace_id: 'selected-workspace',
        container_status: 'running',
        volume: 'west-data',
        identity_state: 'retained',
        connectivity_status: 'connecting',
        can_receive_jobs: false,
        reason: approve ? 'Agent is connecting.' : 'Agent is awaiting approval.',
      });
      expect(writes[1]).toContain('RESOURCE_INSTANCE_ID=' + result.agent_identifier);
    },
  );

  it('does not create a volume if token issuance fails', async () => {
    db.rpc.mockResolvedValueOnce({ error: { message: 'admin required' } });
    mockParent(consent());
    await expect(start(enroll)).rejects.toThrow(/admin/);
    expect(writes).toEqual([]);
  });
});

describe('existing agent state', () => {
  it.each(['--approve', '--no-approve'])('distinguishes existing approval from %s', async flag => {
    volume = true;
    routing = true;
    const result = await start([flag]);
    expect(result).toMatchObject({
      agent_registration_status: 'approved',
      approval_granted_by_request: false,
      lifecycle_status: 'active',
    });
    expect(result).not.toHaveProperty('approved');
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('labels an existing approval in terminal output', async () => {
    volume = true;
    routing = true;
    const output = await start(['--no-approve'], { json: false });
    expect(output).toContain('Agent registration status: approved');
    expect(output).toContain('This request did not grant job routing approval');
    expect(output).toContain('Connectivity: connecting');
    expect(output).toContain('Can receive jobs: no. Agent is connecting.');
  });

  it('does not submit a second approval when the registration is pending approval', async () => {
    volume = true;
    registration.mockImplementation((identifier: string) => ({
      agent_id: identity.agent_id,
      agent_identifier: identifier,
      tenant_id: identity.tenant_id,
      lifecycle_status: 'pending_approval',
      last_heartbeat_at: container === 'running' ? fresh : prior,
    }));
    expect(await start(['--approve'])).toMatchObject({
      agent_registration_status: 'pending_approval',
      approval_granted_by_request: false,
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each([null, { success: false }, { success: true, agent_id: 'other', status: 'approved' }])(
    'does not report approval from an unverified RPC result %j', async data => {
      volume = true;
      db.rpc.mockResolvedValueOnce({ data });
      await expect(start(['--approve'])).rejects.toThrow(/Approval could not be verified/);
      expect(db.rpc).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['running', 'exited', 'missing'] as const)(
    'refuses stale fresh-enrollment approval with a %s container and a retained volume',
    async (state) => {
      container = state;
      volume = true;
      await expect(start([...enroll, '--approve'])).rejects.toThrow(/already exists/i);
      expectNoChange();
    },
  );

  it.each([
    ['running', 'already_running'],
    ['exited', 'resumed'],
    ['missing', 'resumed_from_volume'],
  ] as const)('reuses an existing identity when the container is %s', async (state, mode) => {
    container = state;
    volume = true;
    expect(await start(['--no-approve'])).toMatchObject({
      mode,
      agent_identifier: identity.instance_identifier,
      workspace_id: 'selected-workspace',
      agent_id: identity.agent_id,
      container_status: 'running',
      identity_volume_exists: true,
      connectivity_status: 'connecting',
      last_heartbeat_at: fresh,
      can_receive_jobs: false,
      reason: 'Agent is awaiting approval.',
      approval_granted_by_request: false,
    });
    expect(db.rpc).not.toHaveBeenCalled();
    if (state === 'running') expect(writes).toEqual([]);
    if (state === 'exited') expect(writes).toEqual([['start', 'west']]);
    if (state === 'missing') {
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain('RESOURCE_INSTANCE_ID=' + identity.instance_identifier);
      expect(writes[0].some((arg) => arg.startsWith('AGENT_REGISTRATION_TOKEN='))).toBe(false);
    }
  });

  it.each([
    [missingFile, /without an identity file/i],
    ['{bad', /unreadable/i],
    [new ExecError('volume read failed', { code: 125 }), /volume read failed/i],
  ] as const)(
    'never enrolls over a volume with missing or unreadable identity (%s)',
    async (value, error) => {
      volume = true;
      probe = value;
      await expect(start(['--approve'], { json: false, tty: true })).rejects.toThrow(error);
      expect(question).not.toHaveBeenCalled();
      expectNoChange();
    },
  );
});

describe('agent recovery verification', () => {
  function row(heartbeat: string | null, overrides = {}) {
    return {
      agent_id: identity.agent_id,
      agent_identifier: identity.instance_identifier,
      tenant_id: identity.tenant_id,
      lifecycle_status: 'registered',
      connectivity_status: 'connecting',
      last_heartbeat_at: heartbeat,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    volume = true;
    // Pending signing identities have no persisted agent UUID until approval.
    probe = JSON.stringify({ ...identity, agent_id: undefined });
    registration.mockReturnValue(row(prior));
  });

  it.each(['missing', 'exited', 'running'] as const)(
    'never approves a stale registration when Docker initially reports %s',
    async (state) => {
      container = state;
      const refusal = expect(start(['--approve', '--timeout', '30'])).rejects.toThrow(
        /recovery could not be verified.*heartbeat.*preserve/i,
      );
      await vi.advanceTimersByTimeAsync(30000);
      await refusal;
      expect(db.rpc).not.toHaveBeenCalled();
      expect(question).not.toHaveBeenCalled();
      expect(writes.some(args => args.includes('rm') || args.includes(tokenEnv))).toBe(false);
    },
  );

  it.each([
    null,
    'unparseable',
    '2026-12-01T11:59:59Z',
    '2026-12-01T07:00:00-05:00',
    '2026-12-17T11:59:59Z', // A late write from the previous run, newer than the snapshot.
    started,
  ])(
    'waits past %s until the same pending agent reports a newer heartbeat',
    async (heartbeat) => {
      registration.mockReturnValueOnce(row(prior)).mockReturnValueOnce(row(heartbeat))
        .mockReturnValueOnce(row(fresh)).mockReturnValue(row(fresh, { lifecycle_status: 'approved' }));
      const result = start(['--approve']);
      await vi.advanceTimersByTimeAsync(4999);
      expect(db.rpc).not.toHaveBeenCalled();
      expect(registration).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ mode: 'resumed_from_volume', agent_registration_status: 'approved', approval_granted_by_request: true });
      expect(db.rpc.mock.calls).toEqual([['approve_agent', { p_agent_id: identity.agent_id }]]);
    },
  );

  it('requires an advance even if the stored timestamp was already ahead of Docker', async () => {
    registration.mockReturnValueOnce(row(fresh)).mockReturnValueOnce(row(fresh))
      .mockReturnValueOnce(row('2026-12-17T12:00:30Z'))
      .mockReturnValue(row('2026-12-17T12:00:30Z', { lifecycle_status: 'active' }));
    const result = start(['--approve']);
    await vi.advanceTimersByTimeAsync(4999);
    expect(db.rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ agent_registration_status: 'approved', approval_granted_by_request: true });
  });

  it('accepts a first registration that appears after launch without a heartbeat', async () => {
    registration.mockReturnValueOnce(null).mockReturnValue(row(null));
    db.rpc.mockResolvedValueOnce({ data: identity.tenant_id });
    expect(await start(['--no-approve'])).toMatchObject({ mode: 'resumed_from_volume', approval_granted_by_request: false });
    expect(db.rpc.mock.calls).toEqual([['get_tenant_id']]);
  });

  it.each([{ data: 'other-tenant' }, { data: null }, { error: { message: 'unavailable' } }])(
    'refuses to start an invisible pending identity without matching tenant evidence: %j', async tenant => {
      registration.mockReturnValueOnce(null);
      db.rpc.mockResolvedValueOnce(tenant);
      await expect(start(['--approve'])).rejects.toThrow(/saved identity could not be matched/);
      expect(db.rpc.mock.calls).toEqual([['get_tenant_id']]);
      expect(writes).toEqual([]);
    },
  );

  it('waits for a first heartbeat when the registration was already present with null time', async () => {
    registration.mockReturnValueOnce(row(null)).mockReturnValueOnce(row(null)).mockReturnValue(row(fresh));
    const result = start(['--no-approve']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ mode: 'resumed_from_volume', approval_granted_by_request: false });
    expect(registration).toHaveBeenCalledTimes(4);
  });

  it('returns the final observation after recovery, including existing approval and job eligibility', async () => {
    registration.mockReturnValueOnce(row(prior, { lifecycle_status: 'active' }))
      .mockReturnValueOnce(row(fresh, { lifecycle_status: 'active' }))
      .mockReturnValue(row(fresh, { lifecycle_status: 'active', connectivity_status: 'connected', seconds_since_heartbeat: 2 }));
    expect(await start(['--no-approve'])).toMatchObject({
      agent_registration_status: 'approved', approval_granted_by_request: false,
      agent_id: identity.agent_id, container: 'west', workspace_id: 'selected-workspace',
      connectivity_status: 'connected', can_receive_jobs: true, reason: null,
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { agent_id: 'other' }, { tenant_id: 'other' }, { last_heartbeat_at: prior },
    { lifecycle_status: 'deactivated' },
  ])('does not return success if the final status changes underneath the start: %j', async change => {
    registration.mockReturnValueOnce(row(prior)).mockReturnValueOnce(row(fresh))
      .mockReturnValue(row(fresh, change));
    await expect(start(['--no-approve'])).rejects.toThrow(/final status.*did not grant job routing approval/);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  it.each(['restart', 'volume lost', 'still pending', 'inspect failed'])('checks final state after approval: %s', async change => {
    registration.mockReturnValueOnce(row(prior)).mockReturnValueOnce(row(fresh))
      .mockReturnValue(row(fresh, { lifecycle_status: change === 'still pending' ? 'registered' : 'active' }));
    db.rpc.mockImplementationOnce(async () => {
      if (change === 'restart') startedAt = fresh;
      if (change === 'volume lost') volume = false;
      if (change === 'inspect failed') inspectionFailed = true;
      return { data: { success: true, agent_id: identity.agent_id, status: 'approved' } };
    });
    await expect(start(['--approve'])).rejects.toThrow(/final status.*This request granted job routing approval/);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
  });

  it.each([
    { tenant_id: 'other-tenant' },
    { agent_id: 'replacement' },
    { agent_identifier: 'another-instance' },
    { lifecycle_status: 'deactivated' },
  ])('rejects a fresh heartbeat for a changed registration %j', async (change) => {
    registration.mockReturnValueOnce(row(prior)).mockReturnValue(row(fresh, change));
    await expect(start(['--approve'])).rejects.toThrow(/recovery could not be verified/i);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each(['missing', 'exited'] as const)('checks the stored agent before starting a %s container', async (state) => {
    container = state;
    probe = JSON.stringify({ ...identity, agent_id: 'original-agent' });
    await expect(start(['--approve'])).rejects.toThrow(/recovery could not be verified/i);
    expectNoChange();
  });

  it.each(['exited', 'missing', 'restarted'] as const)('rejects a container that is %s while waiting', async change => {
    const refusal = expect(start(['--approve'])).rejects.toThrow(/container stopped, restarted/i);
    await vi.advanceTimersByTimeAsync(1);
    if (change === 'restarted') startedAt = fresh;
    else container = change;
    registration.mockReturnValue(row(fresh));
    await vi.advanceTimersByTimeAsync(5000);
    await refusal;
    expect(db.rpc).not.toHaveBeenCalled();
  });
});
