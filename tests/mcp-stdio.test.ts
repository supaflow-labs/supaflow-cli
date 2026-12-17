import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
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
  it('lists 92 tools with hosted destructive hints and local agent exceptions over JSON-RPC', async () => {
    const child = spawn(process.execPath, [DIST, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    expect(tools).toHaveLength(92);
    // The hosted route test reads this same fixture. Agent lifecycle is local only.
    const destructive = new Set([...hostedDestructive, 'agent_remove', 'agent_upgrade']);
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
