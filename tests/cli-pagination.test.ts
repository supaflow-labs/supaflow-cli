import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import {
  fetchDefaultPipelineObjectMappings,
  fetchSelectedPipelineMappings,
} from '../src/commands/pipelines.js';
import { fetchAllJobObjectDetails } from '../src/commands/jobs.js';
import { selectionFileObjectFromCatalogRow } from '../src/lib/schema-availability.js';

it('does not preselect objects blocked by policy', () => {
  const row = {
    fully_qualified_source_object_name: 'orders',
    source_metadata: { skipped_reason: 'BLOCKED_BY_GOVERNANCE' },
  };
  expect(selectionFileObjectFromCatalogRow(row).selected).toBe(false);
});

function metadataRow(name: string, sourceMetadata: Record<string, unknown> = {}) {
  return { fully_qualified_source_object_name: name, source_metadata: sourceMetadata };
}

function keysetClient(rowsByTable: Record<string, Array<Record<string, unknown>>>, cap = 2) {
  const cursors: Array<{ table: string; key: string; cursor: string | null }> = [];
  const predicates: Array<{ table: string; column: string; value: unknown }> = [];
  const from = vi.fn((table: string) => {
    let key = 'id';
    let cursor: string | null = null;
    const query: any = {
      select: vi.fn(() => query),
      eq: vi.fn((column: string, value: unknown) => {
        predicates.push({ table, column, value });
        return query;
      }),
      gt: vi.fn((column: string, value: string) => {
        key = column;
        cursor = value;
        return query;
      }),
      order: vi.fn((column: string) => {
        key = column;
        return query;
      }),
      limit: vi.fn(async () => {
        cursors.push({ table, key, cursor });
        return {
          data: (rowsByTable[table] ?? [])
            .filter((row) => cursor === null || String(row[key]) > cursor)
            .sort((left, right) => String(left[key]).localeCompare(String(right[key])))
            .slice(0, cap),
          error: null,
        };
      }),
    };
    return query;
  });
  return {
    client: { from } as unknown as Pick<SupabaseClient, 'from'>,
    cursors,
    predicates,
  };
}

describe('CLI complete-read consumers', () => {
  it('builds the default pipeline selection from every catalog keyset page', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: [metadataRow('catalog.schema.a'), metadataRow('catalog.schema.b')],
        error: null,
      })
      .mockResolvedValueOnce({ data: [metadataRow('catalog.schema.c')], error: null })
      .mockResolvedValueOnce({ data: [], error: null });

    const mappings = await fetchDefaultPipelineObjectMappings(
      { rpc } as unknown as Pick<SupabaseClient, 'rpc'>,
      'datasource-1',
    );

    expect(mappings).toEqual([
      { fully_qualified_name: 'catalog.schema.a', selected: true, fields: null },
      { fully_qualified_name: 'catalog.schema.b', selected: true, fields: null },
      { fully_qualified_name: 'catalog.schema.c', selected: true, fields: null },
    ]);
  });

  it('matches the UI availability rules when selecting default pipeline objects', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          metadataRow('catalog.schema.available'),
          metadataRow('catalog.schema.unsupported', { skipped_reason: 'UNSUPPORTED_TYPE' }),
          metadataRow('catalog.schema.deleted-reason', {
            skipped_reason: 'DELETED_FROM_SOURCE',
          }),
          metadataRow('catalog.schema.change-tracking', {
            skipped_reason: 'CHANGE_TRACKING_NOT_ENABLED',
          }),
          metadataRow('catalog.schema.fixable', { skipped_reason: 'MISSING_CURSOR' }),
          metadataRow('catalog.schema.deleted-flag', { deleted: true }),
        ],
        error: null,
      })
      .mockResolvedValueOnce({ data: [], error: null });

    const mappings = await fetchDefaultPipelineObjectMappings(
      { rpc } as unknown as Pick<SupabaseClient, 'rpc'>,
      'datasource-1',
    );

    expect(
      mappings.map(({ fully_qualified_name, selected }) => ({
        fully_qualified_name,
        selected,
      })),
    ).toEqual([
      { fully_qualified_name: 'catalog.schema.available', selected: true },
      { fully_qualified_name: 'catalog.schema.unsupported', selected: false },
      { fully_qualified_name: 'catalog.schema.deleted-reason', selected: false },
      { fully_qualified_name: 'catalog.schema.change-tracking', selected: false },
      { fully_qualified_name: 'catalog.schema.fixable', selected: true },
      { fully_qualified_name: 'catalog.schema.deleted-flag', selected: false },
    ]);
  });

  it('preserves availability markers in generated catalog selection objects', () => {
    expect(
      selectionFileObjectFromCatalogRow(
        metadataRow('catalog.schema.unsupported', {
          skipped_reason: 'UNSUPPORTED_TYPE',
          skipped_reason_detail: 'Connector cannot read this object',
        }),
      ),
    ).toEqual({
      fully_qualified_name: 'catalog.schema.unsupported',
      selected: false,
      fields: null,
      deleted: false,
      skipped_reason: 'UNSUPPORTED_TYPE',
      skipped_reason_detail: 'Connector cannot read this object',
    });
  });

  it('pages saved schema selections before filtering deselected objects', async () => {
    const { client, cursors, predicates } = keysetClient({
      pipeline_metadata_mappings: [
        {
          id: '1',
          source_fully_qualified_name: 'catalog.schema.a',
          selected_source_metadata: { selected: true },
          selection_origin: 'user',
        },
        {
          id: '2',
          source_fully_qualified_name: 'catalog.schema.b',
          selected_source_metadata: { selected: false },
          selection_origin: 'user',
        },
        {
          id: '3',
          source_fully_qualified_name: 'catalog.schema.c',
          selected_source_metadata: { selected: true },
          selection_origin: 'user',
        },
      ],
    });

    const mappings = await fetchSelectedPipelineMappings(client, 'pipeline-1', false);

    expect(mappings.map((item) => item.mapping.fully_qualified_name)).toEqual([
      'catalog.schema.a',
      'catalog.schema.c',
    ]);
    expect(cursors).toEqual([
      { table: 'pipeline_metadata_mappings', key: 'id', cursor: null },
      { table: 'pipeline_metadata_mappings', key: 'id', cursor: '2' },
      { table: 'pipeline_metadata_mappings', key: 'id', cursor: '3' },
    ]);
    expect(predicates).toEqual(
      Array.from({ length: 3 }, () => ({
        table: 'pipeline_metadata_mappings',
        column: 'pipeline_id',
        value: 'pipeline-1',
      })),
    );
  });

  it('does not omit a saved mapping renamed across the active cursor', async () => {
    const initial = [
      {
        id: '1',
        source_fully_qualified_name: 'catalog.schema.a',
        selected_source_metadata: { selected: true },
      },
      {
        id: '2',
        source_fully_qualified_name: 'catalog.schema.b',
        selected_source_metadata: { selected: true },
      },
      {
        id: '3',
        source_fully_qualified_name: 'catalog.schema.c',
        selected_source_metadata: { selected: true },
      },
      {
        id: '4',
        source_fully_qualified_name: 'catalog.schema.d',
        selected_source_metadata: { selected: true },
      },
    ];
    let request = 0;
    const predicates: Array<{ column: string; value: unknown }> = [];
    const from = vi.fn(() => {
      let key = 'id';
      let cursor: string | null = null;
      const query: any = {
        select: vi.fn(() => query),
        eq: vi.fn((column: string, value: unknown) => {
          predicates.push({ column, value });
          return query;
        }),
        gt: vi.fn((column: string, value: string) => {
          key = column;
          cursor = value;
          return query;
        }),
        order: vi.fn((column: string) => {
          key = column;
          return query;
        }),
        limit: vi.fn(async () => {
          const rows = initial.map((item) =>
            request > 0 && item.id === '3'
              ? { ...item, source_fully_qualified_name: 'catalog.schema.aa' }
              : item,
          );
          request += 1;
          return {
            data: rows
              .filter((item) => cursor === null || String(item[key as keyof typeof item]) > cursor)
              .sort((left, right) =>
                String(left[key as keyof typeof left]).localeCompare(
                  String(right[key as keyof typeof right]),
                ),
              )
              .slice(0, 2),
            error: null,
          };
        }),
      };
      return query;
    });

    const result = await fetchSelectedPipelineMappings(
      { from } as unknown as Pick<SupabaseClient, 'from'>,
      'pipeline-1',
      false,
    );

    expect(new Set(result.map((item) => item.row.id))).toEqual(new Set(['1', '2', '3', '4']));
    expect(result.map((item) => item.mapping.fully_qualified_name)).toEqual([
      'catalog.schema.a',
      'catalog.schema.aa',
      'catalog.schema.b',
      'catalog.schema.d',
    ]);
    expect(predicates).toEqual(
      Array.from({ length: 3 }, () => ({ column: 'pipeline_id', value: 'pipeline-1' })),
    );
  });

  it('returns every terminal job-detail row across capped pages', async () => {
    const { client, cursors, predicates } = keysetClient({
      job_details_v2: [
        { id: 'a', fully_qualified_source_object_name: 'one' },
        { id: 'b', fully_qualified_source_object_name: 'two' },
        { id: 'c', fully_qualified_source_object_name: 'three' },
      ],
    });

    const details = await fetchAllJobObjectDetails(client, 'job-1');

    expect(details.map((row) => row.id)).toEqual(['a', 'b', 'c']);
    expect(cursors.map(({ cursor }) => cursor)).toEqual([null, 'b', 'c']);
    expect(predicates).toEqual(
      Array.from({ length: 3 }, () => ({
        table: 'job_details_v2',
        column: 'job_id',
        value: 'job-1',
      })),
    );
  });
});
