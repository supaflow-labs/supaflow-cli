// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';
const isSafeArtifactPath = (path: string): boolean =>
  path.startsWith('logs/tenants/')
  && !path.startsWith('/')
  && !path.includes('\\')
  && !path.split('/').some((segment) => !segment || segment === '.' || segment === '..');

function downloadArtifact(client: DynamicSupabaseClient, path: string) {
  if (!isSafeArtifactPath(path)) throw new Error('Invalid artifact path.');
  return client.storage.from('project_artifacts').download(path);
}

export type QueryCommand = 'metric_query' | 'query_execute';
export type QueryResult = {
  job_id: string;
  attempt_id: string;
  datasource: string;
  mode: QueryCommand;
  governance: 'exploratory' | 'draft_validation' | 'governed';
  columns: string[];
  rows: (string | number | boolean | null)[][];
  row_count: number;
  truncated: boolean;
  has_more: boolean;
  expires_at: string;
  completed_at: string;
  model?: string;
  revision?: string;
  metric?: string;
  dimensions?: unknown[];
  filters?: unknown[];
  date?: string | null;
  period?: string[] | null;
  missing_counts?: Record<string,Record<string,number>>;
};

export async function submitQuery(client: DynamicSupabaseClient, workspace: string, command: QueryCommand, args: object, structured = false) {
  const { data, error } = await client.rpc('create_query_job', {
    p_workspace_id: workspace, p_command: command, p_args: args,
  });
  if (structured && error) throw error;
  if (structured && !data) throw new Error('INSUFFICIENT_CREDITS');
  if (error?.message === 'NO_QUERY_PROJECT') {
    throw new Error('Create an active pipeline project for this destination before running a query.');
  }
  if (error?.message === 'INVALID_BINDING' && error.details) throw new Error(error.details);
  if (error) throw error;
  if (!data) throw new Error('No job was created. Check available credits.');
  return data as string;
}

export type QueryStatus = {
  status: 'queued' | 'picked' | 'running' | 'failed' | 'timed_out' | 'cancelled' | 'skipped' | 'expired' | 'unavailable';
  error?: string;
} | { status: 'completed'; result: QueryResult };

// Both the browser and hosted tools use the caller's authenticated Storage
// session. Only the server can resolve a job to a path. Never return that
// path or a bearer link, and never submit another job while polling.
export async function queryResults(client: DynamicSupabaseClient, id: string, limit = 100,
  scope?: { workspace: string; governedOnly: boolean }): Promise<QueryStatus> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('INVALID_REQUEST');
  const args = { p_job_id: id, p_row_limit: limit };
  const { data, error } = scope ? await client.rpc('published_query_results', {
    ...args, p_workspace_id: scope.workspace, p_governed_only: scope.governedOnly,
  }) : await client.rpc('query_results', args);
  if (error) throw error;
  if (scope && (!data || data.job_id !== id || (data.mode !== 'metric_query' &&
      (scope.governedOnly || data.mode !== 'query_execute')))) throw new Error('ACCESS_DENIED');
  if (!data || data.job_id !== id) throw new Error('This query is unavailable or you no longer have access.');
  if (data.status !== 'completed') return { status: data.status, error: data.error };
  const { path, attempt_id: attempt, expires_at: expiry } = data;
  if (!(Date.parse(expiry) > Date.now())) return { status: 'expired' };
  if (typeof path !== 'string' || (scope && path.split('/')[4] !== scope.workspace) || !path.endsWith('/jobs/' + id + '/transformations/' + (attempt ? attempt + '/' : '') + 'query.json')) {
    return { status: 'unavailable' };
  }
  const { data: blob, error: readError } = await downloadArtifact(client, path);
  if (readError || !blob) return { status: Date.parse(expiry) <= Date.now() ? 'expired' : 'unavailable' };
  if (blob.size > 1024 * 1024) throw new Error('The result exceeds the query size limit.');
  let file;
  try {
    file = JSON.parse(await blob.text());
  } catch {
    return { status: 'unavailable' };
  }
  if (Date.parse(expiry) <= Date.now()) return { status: 'expired' };
  if (file?.job_id !== id || (attempt && file.attempt_id !== attempt) || file.datasource !== data.datasource ||
      file.mode !== data.mode || !Array.isArray(file.columns) || !Array.isArray(file.rows) ||
      file.row_count !== file.rows.length || file.rows.length > 1000 || typeof file.truncated !== 'boolean') {
    return { status: 'unavailable' };
  }
  if (scope && (file.governance !== (file.mode === 'metric_query' ? 'governed' : 'exploratory') ||
      'draft_revision_id' in file || file.attempt_id !== attempt)) return { status: 'unavailable' };
  const rows = file.rows.slice(0, limit);
  if (scope) {
    const { job_id, attempt_id, datasource, mode, governance, columns, truncated, snapshot,
      model, revision, metric, dimensions, filters, date, period, order_by, limit: requested } = file;
    file = { job_id, attempt_id, datasource, mode, governance, columns, truncated, snapshot,
      row_count: file.row_count, ...(mode === 'metric_query' && { model, revision, metric, dimensions, filters, date, period, order_by,
        limit: requested, missing_counts: file.missing_counts }) };
  }
  return { status: 'completed', result: { ...file, rows, row_count: rows.length, has_more: rows.length < file.row_count,
    completed_at: data.completed_at, expires_at: expiry } };
}
