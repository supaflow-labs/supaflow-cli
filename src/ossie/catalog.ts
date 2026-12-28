// Generated from supaflow-app by sync-metrics.mjs.
import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';
import type { Dataset, Field } from '../lib/modelValidation.js';

type Column = Field & { suggest: boolean };
type CatalogTable = { source: Dataset['source']; fields: Column[] | null };

// Never interpret database diagnostics as file validation messages.
export async function importRpc(client: DynamicSupabaseClient, method: string, args: Record<string, unknown>) {
  const { data, error } = await client.rpc(method, args);
  if (error) throw new Error(/^[A-Z_]+$/.test(error.message) ? error.message : 'OSSIE_RPC_FAILED');
  return data;
}

// The same SQL projection and digest run inside the draft transaction.
export async function importCatalog(client: DynamicSupabaseClient, workspace: string, datasource: string, sources: string[][]) {
  const data = await importRpc(client, 'ossie_import_catalog', {
    p_workspace_id: workspace, p_datasource_id: datasource, p_sources: sources,
  });
  if (Number.isInteger(data?.unresolved)) {
    const name = sources[data.unresolved].join('.');
    throw new Error(data.ambiguous ? 'Ambiguous table ' + name + '. Include the catalog and schema.'
      : 'Unknown or unavailable table ' + name);
  }
  if (!data?.revision || !Array.isArray(data.tables) || data.tables.length !== sources.length)
    throw new Error('REVIEW_CHANGED');
  const suggested = new Set<Field>();
  const tables = data.tables.map((table: CatalogTable, i: number) => {
    if (!table.fields?.length) throw new Error('Unknown or unavailable table ' + sources[i].join('.'));
    const fields = table.fields.map(column => {
      const field: Field = { name: column.name, canonical_type: column.canonical_type ?? undefined,
        exclude_samples: column.exclude_samples || undefined };
      if (column.suggest === true) suggested.add(field);
      return field;
    });
    return { source: table.source, fields };
  });
  const warehouse = data.warehouse ?? tables.some((t: CatalogTable) => t.source.catalog !== 'lake');
  return { tables, warehouse, revision: data.revision as string, eligible: (_: unknown, field: Field) => suggested.has(field) };
}
