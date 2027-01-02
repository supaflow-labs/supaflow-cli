// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';
export type Field = { name: string; expression?: ModelExpression; canonical_type?: string; description?: string; exclude_samples?: boolean; precision?: number; scale?: number; dimension?: { is_time?: boolean } };
export type ModelExpression = { sql: string; nonportable_dialects?: { dialect: string; expression: string }[] };
export type Dataset = {
  name: string;
  source: { schema: string; table: string; catalog: string; datasource_id: string };
  description?: string;
  primary_key?: string[];
  unique_keys?: string[][];
  fields: Field[];
};
export type Definition = {
  graph?: import("./format2.js").Model;
  name: string;
  description?: string;
  format_version: number;
  datasets: Dataset[];
  metrics: { name: string; dates?: string[]; missing?: string[]; description?: string; dataset?: string; allowed_joins?: string[]; allowed_filters?: string[]; allowed_dimensions?: string[]; expression?: ModelExpression }[];
  relationships?: { name?: string; from: string; to: string; from_columns: string[]; to_columns: string[]; cardinality: string }[];
};
// Shared by Analytics, hosted MCP and the CLI mirror. Keep projections explicit:
// the revision can include editor provenance, expressions and unrelated metrics.
import { editorView, fieldAt } from './format2.js';
import { z } from 'zod';


import { queryResults, submitQuery } from './query.api.js';

const name = z.string().min(1);
const rows = z.number().int().min(1).max(1000);
const grain = z.enum(['day', 'week', 'month', 'quarter', 'year']);
const dimension = z.union([name, z.strictObject({ field: name, grain })]);
// Match validate_query_arguments before submitting a billable job. Only the
// worker knows the field's physical type and whether timestamps need an offset.
const text = z.string().min(1).refine(v => Array.from(v).length <= 128).meta({ maxLength: 128 });
// JSON numbers outside the safe range can lose precision before the worker
// sees them. IDs travel as strings, including IDs backed by numeric columns.
const numeric = z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const distinct = (item: z.ZodString | z.ZodNumber | z.ZodBoolean) =>
  z.array(item).min(1).max(100).refine(values => new Set(values).size === values.length,
    'Use distinct values in an in filter.').meta({ uniqueItems: true });
const day = z.iso.date();
const bound = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/)
  .refine(v => !v.startsWith('0000') && day.safeParse(v.slice(0, 10)).success, 'Use a valid ISO date or timestamp.');
const filter = z.discriminatedUnion('op', [
  z.strictObject({ field: name, op: z.enum(['eq','ne']), value: z.union([text, numeric, z.boolean()]) }),
  z.strictObject({ field: name, op: z.literal('in'), value: z.union([distinct(text), distinct(numeric), distinct(z.boolean())]) }),
  z.strictObject({ field: name, op: z.enum(['gt','gte','lt','lte']), value: z.union([numeric, bound]) }),
]);
const filters = z.array(filter).refine(items => {
  const seen = new Map<string, string>();
  for (const { field, op } of items) {
    const prior = seen.get(field);
    if (!prior) seen.set(field, op);
    else if ((['gt','gte'].includes(prior) && ['lt','lte'].includes(op)) ||
      (['lt','lte'].includes(prior) && ['gt','gte'].includes(op))) seen.set(field, 'range');
    else return false;
  }
  return true;
}, 'Only a lower and an upper bound can share a field.')
  .describe('Use metrics_describe operators. IDs are strings. Use eq or ne, in with 1–100 distinct values, or paired numeric or temporal bounds. For timestamps use date-only values only with gte or lt.');
const selection = { model: name, metric: name };
export const metricTools = {
  metrics_search: {
    title: 'Find published metrics', readOnly: true,
    description: 'Reuse an existing metric for breakdowns. For bookings by owner, find won_bookings and describe the owner field before querying. Never create a metric for a grouping. Search visible published names and descriptions for free. Try words from the reviewed name or description in any order. Ask when several definitions fit. Then omit keywords and browse every page before ruling out a match. Describe candidates before spending credits.',
    inputSchema: z.strictObject({ keywords: z.string().max(512).optional(), page: z.int().positive().optional() }),
  },
  metrics_describe: {
    title: 'Describe a published metric', readOnly: true,
    description: 'Use the stable model name. Check population, dates and allowed fields. Clarify ambiguous matches first. Explain missing restrictions or data, never substitute another measure or infer monthly flows from a snapshot.',
    inputSchema: z.strictObject(selection),
  },
  metric_query: {
    title: 'Run a published metric', readOnly: false,
    description: 'Run a billable Supaflow metric query on its published destination. Pin the described revision. Use allowed fields and explicit source-timezone ranges (gte inclusive, lt exclusive). Poll query_results. On stale revision describe again and ask before rerunning. Never retry as SQL.',
    inputSchema: z.strictObject({ ...selection, revision: name.optional(), dimensions: z.array(dimension).optional(),
      date: name.optional(), period: z.tuple([bound, bound]).optional()
        .describe('Inclusive start and exclusive end on the selected metric date in the source timezone.'),
      filters: filters.optional(), limit: rows.optional(),
      order_by: z.array(z.strictObject({ field: name, direction: z.enum(['asc', 'desc']) })).optional() }),
  },
  query_execute: {
    title: 'Run exploratory Lake SQL', readOnly: false,
    description: 'Exploratory, billable. Only after explicit agreement from an authorized workspace owner with project edit access. Confirm source and grain first. One read-only SELECT on managed Lake. Label answers Exploratory and state assumptions. Never use as a failed metric fallback.',
    inputSchema: z.strictObject({ datasource: z.uuid(), sql: name.max(65536) }),
  },
  query_results: {
    title: 'Read private query results', readOnly: true,
    description: 'Poll your existing job. Never resubmit to poll or recover expiry. Default 100 rows, maximum 1000. has_more means stored rows remain, truncated means worker omissions. Preserve nulls. Never sum percentages or infer totals from partial groups.',
    inputSchema: z.strictObject({ job_id: z.uuid(), row_limit: rows.optional() }),
  },
};
export type MetricTool = keyof typeof metricTools;
export type Publication = { model: string; display_name: string; datasource_id: string; publication: number; publication_id: string };
export type Summary = Publication & { metric: string; description: string | null };
type Search = { metrics: Summary[]; visible_total: number; matched_total: number; has_more: boolean; publication: Publication | null };

export async function searchMetrics(client: DynamicSupabaseClient, workspace: string, keywords?: string, page = 1, model?: string) {
  const { data, error } = await client.rpc('metrics_search', {
    p_workspace_id: workspace, p_keywords: keywords ?? null, p_page: page, p_model: model ?? null,
  });
  if (error) throw error;
  return data as Search;
}

export async function describeMetric(client: DynamicSupabaseClient, workspace: string, model: string, metric: string) {
  const { publication: pub } = await searchMetrics(client, workspace, undefined, 1, model);
  if (!pub || pub.model !== model) throw new Error('UNKNOWN_MODEL');
  const live = await readPublication(client, workspace, pub);
  return selectMetric(live, pub, metric);
}

export async function readPublication(client: DynamicSupabaseClient, workspace: string, pub: Publication) {
  const model = pub.model;
  const { data, error } = await client.rpc('get_semantic_model_revisions', {
    p_workspace_id: workspace, p_model: model, p_datasource_id: pub.datasource_id, p_revision_id: pub.publication_id,
  });
  if (error) throw error;
  const live: { is_current: boolean; status: string; model: string; version: number; revision_id: string; revision: string; definition: Definition; bindings_current: boolean | null } = data?.[0];
  if (!live?.is_current || live.status !== 'published' || live.model !== model || live.version !== pub.publication ||
      live.revision_id !== pub.publication_id || !live.revision || live.definition?.name !== model) throw new Error('STALE_REVISION');
  return { doc: editorView(live.definition), revision: live.revision, current: live.bindings_current };
}

export function selectMetric(live: Awaited<ReturnType<typeof readPublication>>, pub: Publication, metric: string) {
  const doc = live.doc;
  const selected = doc.metrics.find(m => m.name === metric);
  if (!selected) throw new Error('UNKNOWN_METRIC');
  const definition = { ...doc, metrics: [selected] };
  return { pub, definition, description: describeFields(definition, pub, live.revision, live.current) };
}

function describeFields(doc: Definition, pub: Publication, revision: string, current: boolean | null) {
  const m = doc.metrics[0];
  const base = doc.datasets.find(d => d.name === m.dataset);
  const dimensions = m.allowed_dimensions ?? [];
  const graph = doc.graph!;
  const metric = graph.metrics[m.name];
  const filters = Array.from(new Set([...graph.scopes[metric.scope].filters, ...metric.extra_filters ?? []]));
  const fields = Array.from(new Set([...dimensions, ...filters])).map(field => {
    const f = fieldAt(graph, m.dataset!, field);
    if (!f) throw new Error('INVALID_BINDING');
    const type = f.type;
    const date = type === 'date' || type === 'timestamp';
    const operators = date || type === 'decimal' ? ['eq','ne','in','gt','gte','lt','lte'] : ['eq','ne','in'];
    return { field, type, description: f.description, operators: filters.includes(field) ? operators : [],
      grains: m.dates?.includes(field) ? grain.options : [], date };
  });
  return { model: pub.model, display_name: pub.display_name, publication: pub.publication, revision,
    metric: m.name, description: m.description ?? null, population: [base?.description, m.description]
      .filter((text, i, all) => text && all.indexOf(text) === i).join(' · ') || null,
    base_table: base?.source?.table ?? m.dataset, grain: base?.primary_key ?? base?.unique_keys?.[0] ?? null,
    allowed_dimensions: dimensions, allowed_filters: filters, allowed_joins: m.allowed_joins ?? [],
    joins: (doc.relationships ?? []).filter(r => r.name && m.allowed_joins?.includes(r.name))
      .map(({name, from, to, cardinality, from_columns, to_columns}) => ({name, from, to, cardinality, from_columns, to_columns})),
    fields, has_date_field: fields.some(f => f.date), timezone: graph.source.timezone, default_date:metric.date, dates:m.dates, unit:metric.unit, missing_counts:m.missing,
    warnings: current === false ? ['Model bindings changed. The server checks the datasets used by this metric.'] : [] };
}

const advice: Record<string, string> = {
  ACCESS_DENIED: 'Check workspace, destination and job ownership.',
  NO_QUERY_PROJECT: 'Check for an active eligible pipeline project and required access.',
  BILLING_BLOCKED: 'Query not submitted. Check billing and spending limits.',
  INSUFFICIENT_CREDITS: 'Check available credits.',
  STALE_REVISION: 'Describe the current publication and ask before rerunning.',
  UNKNOWN_MODEL: 'Browse visible published models.', UNKNOWN_METRIC: 'Describe an available metric.',
  DUPLICATE_LOOKUP_KEY: 'Ask an editor to remove duplicate lookup keys.',
  JOIN_TYPE_MISMATCH: 'Ask an editor to align the key types.',
  INVALID_BINDING: 'Check the approved bindings and metric expression with an editor.',
  INVALID_FILTER: 'Check metrics_describe for allowed fields and operators. Use one scalar for eq, a distinct single-type list for in, or ISO dates or timestamps for gte and lt. Do not retry as SQL.',
  READ_ONLY_REQUIRED: 'Only a single read-only SELECT is supported.',
  QUERY_FAILED: 'The job failed. Review the query before any further action.',
  TEMPORARY_UPSTREAM_FAILURE: 'Status is unknown. Retry reads only. Never repeat a submission to check progress.',
};
export function queryFailure(error: unknown) {
  const message = String((error as Error)?.message ?? error);
  const code = message === 'Job admission denied' ? 'BILLING_BLOCKED' : message.split(':')[0];
  if (Object.hasOwn(advice, code)) return { code, message: advice[code] };
  if (/^(INVALID_(REQUEST|ORDER)|DIMENSION_NOT_ALLOWED|FILTER_NOT_ALLOWED|JOIN_NOT_ALLOWED|STALE_BINDING|RESULT_TOO_LARGE|UNSUPPORTED_RESULT_TYPE|TIMED_OUT|CANCELLED)$/.test(code))
    return { code, message: 'Review the published scope and request. Do not retry as SQL.' };
  return { code: 'TEMPORARY_UPSTREAM_FAILURE', message: advice.TEMPORARY_UPSTREAM_FAILURE };
}

export async function runMetricTool(client: DynamicSupabaseClient, workspace: string, tool: MetricTool,
  input: Record<string, unknown>, governedOnly = false): Promise<Record<string, unknown>> {
  const parsed = metricTools[tool].inputSchema.safeParse(input);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.path[0] === 'filters')) throw new Error('INVALID_FILTER');
    throw new Error('INVALID_REQUEST');
  }
  if (tool === 'metrics_search') {
    const { keywords, page } = metricTools.metrics_search.inputSchema.parse(input);
    const result = await searchMetrics(client, workspace, keywords, page);
    return { ...result, publication: undefined, metrics: result.metrics.map(({model, display_name, metric, description}) =>
      ({model, display_name, metric, description})), next_step: result.has_more ? 'Check remaining pages.' :
      'Browse without keywords and describe plausible matches. Clarify ambiguity before a billable run.' };
  }
  if (tool === 'metrics_describe') {
    const { model, metric } = metricTools.metrics_describe.inputSchema.parse(input);
    return (await describeMetric(client, workspace, model, metric)).description;
  }
  if (tool === 'query_results') {
    const {job_id, row_limit} = metricTools.query_results.inputSchema.parse(input);
    const status = await queryResults(client, job_id, row_limit, { workspace, governedOnly });
    if (status.status === 'completed') return { ...status, next_step: 'Use an ungrouped query for totals. Preserve nulls and report partial results.' };
    return { job_id, ...status, ...(status.error && { next_step: queryFailure(status.error).message }) };
  }
  if (governedOnly && tool === 'query_execute') throw new Error('ACCESS_DENIED');
  const id = await submitQuery(client, workspace, tool, parsed.data, true);
  return { job_id: id, governance: tool === 'metric_query' ? 'governed' : 'exploratory',
    next_step: 'Poll query_results with this job_id. Never repeat submission to check progress.' };
}
