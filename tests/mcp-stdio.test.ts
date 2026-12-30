import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client, type ElicitResult, type JSONRPCResponse } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { listToolDefinitions } from '../src/mcp/server.js';
import { readSchemaMappingFile } from '../src/lib/schema-file.js';
import { VERSION } from '../src/version.js';
import hostedDestructive from './fixtures/hosted-destructive-tools.json';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '../dist/index.js');
const STUB = path.resolve(HERE, 'fixtures/stub-cli.mjs');

const rpc = (obj: unknown) => JSON.stringify(obj) + '\n';
const init = rpc({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0' },
  },
});
const initialized = rpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

function collect(stream: NodeJS.ReadableStream): { value: string } {
  const acc = { value: '' };
  stream.on('data', (d) => (acc.value += d.toString()));
  return acc;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('supaflow mcp stdio', () => {
  it('refuses old Node runtimes before starting the SDK without writing to stdout', () => {
    const result = spawnSync(process.execPath, [
      '--input-type=module', '-e',
      `Object.defineProperty(process.versions, 'node', { value: '19.9.0' });
       await import('./bin/supaflow.mjs');`,
    ], { cwd: path.resolve(HERE, '..'), encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Node.js 20 or newer');
    expect(result.stdout).toBe('');
  });

  it.each([['owner',107],['editor',104],['viewer',97]] as const)(
    'lists authorized %s tools with hosted destructive hints and local agent exceptions over JSON-RPC', async (role,count) => {
    const child = spawn(process.execPath, [DIST, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SUPAFLOW_CLI_ENTRY: STUB, SUPAFLOW_TEST_MODEL_ROLE: role } });
    const out = collect(child.stdout);
    child.stdin.write(init);
    child.stdin.write(initialized);
    child.stdin.write(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    await sleep(1500);
    child.kill();

    const lines = out.value.split('\n').filter((l) => l.trim());
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(JSON.parse(l).jsonrpc).toBe('2.0'); // throws if non-JSON leaked
    const tools: Array<{ name: string; annotations: { destructiveHint: boolean; readOnlyHint: boolean } }> =
      lines.map((l) => JSON.parse(l)).find((m) => m.id === 2).result.tools;
    expect(tools).toHaveLength(count);
    const names = tools.map(t => t.name);
    expect(names.includes('models_save_draft')).toBe(role !== 'viewer');
    expect(names.includes('models_validate')).toBe(role === 'owner');
    expect(names.includes('models_publish')).toBe(role === 'owner');
    expect(names.includes('models_publish_to_warehouse')).toBe(role === 'owner');
    // The hosted route test reads this same fixture. Agent lifecycle is local only.
    const destructive = new Set([...hostedDestructive.filter(n => !n.startsWith('models_') || names.includes(n)), 'agent_remove', 'agent_upgrade']);
    expect(tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort()).toEqual(
      [...destructive].sort(),
    );
    for (const { name, annotations } of tools) {
      expect(annotations.destructiveHint, name).toBe(destructive.has(name));
      if (destructive.has(name)) expect(annotations.readOnlyHint, name).toBe(false);
    }
  }, 10000);

  it.each(['oauth', 'api_key'])(
    'forwards %s authentication status through CLI self-invocation',
    async (method) => {
      const child = spawn(process.execPath, [DIST, 'mcp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SUPAFLOW_CLI_ENTRY: STUB,
          SUPAFLOW_TEST_AUTH_METHOD: method,
          SUPAFLOW_API_KEY: '',
          SUPAFLOW_WORKSPACE_ID: 'ws_test',
        },
      });
      const out = collect(child.stdout);
      child.stdin.write(init);
      child.stdin.write(initialized);
      child.stdin.write(
        rpc({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'auth_status', arguments: {} },
        }),
      );
      await sleep(1500);
      child.kill();

      const resp = out.value
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l))
        .find((m) => m.id === 3);
      const text = resp?.result?.content?.[0]?.text ?? '';
      expect(text).toContain('authenticated');
      expect(text).toContain('ws_test');
      expect(JSON.parse(text).method).toBe(method);
    },
    10000,
  );

  it.each(['datasources_list', 'datasources_get'])(
    'preserves summary count values through %s CLI subprocess output',
    async (name) => {
      const child = spawn(process.execPath, [DIST, 'mcp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, SUPAFLOW_CLI_ENTRY: STUB },
      });
      const out = collect(child.stdout);
      try {
        child.stdin.write(init);
        child.stdin.write(initialized);
        child.stdin.write(
          rpc({
            jsonrpc: '2.0',
            id: 30,
            method: 'tools/call',
            params: { name, arguments: name === 'datasources_get' ? { identifier: 'source' } : {} },
          }),
        );
        await sleep(1500);
        const response = out.value
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line))
          .find((message) => message.id === 30);
        const payload = JSON.parse(response.result.content[0].text);
        const rows = name === 'datasources_list' ? payload.data : [payload];
        expect(
          rows.map((row: Record<string, unknown>) => row.supported_source_object_count),
        ).toEqual(name === 'datasources_list' ? [null, 0, 13] : [null]);
        expect(rows.map((row: Record<string, unknown>) => row.total_source_object_count)).toEqual(
          name === 'datasources_list' ? [null, 0, 13] : [null],
        );
      } finally {
        child.kill();
      }
    },
    10000,
  );

  it('raw-text tools return BOTH child streams (agent_logs must not drop stderr)', async () => {
    const child = spawn(process.execPath, [DIST, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SUPAFLOW_CLI_ENTRY: STUB },
    });
    const out = collect(child.stdout);
    child.stdin.write(init);
    child.stdin.write(initialized);
    child.stdin.write(
      rpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'agent_logs', arguments: {} },
      }),
    );
    await sleep(1500);
    child.kill();

    const resp = out.value
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .find((m) => m.id === 5);
    const text = resp?.result?.content?.[0]?.text ?? '';
    expect(text).toContain('stub-agent-stdout-line');
    expect(text).toContain('stub-agent-stderr-line');
  }, 10000);

  it('forwards --workspace / --api-key / --supabase-url overrides to child tool calls', async () => {
    const child = spawn(
      process.execPath,
      [
        DIST,
        '--workspace',
        'WS_OVERRIDE',
        '--api-key',
        'KEY_OVERRIDE',
        '--supabase-url',
        'https://override.example',
        'mcp',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SUPAFLOW_CLI_ENTRY: STUB } },
    );
    const out = collect(child.stdout);
    child.stdin.write(init);
    child.stdin.write(initialized);
    child.stdin.write(
      rpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'auth_status', arguments: {} },
      }),
    );
    await sleep(1500);
    child.kill();

    const resp = out.value
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .find((m) => m.id === 4);
    const data = JSON.parse(resp?.result?.content?.[0]?.text ?? '{}');
    expect(data.workspace_id).toBe('WS_OVERRIDE'); // forwarded via SUPAFLOW_WORKSPACE_ID env
    expect(data.api_key_seen).toBe('KEY_OVERRIDE'); // forwarded via SUPAFLOW_API_KEY env
    expect(data.argv).toContain('--supabase-url'); // forwarded as a child argv flag
    expect(data.argv).toContain('https://override.example');
    expect(data.argv).not.toContain('KEY_OVERRIDE'); // api key must NOT leak into child argv
  }, 10000);

  it('does NOT act as an MCP server when run as a plain CLI command', async () => {
    // Catches a reintroduced import-time auto-run guard: a plain invocation must never
    // answer JSON-RPC. `connectors list` errors offline but must not server-respond.
    const child = spawn(process.execPath, [DIST, 'connectors', 'list'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = collect(child.stdout);
    child.stdin.write(rpc({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }));
    await sleep(1500);
    child.kill();

    const sawServerResponse = out.value
      .split('\n')
      .filter((l) => l.trim())
      .some((l) => {
        try {
          const m = JSON.parse(l);
          return m.id === 9 && m.result?.tools;
        } catch {
          return false;
        }
      });
    expect(sawServerResponse).toBe(false);
  }, 10000);
});

describe.each(['2025-06-18', '2025-11-25', '2026-07-28'] as const)('stdio MCP enrollment and recovery (%s)', (version) => {
  const client = new Client(
    { name: 'interactive-client', version: '1' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: version === '2026-07-28' ? { pin: version } : 'legacy' },
    },
  );
  const prompts: string[] = [];
  let response: ElicitResult;
  let agentLog: string;
  beforeAll(async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'supaflow-mcp-agent-'));
    agentLog = path.join(directory, 'calls.jsonl');
    client.setRequestHandler('elicitation/create', (req) => {
      prompts.push(req.params.message);
      return response;
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST, 'mcp'],
      env: { SUPAFLOW_CLI_ENTRY: STUB, SUPAFLOW_TEST_AGENT_LOG: agentLog },
    });
    if (version === '2025-06-18') {
      // The SDK only pins modern revisions. Reproduce Codex's older initialize
      // request and let the real client handle the negotiated legacy protocol.
      const send = transport.send.bind(transport);
      transport.send = (message) => {
        if ('method' in message && message.method === 'initialize') {
          return send({ ...message, params: { ...message.params, protocolVersion: version } });
        }
        return send(message);
      };
    }
    await client.connect(transport);
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    return () => rmSync(directory, { recursive: true, force: true });
  });
  afterAll(() => client.close());

  const enroll = (name: string, approve = false) =>
    client.callTool({ name: 'agent_start', arguments: { name, enroll: true, approve } });
  const agentCalls = () => readFileSync(agentLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  it('advertises job eligibility and avoids a redundant status check after start', async () => {
    const { tools } = await client.listTools();
    expect(tools).toEqual(JSON.parse(JSON.stringify(listToolDefinitions())));
    expect(client.getServerVersion()?.version).toBe(VERSION);
    const start = tools.find((tool) => tool.name === 'agent_start');
    const status = tools.find((tool) => tool.name === 'agent_status');
    expect(start?.description).toMatch(/verified/i);
    expect(start?.description).toContain('can_receive_jobs');
    expect(status?.description).toContain('can_receive_jobs');
    expect(start?.description).not.toMatch(/(?:^|\. )(?:check|call|run) agent_status after success/i);
  });

  it.each([
    ['agent_upgrade', { name: 'west' }, 'upgrade'],
    ['docs', { topic: 'agents', output_file: 'agents.md' }, 'docs'],
  ] as const)('lets %s finish an in-flight write if the client cancels', async (name, args, command) => {
    writeFileSync(agentLog, '');
    const controller = new AbortController();
    const writing = client.callTool(
      { name, arguments: args },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(readFileSync(agentLog, 'utf8')).toContain(command));
    const cancelled = expect(writing).rejects.toThrow();
    controller.abort();
    await cancelled;
    await vi.waitFor(() => expect(agentCalls().at(-1)).toBe('finished'));
  });

  it('rejects a retained volume before prompting', async () => {
    const count = prompts.length;
    expect((await enroll('retained')).isError).toBe(true);
    expect(prompts).toHaveLength(count);
  });

  it.each([
    ['expired', { error: { code: 'API_ERROR', message: 'Agent recovery could not be verified' } }],
    ['retained', {
      mode: 'resumed_from_volume',
      workspace_id: 'ws_test',
      container: 'retained',
      container_status: 'running',
      volume: 'retained-data',
      identity_volume_exists: true,
      identity_state: 'retained',
      agent_id: 'original',
      agent_registration_status: 'approved',
      approval_granted_by_request: false,
      connectivity_status: 'connected',
      last_heartbeat_at: '2026-12-17T00:00:00Z',
      can_receive_jobs: true,
      reason: null,
    }],
  ] as const)('reports %s recovery in a single CLI call without a second status check', async (name, expected) => {
    writeFileSync(agentLog, '');
    const count = prompts.length;
    const reply = await client.callTool({ name: 'agent_start', arguments: { name, timeout: 45 } });
    expect(reply.isError ?? false).toBe('error' in expected);
    const content = reply.content as Array<{ text: string }>;
    expect(JSON.parse(content[0].text)).toEqual(expected);
    expect(prompts).toHaveLength(count);
    expect(agentCalls()).toEqual([['agent', 'start', '--name', name, '--no-approve', '--timeout', '45', '--json']]);
  });

  it('preserves existing approval while reporting a disconnected agent cannot receive jobs', async () => {
    const reply = await client.callTool({ name: 'agent_status', arguments: { name: 'disconnected' } });
    expect(reply.isError).not.toBe(true);
    const content = reply.content as Array<{ text: string }>;
    const status = JSON.parse(content[0].text);
    expect(status).toMatchObject({
      container_status: 'running',
      connectivity_status: 'disconnected',
      agent_registration_status: 'approved',
      can_receive_jobs: false,
      reason: 'Agent is disconnected.',
    });
    expect(status).not.toHaveProperty('approval_granted_by_request');
  });

  it('discloses the selected image and API host without URL credentials or query data', async () => {
    response = { action: 'cancel' };
    const result = await client.callTool({
      name: 'agent_start',
      arguments: {
        name: 'west', enroll: true, image: 'example/agent:custom',
        api_url: 'https://placeholder@dev.example.invalid/path?tag=private-query',
      },
    });
    expect(result.isError).toBe(true);
    expect(prompts.at(-1)).toContain('example/agent:custom');
    expect(prompts.at(-1)).toContain('https://dev.example.invalid');
    expect(prompts.at(-1)).not.toMatch(/placeholder|private-query/);
  });

  it.each([
    { action: 'decline' },
    { action: 'cancel' },
    { action: 'accept', content: { container: 'east' } },
  ] as const)('stops when the client does not confirm the exact name ($action)', async (answer) => {
    writeFileSync(agentLog, '');
    const count = prompts.length;
    response = answer;
    const denied = await enroll('west');
    expect(denied.isError).toBe(true);
    expect(denied.content).toContainEqual(expect.objectContaining({
      text: expect.stringMatching(/created no identity.*registration status: not_checked.*unknown.*without retrying/i),
    }));
    expect(prompts).toHaveLength(count + 1);
    expect(agentCalls()).toEqual([['agent', 'status', '--name', 'west', '--json']]);
  });

  it('requires a fresh confirmation after a change of target', async () => {
    response = { action: 'accept', content: { container: 'west' } };
    expect((await enroll('west')).isError).not.toBe(true);
    writeFileSync(agentLog, '');
    const count = prompts.length;
    expect((await enroll('east')).isError).toBe(true);
    expect(prompts).toHaveLength(count + 1);
    expect(prompts.at(-1)).toContain('east-data');
    expect(agentCalls()).toEqual([['agent', 'status', '--name', 'east', '--json']]);
  });

  it('preserves a CLI conflict after client confirmation and does not retry', async () => {
    writeFileSync(agentLog, '');
    response = { action: 'accept', content: { container: 'raced' } };
    const result = await enroll('raced');
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ text: string }>;
    expect(JSON.parse(content[0].text)).toEqual({
      error: { code: 'CONFLICT', message: 'Enrollment target changed.' },
    });
    expect(agentCalls().filter((call) => Array.isArray(call) && call.includes('start'))).toHaveLength(1);
  });

  it.each([false, true])('binds the operator decision to workspace and routing (approve=%s)', async (approve) => {
    writeFileSync(agentLog, '');
    response = { action: 'accept', content: { container: 'west' } };
    const result = await enroll('west', approve);
    expect(result.isError).not.toBe(true);
    const message = prompts.at(-1);
    expect(message).toContain('west-data');
    expect(message).toContain('ws_test');
    expect(message).toMatch(approve ? /run jobs immediately/ : /pending/);
    const content = result.content as Array<{ text: string }>;
    expect(JSON.parse(content[0].text)).toEqual({
      mode: 'enrolled',
      workspace_id: 'ws_test',
      container: 'west',
      container_status: 'running',
      volume: 'west-data',
      identity_volume_exists: true,
      identity_state: 'retained',
      agent_id: 'new',
      agent_registration_status: approve ? 'approved' : 'pending_approval',
      approval_granted_by_request: approve,
      connectivity_status: 'connecting',
      last_heartbeat_at: null,
      can_receive_jobs: false,
      reason: approve ? 'Agent is connecting.' : 'Agent is awaiting approval.',
    });
    expect(agentCalls()).toEqual([
      ['agent', 'status', '--name', 'west', '--json'],
      ['agent', 'status', '--name', 'west', '--json'],
      ['agent', 'start', '--name', 'west', '--enroll', approve ? '--approve' : '--no-approve',
        '--json', '--workspace', 'ws_test'],
      {
        type: 'confirm-enrollment', container: 'west',
        question: message?.replace(/ Type the container name to confirm\.$/, ''),
      },
    ]);
  });
});

// Exercise the untrusted reply on the wire, outside the SDK client's automatic
// prompt handling. No application, Docker or live credentials are involved.
describe('2026-07-28 enrollment round trips', () => {
  let transport: StdioClientTransport;
  let log: string;
  let id = 0;
  const args = { name: 'west', enroll: true, api_url: 'https://local.example/a' };
  const tool = { name: 'agent_start', arguments: args };
  const answer = { enrollment: { action: 'accept', content: { container: 'west' } } };
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const writes = () => calls().filter((call) => call[1] !== 'status');

  beforeAll(async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'supaflow-mcp-rounds-'));
    log = path.join(directory, 'calls.jsonl');
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST, 'mcp'],
      env: { SUPAFLOW_CLI_ENTRY: STUB, SUPAFLOW_TEST_AGENT_LOG: log },
    });
    await transport.start();
    return async () => {
      await transport.close();
      rmSync(directory, { recursive: true, force: true });
    };
  });

  function call(params: Record<string, unknown>, capabilities: Record<string, unknown> = { elicitation: { form: {} } }) {
    const requestId = ++id;
    return new Promise<JSONRPCResponse>((resolve, reject) => {
      transport.onerror = reject;
      transport.onmessage = (message) => {
        if ('id' in message && message.id === requestId && !('method' in message)) resolve(message);
      };
      const _meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'wire-test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': capabilities,
      };
      transport.send({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { ...params, _meta } })
        .catch(reject);
    });
  }

  async function prompt() {
    writeFileSync(log, '');
    const response = await call(tool);
    if (!('result' in response)) throw new Error('Expected an enrollment form');
    expect(response.result).toMatchObject({ resultType: 'input_required', requestState: expect.any(String) });
    expect(writes()).toEqual([]);
    return { ...tool, inputResponses: answer, requestState: response.result.requestState };
  }

  it('rejects a response without a prompt and a client without a form', async () => {
    writeFileSync(log, '');
    expect(await call({ ...tool, inputResponses: answer })).toMatchObject({ result: { isError: true } });
    expect(await call(tool, {})).toMatchObject({ result: { isError: true } });
    expect(await call(tool, { elicitation: { url: {} } })).toMatchObject({ result: { isError: true } });
    expect(calls()).toEqual([]);
  });

  it('accepts the original bare form capability without taking action', async () => {
    writeFileSync(log, '');
    expect(await call(tool, { elicitation: {} })).toMatchObject({ result: { resultType: 'input_required' } });
    expect(writes()).toEqual([]);
  });

  it.each([
    { approve: true }, { image: 'example/other' }, { api_url: 'https://local.example/b' },
    { name: 'east' }, { enroll: false },
  ])('refuses changed parameters %j even with a matching typed name', async (change) => {
    const params = await prompt();
    const updated = { ...args, ...change };
    const inputResponses = { enrollment: { action: 'accept', content: { container: updated.name } } };
    expect(await call({ ...params, arguments: updated, inputResponses })).toMatchObject({ result: { isError: true } });
    expect(await call(params)).toMatchObject({ error: { code: -32602 } });
    expect(writes()).toEqual([]);
  });

  it('rechecks the workspace before starting an enrollment child', async () => {
    const params = await prompt();
    writeFileSync(log + '.switch', '');
    try {
      expect(await call(params)).toMatchObject({ result: { isError: true } });
      expect(writes()).toEqual([]);
    } finally {
      rmSync(log + '.switch');
    }
  });

  it('never treats a reply as a different command or recycles declined consent', async () => {
    for (const change of [
      { name: 'agent_stop', arguments: { name: 'west' } },
      { inputResponses: { enrollment: { action: 'decline' } } },
      { inputResponses: { enrollment: { result: answer.enrollment } } },
      { inputResponses: { enrollment: { action: 'accept', content: { container: 'west', approve: true } } } },
      { inputResponses: {} },
    ]) {
      const params = await prompt();
      expect(await call({ ...params, ...change })).toMatchObject({ result: { isError: true } });
      expect(await call(params)).toMatchObject({ error: { code: -32602 } });
      expect(writes()).toEqual([]);
    }
  });

  it('rejects forged and replayed state and starts exactly once', async () => {
    const params = await prompt();
    expect(await call({ ...params, requestState: 'unknown' })).toMatchObject({ error: { code: -32602 } });
    expect(writes()).toEqual([]);
    expect(await call(params)).toMatchObject({ result: { content: expect.any(Array) } });
    expect(await call(params)).toMatchObject({ error: { code: -32602 } });
    expect(calls().filter((call) => call[1] === 'start')).toHaveLength(1);
  });
});

it('counts and previews selectable pipeline objects before truncating the local MCP plan', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'object-preview-'));
  const client = new Client({ name: 'object-preview', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [DIST, 'mcp'],
      env: { SUPAFLOW_CLI_ENTRY: STUB, SUPAFLOW_MCP_PLAN_DIR: directory },
    }));
    const plan = await client.callTool({
      name: 'pipelines_prepare_create',
      arguments: { source: 'source', project: 'project-1', object_preview_limit: 1 },
    });
    expect(plan.structuredContent).toMatchObject({
      object_count: 2, objects_preview: ['public.fixable'], objects_truncated: true,
      warnings: [expect.stringContaining('2 permanently unavailable')],
    });
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('CLI and stdio MCP read parity', () => {
  const client = new Client({ name: 'read-parity', version: '1' });
  const env = {
    HOME: path.join(HERE, 'fixtures'),
    NODE_OPTIONS: `--import=${new URL('./fixtures/schema-job-fetch.mjs', import.meta.url).href}`,
    SUPAFLOW_SUPABASE_URL: 'https://test.invalid',
    SUPAFLOW_SUPABASE_ANON_KEY: 'test-only',
    SUPAFLOW_API_KEY: 'test-only',
    SUPAFLOW_WORKSPACE_ID: 'workspace-1',
  };
  beforeAll(async () => {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST, 'mcp'], env }));
  });
  afterAll(() => client.close());

  async function read(name: string, args: Record<string, unknown>, argv: string[]) {
    const output = execFileSync(process.execPath, [DIST, ...argv, '--json'], { env, encoding: 'utf8' });
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError).not.toBe(true);
    const result = JSON.parse((reply.content as { text: string }[])[0].text);
    expect(result).toStrictEqual(JSON.parse(output));
    return result;
  }

  it.each([false, true])('exports importable schema selections with_fields=%s', async (withFields) => {
    const rows = await read(
      'pipelines_schema_list',
      { identifier: 'orders', with_fields: withFields },
      ['pipelines', 'schema', 'list', 'orders', ...(withFields ? ['--with-fields'] : [])],
    );
    const objects = ['schema.a', 'schema.b', 'schema.c'].map((fully_qualified_name) => ({
      fully_qualified_name, selected: true,
    }));
    expect(rows).toStrictEqual(withFields ? [
      { ...objects[0], fields: null },
      { ...objects[1], fields: [] },
      { ...objects[2], fields: [{ name: 'email', selected: false }] },
    ] : objects);
    const directory = mkdtempSync(path.join(tmpdir(), 'schema-export-'));
    try {
      const file = path.join(directory, 'objects.json');
      writeFileSync(file, JSON.stringify(rows));
      expect(readSchemaMappingFile(file)).toStrictEqual(rows);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])('lists saved and selectable objects with --all and with_fields=%s', async (withFields) => {
    const rows = await read(
      'pipelines_schema_list',
      { identifier: 'orders', all: true, with_fields: withFields },
      ['pipelines', 'schema', 'list', 'orders', '--all', ...(withFields ? ['--with-fields'] : [])],
    );
    expect(rows).toStrictEqual(['deleted', 'fixable', 'full_sync'].map(name => ({
      fully_qualified_name: 'schema.' + name,
      selected: name === 'deleted',
      ...(withFields ? { fields: [] } : {}),
    })));
  });

  it('rejects a direct add of an unsupported object through CLI and MCP', async () => {
    const object = 'schema.unsupported';
    const cli = spawnSync(process.execPath, [DIST, 'pipelines', 'schema', 'add', 'orders', object, '--json'],
      { env, encoding: 'utf8' });
    expect(cli.status).toBe(1);
    const failure = JSON.parse(cli.stdout);
    expect(failure.error.code).toBe('INVALID_INPUT');
    expect(failure.error.message).toContain(object);
    const reply = await client.callTool({ name: 'pipelines_schema_add', arguments: { identifier: 'orders', object } });
    expect(reply.isError).toBe(true);
    expect(JSON.parse((reply.content as { text: string }[])[0].text)).toStrictEqual(failure);
  });

  it.each([
    ['11111111-1111-4111-8111-111111111111', { total_rows_source: 42, total_rows_destination: 0 }],
    ['22222222-2222-4222-8222-222222222222', { total_rows_source: 0 }],
  ] as const)('preserves recorded zeros and missing totals for job %s', async (id, expected) => {
    const job = await read('jobs_get', { id }, ['jobs', 'get', id]);
    expect(job.job_response).toStrictEqual(expected);
  });
});

describe('stdio MCP input boundary', () => {
  const client = new Client({ name: 'validation-test', version: '1' });
  beforeAll(async () => {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [DIST, 'mcp'],
        env: { SUPAFLOW_CLI_ENTRY: STUB },
      }),
    );
  });
  afterAll(() => client.close());
  const project_id = '11111111-1111-4111-8111-111111111111';
  it('exposes the model parser input contract and forwards proposals with omitted defaults', async () => {
    const target = {datasource:project_id, model:'sales'};
    const changes = [{section:'metrics',name:'count',patch:{description:'Count'}}];
    const decisions = [{path:['primary_key','s','t'],decision:'pending'}];
    const preview_cursor = '10.' + 'a'.repeat(64);
    const {tools} = await client.listTools();
    const models = tools.filter(t=>t.name.startsWith('models_'));
    expect(models).toHaveLength(10);
    for (const {name,inputSchema} of models) {
      const required = name === 'models_list' ? [] : ['datasource','model'];
      if (name === 'models_save_draft') required.push('approval','confirm');
      if (name === 'models_revert_draft') required.push('action');
      if (name === 'models_publish_to_warehouse') required.push('schema');
      expect([...(inputSchema.required ?? [])].sort(),name).toEqual(required.sort());
      if (name === 'models_save_draft' || name === 'models_prepare_draft')
        expect(inputSchema.properties).toMatchObject({ changes:{default:[]}, decisions:{default:[]} });
      if (name === 'models_validate' || name === 'models_prepare_draft')
        expect(inputSchema.properties).toMatchObject({preview_cursor: {type:'string'}});
      if (name === 'models_validate')
        expect(inputSchema.properties).toMatchObject({mode:{default:'missing'}, job_id:{format:'uuid'}});
      if (name === 'models_save_draft') expect(inputSchema.properties).not.toHaveProperty('preview_cursor');
    }
    for (const [name,args] of [
      ['models_get',target],
      ['models_get',{...target, section:'review', names:['case'], page:7}],
      ['models_get',{...target, section:'metrics', names:['count_case'], page:1}],
      ['models_prepare_draft',{...target, ossie_yaml:'name: example'}],
      ['models_save_draft',{...target, ossie_yaml:'name: example',confirm:true,approval:'b'.repeat(64)}],
      ['models_prepare_draft',{...target, changes}],
      ['models_prepare_draft',{...target, changes, preview_cursor}],
      ['models_prepare_draft',{...target, decisions}],
      ['models_save_draft',{...target, changes,confirm:true,approval:'a'.repeat(64)}],
      ['models_validate',target],
      ['models_validate',{...target, mode:'all', preview_cursor}],
      ['models_validate',{...target, mode:'poll', preview_cursor}],
      ['models_validate',{...target, mode:'poll', job_id:project_id}],
      ['models_publish_to_warehouse',{...target,schema:'analytics'}],
      ['models_publish_to_warehouse',{...target,schema:'analytics',check_status:true}],
      ['models_publish_to_warehouse',{...target,schema:'analytics',job_id:project_id}],
      ['models_publish_to_warehouse',{...target,schema:'analytics',job_id:project_id,confirm:true,approval:'b'.repeat(64)}],
    ] as const) {
      const reply=await client.callTool({name,arguments:args});
      expect(reply.isError,name).not.toBe(true);
      expect(JSON.parse((reply.content as {text:string}[])[0].text).input).toMatchObject(args);
    }
  });
  it('keeps submitted job IDs when validation is interrupted after admission', async () => {
    const reply = await client.callTool({
      name: 'models_validate',
      arguments: { datasource: project_id, model: 'interrupted', confirm: true, approval: 'a'.repeat(64) },
    });
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse((reply.content as { text: string }[])[0].text)).toMatchObject({
      interrupted: true, ready: false, error: 'VALIDATION_CHANGED', submitted: ['first'],
    });
  });
  it('sends structured metric filters through stdin', async () => {
    const input = {model:'sales',metric:'paid',filters:[{field:'x.name',op:'eq',value:'Test'}]};
    const reply = await client.callTool({name:'metric_query',arguments:input});
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse((reply.content as { text:string }[])[0].text)).toEqual({
      input, argv:['metric','query','--stdin','--json'],
    });
  });
  it.each([
    ['auth_status', { verify: true }, ['auth', 'status', '--verify']],
    ['auth_status', { verify: false }, ['auth', 'status']],
    ['agent_start', { name: 'west' }, ['agent', 'start', '--name', 'west', '--no-approve']],
    ['agent_status', { name: 'west', check_purge: true }, ['agent', 'status', '--name', 'west', '--check-purge']],
    ['agent_remove', { name: 'west', confirm_name: 'west' }, ['agent', 'remove', '--yes', '--name', 'west']],
    ['agent_remove', { name: 'west', confirm_name: 'west', purge: true, confirm_agent_id: project_id },
      ['agent', 'remove', '--yes', '--name', 'west', '--purge', '--confirm-agent-id', project_id]],
  ] as const)('forwards confirmed %s options to the stub CLI', async (name, args, argv) => {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError).not.toBe(true);
    const content = reply.content as { text: string }[];
    expect(JSON.parse(content[0].text).argv).toEqual([...argv, '--json']);
  });
  it.each([
    ['dbt_run', { project_id, select: 'stg_orders' }, /select.*array/i],
    ['dbt_parse', { project_id, select: ['orders'] }, /additional properties/i],
    ['dbt_list', { project_id, threads: 1 }, /additional properties/i],
    ['dbt_test', { project_id, full_refresh: true }, /additional properties/i],
    ['dbt_compile', { project_id, command: 'build' }, /additional properties/i],
    ['dbt_files_list', {}, /required.*project_id|project_id.*required/i],
    ['dbt_files_list', { project_id: 'invalid' }, /project_id.*uuid/i],
    ['dbt_run', { project_id, threads: 33 }, /threads.*32/i],
    ['auth_status', { unexpected: true }, /additional properties/i],
    ['auth_status', { verify: 'false' }, /boolean/i],
    ['agent_status', { check_purge: 'no' }, /boolean/i],
    ['agent_status', { name: 'west', can_receive_jobs: true }, /additional properties/i],
    ['agent_start', { enroll: true }, /explicit container name/i],
    ['agent_start', { name: 'west', enroll: true }, /interactive confirmation/i],
    ['agent_start', { name: 'west', confirm_enrollment: 'west' }, /additional properties/i],
    ['agent_start', { name: 'west', enroll: true, decision: { container: 'west' } }, /additional properties/i],
    ['agent_start', { name: 'west', approval_granted_by_request: true }, /additional properties/i],
    ['agent_start', { name: 'west', can_receive_jobs: true }, /additional properties/i],
    ['agent_start', { name: 'west', agent_registration_status: 'approved' }, /additional properties/i],
    ['agent_remove', { name: 'west' }, /confirm_name/i],
    ['agent_remove', { name: 'west', confirm_name: 'east' }, /confirm_name/i],
    ['agent_remove', { name: 'west', confirm_name: 'west', purge: true }, /confirm_agent_id/i],
    ['agent_remove', { name: 'west', confirm_name: 'west', confirm_agent_id: project_id }, /only valid for purge/i],
    ['agent_remove', { name: 'west', confirm_name: 'west', purge: true, confirm_agent_id: 'yes' }, /uuid/i],
    ['agent_remove', { name: 'west', confirm_name: 'west', purge_ready: true }, /additional properties/i],
    ['pipelines_create_from_plan', {}, /plan_id is required/i],
  ] as const)(
    'rejects invalid %s input before invoking the stub CLI',
    async (name, args, error) => {
      const reply = await client.callTool({ name, arguments: args });
      const content = reply.content as { text: string }[];
      expect(content[0].text).toMatch(error);
      expect(reply.isError).toBe(true);
    },
  );
  it('instructs clients to wait for jobs before reading results', () => {
    expect(client.getInstructions()).toMatch(/dbt_test.*jobs_status.*dbt_run_results/s);
  });
});
