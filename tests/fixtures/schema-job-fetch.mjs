// Preloaded only in test subprocesses. Both the CLI and its stdio server use
// the real Supabase client, with no requests allowed to leave the process.
function catalogRow(name, metadata, selected = false) {
  return {
    fully_qualified_source_object_name: 'schema.' + name,
    selected_source_metadata: selected ? { selected: true } : null,
    merged_metadata: { ...metadata, selected, fields: [] },
  };
}

const catalog = [
  catalogRow('deleted', { deleted: true, skipped_reason: 'DELETED_FROM_SOURCE' }, true),
  catalogRow('fixable', { skipped_reason: 'MISSING_CURSOR' }),
  catalogRow('full_sync', { incremental_strategy: 'UNSUPPORTED' }),
  catalogRow('removed', { deleted: true }),
  catalogRow('tracking', { skipped_reason: 'CHANGE_TRACKING_NOT_ENABLED' }),
  catalogRow('unsupported', { skipped_reason: 'UNSUPPORTED_TYPE' }),
];

globalThis.fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(input);
  switch (pathname) {
    case '/rest/v1/workspaces_with_access':
      return Response.json({ id: 'workspace-1', name: 'Test' });
    case '/rest/v1/pipelines_and_datasources':
      return Response.json({ pipeline_id: 'pipeline-1', source_datasource_id: 'source-1' });
    case '/rest/v1/rpc/get_pipeline_metadata_mappings':
      return Response.json(JSON.parse(init.body).p_offset ? [] : catalog);
    case '/rest/v1/rpc/get_pipeline_metadata_mappings_keyset':
    case '/rest/v1/rpc/get_pipeline_object_fields': {
      const args = JSON.parse(init.body);
      if (args.p_deleted_object_mode !== 'INCLUDE_SELECTED') throw new Error('Wrong deletion mode');
      if (args.p_after_fully_qualified_name) return Response.json([]);
      const name = args.p_fully_qualified_source_object_name;
      return Response.json(catalog.filter(row =>
        (!name || row.fully_qualified_source_object_name === name) &&
        (!row.merged_metadata.deleted || row.merged_metadata.selected),
      ));
    }
    case '/rest/v1/pipeline_metadata_mappings': {
      if (searchParams.has('id')) return Response.json([]);
      const fields = [null, [], [{ name: 'email', selected: false }]];
      return Response.json(fields.map((value, index) => ({
        id: String(index + 1),
        source_fully_qualified_name: ['schema.a', 'schema.b', 'schema.c'][index],
        selected_source_metadata: { selected: true, fields: value },
      })));
    }
    case '/rest/v1/jobs': {
      const id = searchParams.get('id').slice(3);
      const row = {
        id,
        job_status: 'completed',
        job_response: id.endsWith('1')
          ? { total_rows_source: 42, total_rows_destination: 0 }
          : { total_rows_source: 0 },
      };
      const columns = searchParams.get('select').split(',');
      return Response.json(Object.fromEntries(columns.map((key) => [key, row[key]])));
    }
    case '/rest/v1/job_details_v2':
      return Response.json([]);
    default:
      throw new Error(`Unexpected test request to ${pathname}`);
  }
};
