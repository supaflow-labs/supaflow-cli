// Preloaded only in test subprocesses. Both the CLI and its stdio server use
// the real Supabase client, with no requests allowed to leave the process.
globalThis.fetch = async (input) => {
  const { pathname, searchParams } = new URL(input);
  switch (pathname) {
    case '/rest/v1/workspaces_with_access':
      return Response.json({ id: 'workspace-1', name: 'Test' });
    case '/rest/v1/pipelines_and_datasources':
      return Response.json({ pipeline_id: 'pipeline-1', source_datasource_id: 'source-1' });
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
