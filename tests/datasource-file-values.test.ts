import { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    single: vi.fn(),
    maybeSingle: vi.fn(),
  };
  return { json: true, query, supabase: { from: vi.fn(() => query), rpc: vi.fn() } };
});

vi.mock('../src/lib/middleware.js', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<void>) =>
    async (...args: unknown[]) => {
      await handler(
        {
          supabase: mocks.supabase,
          workspaceId: 'workspace-1',
          conn: {
            bearerToken: `test.${Buffer.from('{"sub":"test-user"}').toString('base64url')}.test`,
          },
          outputOptions: { json: mocks.json, noColor: true, verbose: false },
        },
        ...args.slice(0, -1),
      );
    },
}));
vi.mock('../src/lib/polling.js', () => ({
  pollJobUntilDone: vi.fn(async () => ({ success: true })),
}));

import { registerDatasourcesCommands } from '../src/commands/datasources.js';
import { registerEncryptCommand } from '../src/commands/encrypt.js';
import { encodeEnvelope } from '../src/lib/encryption.js';
import { mergeEnvWithSchema, type ConnectorProperty } from '../src/lib/connector.js';

const RAW = '{"type":"service_account","private_key":"synthetic-key\\nsecond-line\\n"}';
const BASE64 = Buffer.from(RAW, 'utf8').toString('base64');
const ENVELOPE = { v: 1, fp: 'test-fingerprint', data: 'test-ciphertext' };
const FILE_PROPERTY: ConnectorProperty = {
  name: 'serviceAccountKey',
  type: 'STRING',
  inputType: 'FILE',
  label: 'Service Account Key',
  description: '',
  propertyGroup: 'Authentication',
  displayOrder: 0,
  required: true,
  encrypted: true,
  password: false,
  sensitive: true,
  hidden: false,
  readOnly: false,
  defaultValue: null,
  enumValues: null,
  minValue: null,
  maxValue: null,
  minLength: null,
  maxLength: null,
  multiValue: false,
  relatedPropertyNameAndValue: null,
};
let directory: string;
let file: string;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.json = true;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'supaflow-file-values-'));
  file = path.join(directory, 'datasource.env');
  for (const method of ['select', 'eq', 'insert', 'update'] as const) {
    mocks.query[method].mockReturnValue(mocks.query);
  }
  mocks.query.single.mockResolvedValue({
    data: { id: 'datasource-1', state: 'active', connector_type: 'BIGQUERY', connector_version_id: 'version-1' },
    error: null,
  });
  mocks.query.maybeSingle.mockResolvedValue({ data: { id: 'datasource-1' }, error: null });
  mocks.supabase.rpc.mockImplementation((name: string, args?: { connectorVersionId?: string }) => {
    if (name === 'get_connectors') {
      let cursor: string | null = null;
      const result = () => ({
        data:
          cursor === null
            ? [
                {
                  id: 'connector-1',
                  type: 'BIGQUERY',
                  name: 'BigQuery',
                  latest_version_id: 'version-1',
                },
                { id: 'connector-2', type: 'GOOGLE_DRIVE', name: 'Drive', latest_version_id: 'drive' },
              ]
            : [],
        error: null,
      });
      const query = {
        gt: vi.fn((_column: string, value: string) => {
          cursor = value;
          return query;
        }),
        order: vi.fn(() => query),
        limit: vi.fn(async () => result()),
        then: (
          resolve: (value: ReturnType<typeof result>) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve(result()).then(resolve, reject),
      };
      return query;
    }
    if (name === 'get_connector_version' && args?.connectorVersionId === 'drive') {
      return { data: [{ properties: [{ ...FILE_PROPERTY, name: 'authMethod', inputType: 'SELECT',
        sensitive: false, encrypted: false, defaultValue: 'oauth',
        defaultValueByRole: { SOURCE: 'managed_service_account', DESTINATION: 'managed_service_account' },
      }] }], error: null };
    }
    if (name === 'get_connector_version')
      return { data: [{ properties: [FILE_PROPERTY] }], error: null };
    if (name === 'encrypt_with_fingerprint') return { data: ENVELOPE, error: null };
    if (name === 'test_saved_datasource' || name === 'create_datasource_test_job') return { data: 'job-1', error: null };
    throw new Error(`Unexpected RPC: ${name}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

function datasourceFile(value: string): string {
  return `# Supaflow Datasource: test\n# Connector: BIGQUERY\nserviceAccountKey=${value}\n`;
}

async function run(action: string, value: string): Promise<void> {
  fs.writeFileSync(file, datasourceFile(value));
  const program = new Command().exitOverride();
  registerDatasourcesCommands(program);
  registerEncryptCommand(program);
  const args =
    action === 'encrypt'
      ? ['encrypt', '--file', file]
      : action === 'create'
        ? ['datasources', 'create', '--from', file]
        : [
            'datasources',
            'edit',
            'test',
            '--from',
            file,
          ];
  await program.parseAsync(['node', 'test', ...args]);
}

it.each(['SOURCE', 'DESTINATION'])('explains managed Drive setup before creating a %s', async (role) => {
  const program = new Command().exitOverride();
  registerDatasourcesCommands(program);
  await program.parseAsync(['node', 'test', 'datasources', 'init', '--connector', 'google_drive',
    '--name', 'Drive', '--role', role, '--output', file]);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Supaflow web app'));
  await expect(program.parseAsync(['node', 'test', 'datasources', 'create', '--from', file]))
    .rejects.toThrow('Supaflow web app');
  expect(mocks.query.insert).not.toHaveBeenCalled();
});

it('saves an inactive edit without submitting a test or changing state', async () => {
  mocks.query.single.mockResolvedValue({data: {id: 'datasource-1', state: 'inactive',
    connector_type: 'BIGQUERY', connector_version_id: 'version-1'}, error: null});
  await run('edit', encodeEnvelope(ENVELOPE));
  expect(mocks.supabase.rpc).not.toHaveBeenCalledWith('create_datasource_test_job', expect.anything());
  expect(mocks.query.update).toHaveBeenCalledTimes(1);
  expect(mocks.query.update.mock.calls[0][0]).not.toHaveProperty('state');
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"tested": false'));
});

it('prints the saved state when creating in text mode', async () => {
  mocks.json = false;
  mocks.query.single.mockResolvedValue({ data: { id: 'datasource-1', state: 'provisioning' }, error: null });
  await run('create', encodeEnvelope(ENVELOPE));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('provisioning'));
});

describe.each(['create', 'edit'])('datasource %s validates supplied keys and types', (action) => {
  beforeEach(() => {
    const original = mocks.supabase.rpc.getMockImplementation();
    mocks.supabase.rpc.mockImplementation((name: string, ...args: unknown[]) =>
      name === 'get_connector_version'
        ? { data: [{ properties: [
            FILE_PROPERTY,
            { name: 'port', type: 'NUMERIC', inputType: 'NUMBER' },
            { name: 'ratio', type: 'FLOAT' },
            { name: 'ssl', type: 'BOOLEAN' },
            { name: 'host', type: 'STRING' },
          ] }], error: null }
        : original?.(name, ...args),
    );
  });
  it.each(['ssll=true', 'ssl=redacted-test', 'port=1.2', 'ratio=4suffix', 'ratio=Infinity',
    'host=' + encodeEnvelope(ENVELOPE)])(
    'stops before encryption, connection test or write for invalid input (case %#)',
    async entry => {
      const value = RAW + '\n' + entry;
      const result = run(action, value);
      await expect(result).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(result).rejects.not.toThrow('redacted-test');
      await expect(result).rejects.not.toThrow(encodeEnvelope(ENVELOPE));
      expect(fs.readFileSync(file, 'utf8')).toBe(datasourceFile(value));
      expect(mocks.supabase.rpc).not.toHaveBeenCalledWith('encrypt_with_fingerprint', expect.anything());
      expect(mocks.supabase.rpc).not.toHaveBeenCalledWith('create_datasource_test_job', expect.anything());
      expect(mocks.query.insert).not.toHaveBeenCalled();
      expect(mocks.query.update).not.toHaveBeenCalled();
    },
  );
  it('keeps the saved envelope and coerces valid typed settings', async () => {
    await run(action, encodeEnvelope(ENVELOPE) + '\nport=5432\nratio=1.5\nssl=FALSE');
    const save = action === 'create' ? mocks.query.insert : mocks.query.update;
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      configs: { serviceAccountKey: ENVELOPE, port: 5432, ratio: 1.5, ssl: false },
    }));
  });
  it('rejects arbitrary JSON masquerading as an enc: envelope without echoing it', async () => {
    const encoded = 'enc:' + Buffer.from('{"data":"redacted-test"}').toString('base64');
    const result = run(action, encoded);
    await expect(result).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(result).rejects.not.toThrow('redacted-test');
    expect(fs.readFileSync(file, 'utf8')).toBe(datasourceFile(encoded));
    expect(mocks.supabase.rpc).not.toHaveBeenCalledWith('create_datasource_test_job', expect.anything());
    expect(mocks.query.insert).not.toHaveBeenCalled();
    expect(mocks.query.update).not.toHaveBeenCalled();
  });
});

describe.each(['create', 'edit', 'encrypt'])('%s FILE contract', (action) => {
  it.each([true, false])('rejects pasted PEM before any credential handling (json=%s)', async (json) => {
    mocks.json = json;
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // Even when padding looks like an assignment, the footer invalidates the whole file.
    const pem = '-----BEGIN PRIVATE KEY-----\nZZlastZZ=\n-----END PRIVATE KEY-----';
    await expect(run(action, pem)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Line 5 is not a valid KEY=value entry. For multiline values, use ${VAR}.',
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(datasourceFile(pem));
    expect(mocks.supabase.rpc).not.toHaveBeenCalled();
    expect(mocks.supabase.from).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it('preserves a reference to a multiline value', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n';
    vi.stubEnv('TEST_PEM', pem);
    await run(action, '${TEST_PEM}');
    expect(fs.readFileSync(file, 'utf8')).toBe(datasourceFile('${TEST_PEM}'));
    expect(mocks.supabase.rpc).not.toHaveBeenCalledWith('encrypt_with_fingerprint', expect.anything());
    if (action !== 'encrypt') {
      const save = action === 'create' ? mocks.query.insert : mocks.query.update;
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ configs: { serviceAccountKey: Buffer.from(pem).toString('base64') } }),
      );
    }
  });

  it.each([
    ['raw JSON', RAW],
    ['existing Base64', BASE64],
  ])('encrypts %s as Base64 exactly once', async (_label, input) => {
    await run(action, input);
    expect(mocks.supabase.rpc).toHaveBeenCalledWith(
      'encrypt_with_fingerprint',
      expect.objectContaining({
        p_plaintext: BASE64,
      }),
    );
    expect(fs.readFileSync(file, 'utf8')).toContain(
      `serviceAccountKey=${encodeEnvelope(ENVELOPE)}`,
    );
    if (action === 'create') {
      expect(mocks.query.insert).toHaveBeenCalledWith(expect.objectContaining({ state: 'draft' }));
      expect(mocks.supabase.rpc).toHaveBeenCalledWith('test_saved_datasource', { p_datasource_id: 'datasource-1' });
    }
    if (action === 'edit') {
      expect(mocks.supabase.rpc).toHaveBeenCalledWith(
        'create_datasource_test_job',
        expect.objectContaining({
          p_configs: { serviceAccountKey: ENVELOPE },
        }),
      );
    }
    if (action !== 'encrypt') {
      expect(action === 'create' ? mocks.query.insert : mocks.query.update).toHaveBeenCalledWith(
        expect.objectContaining({ configs: { serviceAccountKey: ENVELOPE } }),
      );
    }
  });

  it('preserves existing encrypted envelopes', async () => {
    await run(action, encodeEnvelope(ENVELOPE));
    expect(
      mocks.supabase.rpc.mock.calls.filter(([name]) => name === 'encrypt_with_fingerprint'),
    ).toHaveLength(0);
    expect(fs.readFileSync(file, 'utf8')).toContain(encodeEnvelope(ENVELOPE));
    if (action !== 'encrypt') {
      expect(action === 'create' ? mocks.query.insert : mocks.query.update).toHaveBeenCalledWith(
        expect.objectContaining({ configs: { serviceAccountKey: ENVELOPE } }),
      );
    }
  });

  it('resolves raw-prefixed environment content before encoding and encryption', async () => {
    vi.stubEnv('TEST_SA_JSON', RAW);
    await run(action, 'raw:${TEST_SA_JSON}');
    expect(mocks.supabase.rpc).toHaveBeenCalledWith(
      'encrypt_with_fingerprint',
      expect.objectContaining({
        p_plaintext: BASE64,
      }),
    );
  });
});

it.each(['create', 'edit'])(
  '%s encodes environment-supplied FILE content before submission',
  async (action) => {
    vi.stubEnv('TEST_SA_JSON', RAW);
    await run(action, '${TEST_SA_JSON}');
    expect(action === 'create' ? mocks.query.insert : mocks.query.update).toHaveBeenCalledWith(
      expect.objectContaining({ configs: { serviceAccountKey: BASE64 } }),
    );
    expect(fs.readFileSync(file, 'utf8')).toContain('${TEST_SA_JSON}');
  },
);

describe('FILE schema normalization', () => {
  it('encodes PEM content and preserves UTF-8 bytes', () => {
    const content = '-----BEGIN PRIVATE KEY-----\nsynthetic-caf\u00e9\n-----END PRIVATE KEY-----\n';
    const { merged } = mergeEnvWithSchema({ serviceAccountKey: content }, [FILE_PROPERTY]);
    expect(Buffer.from(merged.serviceAccountKey as string, 'base64').toString('utf8')).toBe(
      content,
    );
  });

  it('normalizes FILE defaults', () => {
    expect(
      mergeEnvWithSchema({}, [{ ...FILE_PROPERTY, defaultValue: RAW }]).merged.serviceAccountKey,
    ).toBe(BASE64);
  });

  it('supports an explicit raw prefix for text that itself looks like Base64', () => {
    expect(
      mergeEnvWithSchema({ serviceAccountKey: 'raw:test' }, [FILE_PROPERTY]).merged
        .serviceAccountKey,
    ).toBe(Buffer.from('test').toString('base64'));
  });

  it('leaves non-FILE properties and empty FILE values unchanged', () => {
    expect(
      mergeEnvWithSchema({ serviceAccountKey: RAW }, [{ ...FILE_PROPERTY, inputType: 'TEXTAREA' }])
        .merged.serviceAccountKey,
    ).toBe(RAW);
    expect(
      mergeEnvWithSchema({ serviceAccountKey: '' }, [FILE_PROPERTY]).merged.serviceAccountKey,
    ).toBe('');
  });

  it('does not mistake leniently decodable text for canonical Base64', () => {
    const raw = 'dGVzdA==!';
    expect(
      mergeEnvWithSchema({ serviceAccountKey: raw }, [FILE_PROPERTY]).merged.serviceAccountKey,
    ).toBe(Buffer.from(raw).toString('base64'));
  });
});

describe('SOURCE role at new datasource creation', () => {
  function sourceProperties() {
    const original = mocks.supabase.rpc.getMockImplementation();
    mocks.supabase.rpc.mockImplementation((name: string, ...args: unknown[]) =>
      name === 'get_connector_version'
        ? {
            data: [
              {
                properties: [
                  FILE_PROPERTY,
                  {
                    ...FILE_PROPERTY,
                    name: 'enableSourceSchemaDiscovery',
                    type: 'BOOLEAN',
                    inputType: 'TEXT',
                    required: false,
                    encrypted: false,
                    sensitive: false,
                    defaultValue: 'false',
                    defaultValueByRole: { SOURCE: 'true' },
                  },
                ],
              },
            ],
            error: null,
          }
        : original?.(name, ...args),
    );
  }
  it.each([undefined, 'DESTINATION'])(
    'warns in JSON when create SOURCE uses a file scaffolded with role %s',
    async (role) => {
      sourceProperties();
      const init = new Command().exitOverride();
      registerDatasourcesCommands(init);
      await init.parseAsync([
        'node',
        'test',
        'datasources',
        'init',
        '--connector',
        'bigquery',
        '--name',
        'source',
        '--output',
        file,
        ...(role ? ['--role', role] : []),
      ]);
      const scaffold = fs.readFileSync(file, 'utf8');
      expect(scaffold).toContain('enableSourceSchemaDiscovery=false');
      fs.writeFileSync(
        file,
        scaffold.replace('serviceAccountKey=', 'serviceAccountKey=' + encodeEnvelope(ENVELOPE)),
      );
      const create = new Command().exitOverride();
      registerDatasourcesCommands(create);
      await create.parseAsync([
        'node',
        'test',
        'datasources',
        'create',
        '--role',
        'SOURCE',
        '--from',
        file,
      ]);
      expect(mocks.query.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          configs: expect.objectContaining({ enableSourceSchemaDiscovery: false }),
        }),
      );
      const result = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            '"enableSourceSchemaDiscovery" overrides its SOURCE role default',
          ),
        ]),
      );
    },
  );
  it('records source role and source default in init output', async () => {
    sourceProperties();
    const program = new Command().exitOverride();
    registerDatasourcesCommands(program);
    await program.parseAsync([
      'node',
      'test',
      'datasources',
      'init',
      '--connector',
      'bigquery',
      '--name',
      'source',
      '--role',
      'SOURCE',
      '--output',
      file,
    ]);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('# Role: SOURCE');
    expect(text).toContain('enableSourceSchemaDiscovery=true');
  });
  it.each([undefined, 'false'])(
    'uses role header for omitted values and preserves explicit %s',
    async (explicit) => {
      sourceProperties();
      fs.writeFileSync(
        file,
        '# Supaflow Datasource: test\n# Connector: BIGQUERY\n# Role: SOURCE\nserviceAccountKey=' +
          encodeEnvelope(ENVELOPE) +
          '\n' +
          (explicit === undefined ? '' : 'enableSourceSchemaDiscovery=' + explicit + '\n'),
      );
      const program = new Command().exitOverride();
      registerDatasourcesCommands(program);
      await program.parseAsync(['node', 'test', 'datasources', 'create', '--from', file]);
      expect(mocks.query.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          configs: expect.objectContaining({ enableSourceSchemaDiscovery: explicit === undefined }),
        }),
      );
    },
  );
});
