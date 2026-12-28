import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSchemaMappingFile, assertMappingSaveSuccess, schemaMappingFromRpcRow } from '../../src/lib/schema-file.js';

describe('readSchemaMappingFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-file-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFile(name: string, content: string): string {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, content, 'utf-8');
    return p;
  }

  it.each([{ foreign_keys: [] }, { fields: [{ name: 'id', sensitive: false }] }])(
    'rejects discovery-only attributes %j',
    (attributes) => {
      const data = [{ fully_qualified_name: 'orders', selected: true, ...attributes }];
      const file = writeFile('discovery.json', JSON.stringify(data));
      expect(() => readSchemaMappingFile(file)).toThrow(/discovery/i);
    },
  );

  it('accepts a valid raw array with fully_qualified_name', () => {
    const filePath = writeFile('valid.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', selected: true, fields: null },
      { fully_qualified_name: 'schema.table_b', selected: false, fields: null },
    ]));

    const result = readSchemaMappingFile(filePath);
    expect(result).toHaveLength(2);
    expect(result[0].fully_qualified_name).toBe('schema.table_a');
    expect(result[0].selected).toBe(true);
    expect(result[1].selected).toBe(false);
  });

  it('rejects wrapped list JSON ({ data: [...] })', () => {
    const filePath = writeFile('wrapped.json', JSON.stringify({
      data: [
        { fully_qualified_name: 'schema.table_a', selected: true, fields: null },
      ],
      total: 1,
      limit: 25,
      offset: 0,
    }));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/wrapped list JSON/);
    try {
      readSchemaMappingFile(filePath);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rejects items missing fully_qualified_name', () => {
    const filePath = writeFile('missing-fqn.json', JSON.stringify([
      { object: 'schema.table_a', selected: true, fields: null },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/fully_qualified_name/);
    try {
      readSchemaMappingFile(filePath);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rejects non-array JSON (plain object)', () => {
    const filePath = writeFile('object.json', JSON.stringify({ fully_qualified_name: 'x' }));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/JSON array/);
    try {
      readSchemaMappingFile(filePath);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rejects invalid JSON', () => {
    const filePath = writeFile('bad.json', '{ not valid json !!!');

    expect(() => readSchemaMappingFile(filePath)).toThrow(/Failed to parse/);
    try {
      readSchemaMappingFile(filePath);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rejects items with empty fully_qualified_name', () => {
    const filePath = writeFile('empty-fqn.json', JSON.stringify([
      { fully_qualified_name: '', selected: true, fields: null },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/fully_qualified_name/);
  });

  it('rejects missing selected field', () => {
    const filePath = writeFile('no-selected.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', fields: null },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/"selected" must be a boolean/);
    try {
      readSchemaMappingFile(filePath);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rejects non-boolean selected', () => {
    const filePath = writeFile('string-selected.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', selected: 'yes', fields: null },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/"selected" must be a boolean/);
  });

  it('rejects fields as a non-array non-null value', () => {
    const filePath = writeFile('bad-fields.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', selected: true, fields: 'all' },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/"fields" must be null or an array/);
  });

  it('rejects fields array with non-object entries', () => {
    const filePath = writeFile('bad-field-entry.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', selected: true, fields: ['name'] },
    ]));

    expect(() => readSchemaMappingFile(filePath)).toThrow(/fields\[0\] is not an object/);
  });

  it.each([
    { fields: { name: 'id', selected: true } },
    { fields: [[]] },
    { fields: [{ selected: true }] },
    { fields: [{ name: '   ', selected: true }] },
    { fields: [{ name: 'id' }] },
    { fields: [{ name: 'id', selected: 'false' }] },
    { fields: [{ name: 'id', selected: true, primary_key: 'yes' }] },
    { fields: [{ name: 'id', selected: true, cursor_field: 1 }] },
    { fields: [{ name: 'id', selected: true, deleted: 'no' }] },
    { fields: [{ name: 'id', selected: true, activation_target_field: [null] }] },
    { fields: [{ name: 'id', selected: true, activation_lookup: [1] }] },
    { activation_target: 'Account' },
    { activation_behaviour: true },
    { selected_merge_keys: 'Id' },
    { selected_merge_keys: ['Id', null] },
    { fields: [{ name: 'id', selected: true, activation_target_field: ['A', 'A'] }] },
    { fields: [{ name: 'id', selected: true, activation_target_field: 'A', activation_lookup: [null, null] }] },
    { fields: [{ name: 'id', selected: true, activation_target_field: 'A', activation_lookup: { relationship_api_name: false } }] },
    { fields: [{ name: 'id', selected: true }, { name: 'id', selected: false }] },
  ])('rejects malformed field selections %j', attributes => {
    const selection = { fully_qualified_name: 'schema.orders', selected: true, ...attributes };
    const file = writeFile('bad-fields.json', JSON.stringify([selection]));
    expect(() => readSchemaMappingFile(file)).toThrow(/fields|activation setting/i);
  });

  it('keeps null and omitted key and cursor flags distinct from explicit overrides on import', () => {
    const fields = [
      { name: 'id', selected: true, primary_key: true, cursor_field: false },
      { name: 'updated_at', selected: true, primary_key: false, cursor_field: true },
      { name: 'notes', selected: true, primary_key: null, cursor_field: null },
      { name: 'email', selected: false },
    ];
    const rows = [{ fully_qualified_name: 'schema.orders', selected: true, fields }];
    expect(readSchemaMappingFile(writeFile('flags.json', JSON.stringify(rows)))).toStrictEqual(rows);
  });

  it('round-trips exported flags, activation mappings and absent field lists', () => {
    const row = { fully_qualified_name: 'schema.orders', selected: true };
    const exported = schemaMappingFromRpcRow({
      mapping_id: 'm1', selected_source_metadata: { ...row, fields: [
        { name: 'id', selected: true, primary_key: true, activation_target_field: 'Id' },
        { name: 'account', selected: true, activation_target_field: ['AccountId', 'ContactId'],
          activation_lookup: [{ reference_to: ['Account'], relationship_name: 'Account' }, null] },
        { name: 'notes', selected: true, primary_key: null, cursor_field: null },
        { name: ' email ', selected: false, deleted: true },
      ] },
    }, { withFields: true });
    expect(exported.fields).toContainEqual({ name: 'notes', selected: true, primary_key: null, cursor_field: null });
    const rows = [exported, { ...row, fields: null }, { ...row, fields: [] }, row];
    expect(readSchemaMappingFile(writeFile('selections.json', JSON.stringify(rows)))).toEqual(rows);
  });

  it('keeps saved activation values and explicit nulls ahead of stale catalog defaults', () => {
    const saved = {
      activation_target: { object: 'Contact' }, activation_behaviour: null, selected_merge_keys: ['Id'],
    };
    const row = schemaMappingFromRpcRow({
      fully_qualified_source_object_name: ' contacts ',
      selected_source_metadata: { selected: true, ...saved },
      merged_metadata: { activation_target: { object: 'Account' }, activation_behaviour: { mode: 'old' },
        selected_merge_keys: ['other'], fields: [] },
    }, { withFields: true });
    expect(row).toEqual({ fully_qualified_name: ' contacts ', selected: true, fields: [], ...saved });
    expect(readSchemaMappingFile(writeFile('activation.json', JSON.stringify([row])))).toEqual([row]);
  });

  it('accepts valid fields array with objects', () => {
    const filePath = writeFile('valid-fields.json', JSON.stringify([
      { fully_qualified_name: 'schema.table_a', selected: true, fields: [{ name: 'col1', selected: true }] },
    ]));

    const result = readSchemaMappingFile(filePath);
    expect(result).toHaveLength(1);
  });

  it('throws NOT_FOUND for missing file', () => {
    expect(() => readSchemaMappingFile('/nonexistent/path.json')).toThrow(/not found/);
    try {
      readSchemaMappingFile('/nonexistent/path.json');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('NOT_FOUND');
    }
  });
});

describe('schemaMappingFromRpcRow', () => {
  it('exports object-only rows in schema select/create format', () => {
    const result = schemaMappingFromRpcRow({
      mapping_id: 'mapping-1',
      fully_qualified_source_object_name: 'public.accounts',
      selected_source_metadata: { selected: true },
      merged_metadata: {
        fully_qualified_name: 'public.accounts',
        selected: true,
        fields: [{ name: 'id', selected: true }],
      },
    });

    expect(result).toStrictEqual({
      fully_qualified_name: 'public.accounts',
      selected: true,
    });
  });

  it('exports selection flags without copying unrelated catalog attributes', () => {
    const result = schemaMappingFromRpcRow({
      mapping_id: 'mapping-1',
      fully_qualified_source_object_name: 'public.accounts',
      selected_source_metadata: { selected: true },
      merged_metadata: {
        fully_qualified_name: 'public.accounts',
        selected: true,
        activation_target: { object: 'Account' },
        selected_merge_keys: ['id'],
        foreign_keys: [],
        fields: [
          {
            name: 'id',
            sensitive: false,
            selected: true,
            primary_key: true,
            cursor_field: false,
            canonical_type: 'TEXT',
            source_primary_key: true,
          },
          {
            name: 'updated_at',
            selected: true,
            primary_key: false,
            cursor_field: true,
            activation_target_field: 'LastModifiedDate',
          },
        ],
      },
    }, { withFields: true });

    expect(result).toEqual({
      fully_qualified_name: 'public.accounts',
      selected: true,
      activation_target: { object: 'Account' },
      selected_merge_keys: ['id'],
      fields: [
        { name: 'id', selected: true, primary_key: true, cursor_field: false },
        {
          name: 'updated_at',
          selected: true,
          primary_key: false,
          cursor_field: true,
          activation_target_field: 'LastModifiedDate',
        },
      ],
    });
  });

  it('treats catalog rows without saved mappings as deselected', () => {
    const result = schemaMappingFromRpcRow({
      mapping_id: null,
      fully_qualified_source_object_name: 'public.new_table',
      selected_source_metadata: null,
      merged_metadata: {
        fully_qualified_name: 'public.new_table',
        fields: [{ name: 'id', selected: false }],
      },
    }, { withFields: true });

    expect(result).toEqual({
      fully_qualified_name: 'public.new_table',
      selected: false,
      fields: [{ name: 'id', selected: false }],
    });
  });

  it.each(['selected_source_metadata', 'merged_metadata'])(
    'preserves field deletion state from %s without changing selection intent',
    (metadataKey) => {
      const result = schemaMappingFromRpcRow({
        mapping_id: 'mapping-1',
        source_fully_qualified_name: 'devices',
        [metadataKey]: {
          selected: true,
          fields: [
            { name: 'lastActivity', selected: true, deleted: false },
            { name: 'lastActivity__v_text', selected: true, deleted: true },
            { name: 'id', selected: true, primary_key: true },
          ],
        },
      }, { withFields: true });

      expect(result.fields).toEqual([
        { name: 'lastActivity', selected: true, deleted: false },
        { name: 'lastActivity__v_text', selected: true, deleted: true },
        { name: 'id', selected: true, primary_key: true },
      ]);
    },
  );
});

describe('assertMappingSaveSuccess', () => {
  it('returns result on full success', () => {
    const result = assertMappingSaveSuccess([{
      processed_count: 3,
      inserted_count: 3,
      updated_count: 0,
      snapshotted_count: 3,
      error_count: 0,
      error_messages: [],
    }]);

    expect(result.processed_count).toBe(3);
    expect(result.inserted_count).toBe(3);
    expect(result.error_count).toBe(0);
  });

  it('throws on partial failure (error_count > 0)', () => {
    const rpcResult = [{
      processed_count: 3,
      inserted_count: 2,
      updated_count: 0,
      snapshotted_count: 2,
      error_count: 1,
      error_messages: [
        { fully_qualified_name: 'schema.missing_table', message: 'No catalog entry found' },
      ],
    }];

    expect(() => assertMappingSaveSuccess(rpcResult)).toThrow(/1 of 3 object\(s\) failed/);
    expect(() => assertMappingSaveSuccess(rpcResult)).toThrow(/schema\.missing_table/);
    try {
      assertMappingSaveSuccess(rpcResult);
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe('API_ERROR');
    }
  });

  it('throws on null/empty result', () => {
    expect(() => assertMappingSaveSuccess(null)).toThrow(/No result/);
    expect(() => assertMappingSaveSuccess([])).toThrow(/No result/);
  });

  it('includes multiple error details in message', () => {
    const rpcResult = [{
      processed_count: 5,
      inserted_count: 3,
      updated_count: 0,
      snapshotted_count: 3,
      error_count: 2,
      error_messages: [
        { fully_qualified_name: 'table_a', message: 'No catalog entry found' },
        { fully_qualified_name: 'table_b', message: 'Some other error' },
      ],
    }];

    try {
      assertMappingSaveSuccess(rpcResult);
    } catch (err: unknown) {
      const msg = (err as Error).message;
      expect(msg).toContain('2 of 5');
      expect(msg).toContain('table_a');
      expect(msg).toContain('table_b');
    }
  });
});
