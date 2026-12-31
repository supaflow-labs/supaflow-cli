// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';
// Shared server and CLI contract. An approval is a comparison with a fresh
// preview. Authorization and optimistic concurrency remain database checks.
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { addsTables, reviewedDefinition, reviewSchema } from './modelValidation.js';
import type { Definition } from './modelValidation.js';
import { sampleWarnings } from '../ossie/sampleWarnings.js';
import { queryResults } from './query.api.js';

const name = z.string().trim().min(1).max(255);
const target = { datasource: z.uuid(), model: name };
const confirm = { confirm: z.boolean().optional(), approval: z.string().length(64).optional() };
// Omission preserves the previous value. Only optional properties can be
// cleared with null. Field edits merge by name, while other arrays replace.
const identifier = z.string().min(1);
const description = z.string().describe('Replacement description. Pass null to remove it.').nullish();
const fieldEdit = z.union([
  z.strictObject({ name: identifier, remove: z.literal(true) }),
  z.strictObject({
    name: identifier,
    remove: z.literal(false).optional(),
    description,
    canonical_type: identifier.nullish(),
    precision: z.int().nullish(),
    scale: z.int().nullish(),
    exclude_samples: z.boolean().describe('Exclude samples. An existing exclusion must be preserved.').nullish(),
    dimension: z.strictObject({ is_time: z.boolean().describe('Use as a time dimension.').nullish() }).nullish(),
  }),
]);
const datasetPatch = z.strictObject({
  description,
  source: z.strictObject({
    datasource_id: z.uuid(), catalog: identifier, schema: z.string(), table: identifier,
  }).optional(),
  fields: z.array(fieldEdit).optional(),
  primary_key: z.array(identifier).nullish(),
  unique_keys: z.array(z.array(identifier)).nullish(),
});
const relationshipPatch = z.strictObject({
  from: identifier.optional(),
  to: identifier.optional(),
  from_columns: z.array(identifier).optional(),
  to_columns: z.array(identifier).optional(),
  cardinality: z.literal('ManyToOne').optional(),
});
const metricPatch = z.strictObject({
  description,
  dataset: identifier.optional(),
  expression: z.strictObject({ sql: z.string().min(1) }).optional(),
  allowed_joins: z.array(identifier).nullish(),
  allowed_dimensions: z.array(identifier).nullish(),
  allowed_filters: z.array(identifier).nullish(),
});
const update = { name, remove: z.literal(false).optional() };
const edit = z.union([
  z.strictObject({ section: z.enum(['datasets', 'relationships', 'metrics']), name, remove: z.literal(true) }),
  z.strictObject({ section: z.literal('datasets'), ...update, patch: datasetPatch }),
  z.strictObject({ section: z.literal('relationships'), ...update, patch: relationshipPatch }),
  z.strictObject({ section: z.literal('metrics'), ...update, patch: metricPatch }),
]);
const proposal = {
  ...target,
  ossie_yaml: z.string().min(1).optional().describe('Complete Ossie YAML in place of changes and decisions. Preview the entire replacement draft before confirming.'),
  changes: z.array(edit).max(200).default([]),
  decisions: z
    .array(
      z.strictObject({
        path: z.array(z.union([z.string(), z.array(z.string())])),
        decision: z.enum(['accepted', 'declined', 'pending']),
        options: z.strictObject({
          confirmed: z.boolean().optional(),
          name: name.optional(),
          description: z.string().max(2000).optional(),
          exclude: z.array(name).optional(),
          add_dimensions: z.array(name).optional(),
        }).optional(),
      }),
    )
    .max(200)
    .default([]),
  reviewed_catalog_ids: z.array(z.uuid()).optional(),
};
function spec<T extends z.ZodRawShape>(
  title: string,
  description: string,
  readOnly: boolean,
  shape: T,
  destructive = false,
) {
  return { title, description, readOnly, inputSchema: z.strictObject(shape), destructive };
}
const paged = {
  preview_cursor: z.string().max(80).optional().describe('Use the prior next_cursor with the identical preview. Omit when confirming.'),
};
const pages = ' For large previews read items (section, value) across all pages. Check counts, resolve field_set by index in field_sets across pages. Repeat with next_cursor as preview_cursor until null. Only the last page may include approval.';
const review =
  ' Preview first without confirm. Show the exact impact and ask separately. Repeat with confirm=true and the returned approval only after explicit user confirmation.';
export const modelTools = {
  models_list: spec(
    'List editable models',
    'Page editable summaries and versions. Set archived=true for archived models only.',
    true,
    {
      datasource: z.uuid().optional(),
      archived: z.boolean().optional(),
      page: z.int().positive().optional(),
    },
  ),
  models_get: spec(
    'Read a model',
    'Omit section for a summary with revision metadata and counts only. names requires a section. Use section="review" on the current head (omit revision_id). Only section="review" returns decisions. For structural changes compare datasets and relationships at editing_revision_id and generation_id. Generate missing proposals in Catalog. Review and metrics accept page (10 items per array). For metrics, names selects exact metric names before paging. For review, use exact dataset aliases or unique physical tables (source side for relationships). Unknown review names fail the request. Follow next_page until null with the same filters and revision. Review arrays, decisions and metric_offers page independently. Match by path and restart if generation_id or editing_revision_id changes. Report metric_limit (tables skipped for size). Historical review is null. Use section="ossie" for complete saved model YAML and its warning. Omit names and page. Defaults to the draft, then publication. Other sections are datasets and relationships. For new review.breakdowns keep the accepted path and send only options.add_dimensions. A subset or [] marks the entire offer reviewed. [] keeps current scope. To defer any sibling, omit the whole decision.',
    true,
    {
      ...target,
      revision_id: z.uuid().optional(),
      section: z.enum(['datasets', 'relationships', 'metrics', 'review', 'ossie']).optional(),
      names: z.array(name).optional(),
      page: z.int().positive().max(1000000).optional(),
    },
  ),
  models_prepare_draft: spec(
    'Preview draft changes',
    'Use ossie_yaml alone for a complete Ossie import. For same-path replacements, review each binding and submit reviewed_catalog_ids alone. Only curated columns are checked. Verify SQL dependencies and joins separately. Review warnings, affected metrics and removed fields. Otherwise supply changes with section, name and a patch of changed properties or remove=true. New datasets require source {datasource_id, catalog, schema, table} using the exact discovered identifiers and fields in exact discovered case. Warehouse fields require {name, canonical_type} from the catalog. Authored metrics require dataset and expression {sql}. Fields merge by name, including dimension properties. Remove one with {name, remove:true}. Other arrays replace in full. Null deletes a property. Use dataset_alias.field for allowed dimensions and filters. Filters must be a subset of dimensions. Never grant an extra breakdown to enable filtering. Omitted allowed_filters inherits approved breakdowns including future additions. An explicit list limits filters and [] disables them. Preview shows only changed entries and affected dependencies. Read {field_set: i} as field_sets[i] in this preview only. Review removed_paths and metric_scope_losses. Include accepted structural values. For generated metrics use exact metric_offers paths without SQL. Use alternative.path only for an approved all-row population. Set options.confirmed only after the reviewer resolves the questions, exclude for unwanted dimensions, name and description for reviewed wording. Omit unresolved decisions. Never writes.' + pages,
    true,
    { ...proposal, ...paged },
  ),
  models_save_draft: spec(
    'Save a reviewed draft',
    'For import, repeat the exact ossie_yaml. This saves a draft only. Repeat the prepared changes and approval with confirm=true after explicit user confirmation. A changed draft requires a new preview.',
    false,
    { ...proposal, confirm: z.literal(true), approval: z.string().length(64) },
    true,
  ),
  models_revert_draft: spec(
    'Undo or discard a draft',
    'Inspect decision_changes and definition loss. reopened_dimensions need a new review even if the definition is unchanged. proposal_changed means the decision applies to a different suggestion. Undo only your latest eligible decision batch. Discard removes the shared draft.' +
      pages + review,
    false,
    { ...target, action: z.enum(['undo', 'discard']), ...paged, ...confirm },
    true,
  ),
  models_archive: spec(
    'Archive a model',
    'A live publication stops serving queries.' + review,
    false,
    { ...target, ...confirm },
    true,
  ),
  models_restore: spec(
    'Restore a model',
    'A prior live publication will serve queries again. No draft is published.' + review,
    false,
    { ...target, ...confirm },
  ),
  models_validate: spec(
    'Validate a saved draft',
    'Preview checks and estimated billable jobs. sql_bytes measures SQL text length only, not data scanned or credits. Inspect ready, review_blocked and each check even when failures is empty. Large plans include status_counts and the first page of checks, failures first. Preview approval covers the whole plan from page one. Read more with next_cursor as preview_cursor in the same mode until null. After running, use mode=poll without confirmation. Large plans return private samples only when polling one job_id. Inspect every check sharing a job before cancellation. Confirm mode=missing to retry missing or failed checks, or all to recheck.' +
      review,
    false,
    { ...target, mode: z.enum(['missing', 'all', 'poll']).default('missing'), ...paged,
      job_id: z.uuid().optional().describe('Only with mode=poll. Return every check and private result sample for one of your jobs in the current draft plan. Omit preview_cursor.'),
      ...confirm },
  ),
  models_publish: spec(
    'Publish a checked draft in Supaflow',
    'Publish in Supaflow only. This never creates warehouse views. Review the exact diff, dependencies, warnings and check coverage. Show any sensitive breakdown and filter warnings to the owner before approval. Validation never authorizes publication.' +
      pages + review,
    false,
    { ...target, ...paged, ...confirm },
    true,
  ),
  models_publish_to_warehouse: spec(
    'Check, create or update warehouse views from a live Supaflow model',
    'Owner only. Review with datasource, model, schema and check_status=true. Show all statuses, new views with metrics and exact descriptions, changes to views behind Supaflow, skipped metrics and warnings. Only after explicit user confirmation from the owner for all listed create and update actions, repeat the target with confirm=true, job_id and approval from that review. Omit check_status. Poll with target and job_id only. A stale report is historical. Compare revision with current_publication_id. Matching definitions do not recheck lookup uniqueness or data. Only the check creator can approve. Report each result. Never resubmit automatically. Omitting check_status on the initial call requests a creation-only preview.',
    false,
    { ...target, schema: z.string().describe('Schema name only, such as SALES, without a database prefix.'), check_status: z.boolean().optional(), job_id: z.uuid().optional(), ...confirm },
    true,
  ),
};
export type ModelTool = keyof typeof modelTools;
export type ModelAccess = {
  editor: boolean;
  owner: boolean;
  validate: boolean;
  actor: string;
  destinations: string[];
};
type Item = Record<string, unknown> & { name: string };
type Metric = Item & Definition['metrics'][number];
type Document = Record<string, unknown> & {
  name: string;
  datasets: Item[];
  relationships?: Item[];
  metrics: Metric[];
};
type Decision = {
  path: (string | string[])[];
  decision: string;
  fingerprint?: string;
  generation_id?: string;
  name?: string;
  reviewed_dimensions?: string[];
  excluded?: string[];
};
type Offer = { path: Decision['path']; metric: Metric; alternative?: { path: Decision['path'] } };
type Version = {
  status: string;
  revision_id: string;
  version: number;
  is_current: boolean;
  definition: Document | null;
  provenance?: {
    baseline?: string;
    binding_issues?: Record<string, string>;
    current_review?: Record<string, unknown>;
    generation?: { metric_offers?: Offer[]; declarations?: { metric_limit?: string[] } };
    decisions?: Decision[];
    parent?: string;
    review_decision?: boolean;
  };
};
type Header = {
  model: string;
  display_name: string;
  state_version: number;
  publication: number | null;
  publication_id: string | null;
  draft_id: string | null;
  generation_id: string | null;
  is_default: boolean;
  can_undo: boolean;
  binding_issues?: Record<string, string>;
  catalog_ids?: Record<string, string>;
};
type Check = {
  id: string;
  kind: 'key' | 'join' | 'metric';
  dataset?: string;
  label: string;
  status: string;
  bytes: number;
  job_id: string | null;
  expires_at?: string | null;
  dependencies?: string[];
};
type Plan = {
  sample_exclusions?: string[];
  checks: Check[];
  approval: string;
  ready: boolean;
  review_blocked: boolean;
  revision_id: string;
};
export function canAuthor(tool: ModelTool, access?: Partial<ModelAccess>) {
  return (
    !!access?.editor &&
    (tool === 'models_validate'
      ? !!access.validate && !!access.owner
      : (tool !== 'models_publish' && tool !== 'models_publish_to_warehouse') || !!access.owner)
  );
}
// Only adapter-generated item paths may exceed the ordinary backend error limit.
class OssieItemError extends Error {
  constructor(paths: string[]) {
    super('INVALID_DEFINITION. Unsupported or ambiguous properties in ' +
      paths.map(path => JSON.stringify(path).slice(1, -1)).join(', '));
  }
}
class UnknownReviewTableError extends Error {
  constructor(names: string[]) {
    super('UNKNOWN_REVIEW_TABLE. No match for ' + JSON.stringify(names) +
      '. Use exact dataset aliases or unique physical table names. Names are case-sensitive.');
  }
}
export function modelError(error: unknown) {
  if (error instanceof UnknownReviewTableError || error instanceof OssieItemError) return error.message;
  const message = error instanceof Error ? error.message : '';
  if (Object.hasOwn(warehouseErrors, message)) return warehouseErrors[message as keyof typeof warehouseErrors];
  if (message === 'PREVIEW_TOO_LARGE') return 'The preview summary is too large. Review it in Catalog. No approval was issued.';
  if (message === 'INVALID_BINDING') return 'INVALID_BINDING. Check exact source names and warehouse canonical_type. Review changed bindings in Catalog.';
  if (message.startsWith('INVALID_DEFINITION. Check allowed dimensions and filters on '))
    return message.slice(0, 300) + ' Use dataset_alias.field. Filters must be a subset of allowed dimensions. Never widen permissions automatically.';
  if (message.startsWith('INVALID_DEFINITION. ')) return message.slice(0, 400);
  if (message === 'OSSIE_SAVE_FAILED')
    return 'Ossie draft save failed. Check the current draft, then preview and try again.';
  if (message === 'OSSIE_PREVIEW_FAILED')
    return 'Ossie import preview failed. Try again.';
  if (message === 'MODEL_NAME_IN_USE')
    return 'MODEL_NAME_IN_USE. This model name is already in use. Choose a different name.';
  if (message === 'MODEL_ARCHIVED')
    return 'MODEL_ARCHIVED. Restore this model from the archived list in Catalog or choose a different name.';
  if (message === 'ARCHIVE_REQUIRED')
    return 'ARCHIVE_REQUIRED. Use models_archive for an unpublished named model.';
  if (message === 'REVIEW_CHANGED')
    return 'REVIEW_CHANGED. Read the current model and preview the changes again.';
  if (message === 'AMBIGUOUS_REVIEW_TABLE')
    return 'AMBIGUOUS_REVIEW_TABLE. That table occurs in multiple schemas. Specify its exact dataset alias in names.';
  if (
    /^(METRIC_CONFIRMATION_REQUIRED|METRIC_NAME_IN_USE|METRIC_EDIT_CONFLICT|INVALID_METRIC_SCOPE|AMBIGUOUS_METRIC_SCOPE|ACCESS_DENIED|INVALID_(REQUEST|KEY|RELATIONSHIP|FIELD|METRIC|BINDING|UNDO|REVIEW_DECISION)|MODEL_(CHANGED|ARCHIVED|OWNER_REQUIRED|REQUIRED)|DEFAULT_MODEL_REQUIRED|STALE_BINDING|VALIDATION_CHANGED|CHECKS_REQUIRED|CHECK_RUNNING|REVIEW_REQUIRED|REVISION_CONFLICT|DEPENDENCIES_REQUIRED|NO_QUERY_PROJECT|INSUFFICIENT_CREDITS|INVALID_DEFINITION|INVALID_BASELINE|DUPLICATE_RELATIONSHIP|RESERVED_MODEL_NAME|MODEL_NAME_IN_USE|DRAFT_REQUIRED)$/.test(
      message,
    )
  )
    return message;
  return 'Model operation unavailable. Check access and read the current state before trying again.';
}
async function rpc<T>(
  client: DynamicSupabaseClient,
  method: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { data, error } = await client.rpc(method, args);
  if (error || data?.error) throw new Error(error?.message || data.error);
  return data as T;
}
export async function modelAccess(
  client: DynamicSupabaseClient,
  workspace?: string,
  datasource?: string,
) {
  return rpc<ModelAccess>(client, 'model_authoring_access', {
    p_workspace_id: workspace ?? null,
    p_datasource_id: datasource ?? null,
  });
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
function patchDocument(before: Document, changes: z.infer<typeof edit>[]) {
  const next = structuredClone(before);
  const removed_paths: string[][] = [];
  function merge(entry: Record<string, unknown>, patch: Record<string, unknown>, path: string[]) {
    for (const [key, value] of Object.entries(patch)) {
      if (['__proto__', 'constructor', 'prototype', 'name'].includes(key))
        throw new Error('INVALID_REQUEST');
      const prior = entry[key];
      if (key === 'fields' && path.length === 2 && path[0] === 'datasets') {
        if (!Array.isArray(value)) throw new Error('INVALID_REQUEST');
        const fields = (entry.fields ??= []) as Item[];
        const seen = new Set<string>();
        for (const field of value) {
          if (!field || typeof field.name !== 'string' || seen.has(field.name))
            throw new Error('INVALID_REQUEST');
          const { name, remove, ...properties } = field;
          seen.add(name);
          apply(fields, name, remove, properties, [...path, key, name]);
        }
      } else if (
        key === 'dimension' &&
        path[2] === 'fields' &&
        path.length === 4 &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        const dimension = (entry[key] ??= {}) as Record<string, unknown>;
        merge(dimension, value as Record<string, unknown>, [...path, key]);
      } else if (value === null) {
        if (Object.hasOwn(entry, key) && !isMetricScope(path, key)) removed_paths.push([...path, key]);
        delete entry[key];
      } else {
        if (
          !isMetricScope(path, key) && Array.isArray(prior) &&
          prior.some(
            (v) => !Array.isArray(value) || !value.some((w) => canonical(v) === canonical(w)),
          )
        )
          removed_paths.push([...path, key]);
        entry[key] = value;
      }
    }
  }
  function apply(
    entries: Item[],
    name: string,
    remove: boolean | undefined,
    patch: Record<string, unknown>,
    path: string[],
  ) {
    const index = entries.findIndex((e) => e.name === name);
    if (remove !== undefined && typeof remove !== 'boolean') throw new Error('INVALID_REQUEST');
    if (remove) {
      if (index < 0 || Object.keys(patch).length) throw new Error('INVALID_REQUEST');
      entries.splice(index, 1);
      removed_paths.push(path);
      return;
    }
    const item = entries[index] ?? { name };
    merge(item, patch, path);
    if (index < 0) entries.push(item);
  }
  const seen = new Set<string>();
  for (const change of changes) {
    const { section, name, remove } = change;
    const key = section + ':' + name;
    if (seen.has(key)) throw new Error('INVALID_REQUEST');
    seen.add(key);
    apply((next[section] ??= []), name, remove, change.remove ? {} : change.patch, [section, name]);
  }
  return { after: next, removed_paths };
}

const permissions = ['allowed_joins', 'allowed_dimensions', 'allowed_filters'] as const;
function isMetricScope(path: string[], key: string) {
  return path[0] === 'metrics' && permissions.some(field => field === key);
}

function difference(before: string[] = [], after: string[] = []) {
  const kept = new Set(after);
  return before.filter(value => !kept.has(value));
}

// Match the adoption in resolve_metric_reviews before comparing permissions.
// A key change can retire the old offer even when the calculation is unchanged.
function resolvedMetricsByPriorName(
  proposed: Document,
  prior: Decision[],
  choices: Decision[],
  resolved: { definition: Document; decisions: Decision[] } | undefined,
  offers: Offer[] = [],
): Map<string, Metric | undefined> {
  const draft = new Map(proposed.metrics.map(m => [m.name, m]));
  if (!resolved) return draft;
  const next = new Map(resolved.definition.metrics.map(m => [m.name, m]));
  // Explicit deletions are already reported, even if a new metric takes the name.
  const matches = new Map(proposed.metrics.map(m => [m.name, next.get(m.name)]));
  const decisions = new Map(resolved.decisions.map(d => [canonical(d.path), d]));
  const active = new Map<string, string>();
  for (const offer of offers) {
    const key = canonical(offer.path);
    active.set(key, key);
    if (offer.alternative) active.set(canonical(offer.alternative.path), key);
  }
  const byPath = new Map<string, Decision>();
  const retired = new Map<string, string | null>();
  const calculation = (path: Decision['path'], m: Metric) =>
    canonical([path[1], path[2], m.dataset, m.expression]);
  for (const d of prior) {
    if (d.path?.[0] !== 'metric' || d.path.length !== 4) continue;
    const path = canonical(d.path);
    byPath.set(active.get(path) ?? path, d);
    if (active.has(path) || decisions.has(path) || d.decision !== 'accepted' || !d.name) continue;
    const metric = draft.get(d.name);
    if (!metric) continue;
    const key = calculation(d.path, metric);
    retired.set(key, retired.has(key) ? null : d.name);
  }

  // SQL processes choices in request order, then sorts the returned decisions.
  // A retired adoption can be used only once, even for identical calculations.
  for (const choice of choices) {
    if (choice.path[0] !== 'metric' || choice.path.length !== 4 || choice.decision !== 'accepted')
      continue;
    const path = canonical(choice.path);
    const decision = decisions.get(path);
    if (decision?.decision !== 'accepted' || !decision.name) continue;
    const metric = next.get(decision.name);
    if (!metric) continue;
    const previous = byPath.get(active.get(path) ?? path);
    const key = calculation(choice.path, metric);
    if (previous && previous.decision !== 'accepted') continue;
    const name = previous ? previous.name : retired.get(key);
    if (name === null) throw new Error('METRIC_EDIT_CONFLICT');
    if (!previous) retired.delete(key);
    if (!name || name === decision.name) continue;
    // A different population or an authored expression can keep the old
    // metric and add a second one. That is not a rename.
    const saved = draft.get(name);
    if (saved && calculation(choice.path, saved) === key) matches.set(name, metric);
  }
  return matches;
}

// Resolution can narrow permissions even when the patch only removed a link.
function metricScopeLosses(
  before: Document,
  resolvedMetrics: Map<string, Metric | undefined>,
  removedPaths: string[][],
) {
  return before.metrics.flatMap(previous => {
    const current = resolvedMetrics.get(previous.name);
    if (!current) return [];
    if (current.name !== previous.name) removedPaths.push(['metrics', previous.name]);
    const [joins, dimensions, filters] = permissions.map(field => {
      // An omitted filter list inherits dimensions. An empty one grants none.
      const scope = (m: Metric) => m[field] ?? (field === 'allowed_filters' ? m.allowed_dimensions : []);
      const lost = difference(scope(previous), scope(current));
      if (lost.length || (field in previous && !(field in current))) {
        removedPaths.push(['metrics', previous.name, field]);
      }
      return lost;
    });
    return joins.length || dimensions.length || filters.length
      ? [{ metric: current.name, joins, dimensions, filters, requires_revalidation: true }]
      : [];
  });
}

function decisionChanges(before: Decision[], after: Decision[], restored: Document | null, offers: Offer[] = []) {
  const index = (list: Decision[]) => new Map(list.map((d) => [canonical(d.path), d]));
  const previous = index(before),
    next = index(after);
  const offered = new Map<string, string[]>();
  for (const offer of offers) {
    const dimensions = offer.metric.allowed_dimensions ?? [];
    offered.set(canonical(offer.path), dimensions);
    if (offer.alternative) offered.set(canonical(offer.alternative.path), dimensions);
  }
  const granted = new Map(restored?.metrics.map(m => [m.name, m.allowed_dimensions]));
  return Array.from(new Set(Array.from(previous.keys()).concat(Array.from(next.keys())))).flatMap(
    (key) => {
      const a = previous.get(key),
        b = next.get(key);
      const proposalChanged =
        !!a?.fingerprint && !!b?.fingerprint && a.fingerprint !== b.fingerprint;
      const prior = a?.reviewed_dimensions ?? a?.excluded;
      const current = b?.reviewed_dimensions ?? b?.excluded;
      const removed = difference(prior, current);
      const added = difference(current, prior);
      const scopeChanged = removed.length || added.length;
      if (a?.decision === b?.decision && !proposalChanged && !scopeChanged) return [];
      return [
        {
          path: (a ?? b)!.path,
          before: a?.decision ?? 'pending',
          after: b?.decision ?? 'pending',
          ...(proposalChanged && { proposal_changed: true }),
          ...(scopeChanged && {
            reviewed_dimensions_removed: removed,
            reviewed_dimensions_added: added,
            reopened_dimensions: b?.decision === 'accepted' && b.name && granted.has(b.name)
              ? difference(removed, granted.get(b.name)).filter(d => offered.get(key)?.includes(d))
              : [],
          }),
        },
      ];
    },
  );
}

const active = (c: Check) => ['queued', 'running', 'picked'].includes(c.status);
const passed = (c: Check) => ['pass', 'partial', 'empty'].includes(c.status);
function batches(plan: Plan, all: boolean) {
  const tasks: string[][] = [];
  let scans = 0,
    bytes = 0;
  let previousBase: string | undefined;
  for (const c of plan.checks) {
    if ((!all && passed(c)) || active(c)) continue;
    const cost = c.kind === 'join' ? 2 : 1;
    if (c.kind === 'metric') {
      const retry = ['failed', 'timed_out', 'cancelled'].includes(c.status);
      if (!retry && c.dataset && previousBase === c.dataset && tasks[tasks.length - 1].length < 16)
        tasks[tasks.length - 1].push(c.id);
      else tasks.push([c.id]);
      previousBase = retry ? undefined : c.dataset;
      scans = 0;
      continue;
    }
    previousBase = undefined;
    if (!scans || scans + cost > 3 || bytes + c.bytes + 100 > 65536) {
      tasks.push([]);
      scans = 0;
      bytes = 0;
    }
    tasks[tasks.length - 1].push(c.id);
    scans += cost;
    bytes += c.bytes + 100;
  }
  return tasks;
}
// Paths identify physical tables, even when the displayed dataset has an
// alias. Like Catalog, group relationships by the referencing table.
function reviewTableFilter(names: string[], version: Version, generation?: Version) {
  const sources = [generation?.definition, version.definition].flatMap(doc => doc?.datasets ?? []);
  const aliases = new Map(sources.map(dataset =>
    [dataset.name, dataset.source as Definition['datasets'][number]['source']]));
  const physical = (schema: string, table: string) => JSON.stringify([schema, table]);
  // Prefer exact aliases. A removed table may survive only in review paths.
  const selected = new Set<string>();
  const bare = new Set(names.filter(name => !aliases.has(name)));
  const schemas = new Map<string, string>();
  function match(schema: string, table: string) {
    if (!bare.has(table)) return selected.has(physical(schema, table));
    if (schemas.has(table) && schemas.get(table) !== schema) throw new Error('AMBIGUOUS_REVIEW_TABLE');
    schemas.set(table, schema);
    return true;
  }
  aliases.forEach((source, alias) => {
    const schema = reviewSchema(source);
    if (names.includes(alias)) selected.add(physical(schema, source.table));
    if (bare.has(source.table)) match(schema, source.table);
  });
  function matches(item: Pick<Decision, 'path'> | Decision['path']) {
    const path = Array.isArray(item) ? item : item.path;
    const property = (path[0] === 'metric' && path.length === 4) ||
      (path.length > 2 && ['primary_key', 'description', 'relationship'].includes(String(path[0])));
    const schema = path[property ? 1 : 0], table = path[property ? 2 : 1];
    return typeof table === 'string' && typeof schema === 'string' && match(schema, table);
  }
  function assertKnown() {
    // Check after reading all paths, including decisions outside this page.
    const skipped = generation?.provenance?.generation?.declarations?.metric_limit;
    const unknown = Array.from(bare).filter(name => !schemas.has(name) && !skipped?.includes(name));
    if (unknown.length) throw new UnknownReviewTableError(unknown);
  }
  return { matches, assertKnown };
}

function modelPage(page: number) {
  const size = 10;
  const end = page * size;
  let more = false;
  return {
    slice<T>(items: T[]) {
      if (items.length > end) more = true;
      return items.slice(end - size, end);
    },
    info: () => ({ page, next_page: more ? page + 1 : null }),
  };
}

function reviewPage(
  review: Record<string, unknown> | null, generation: Version | undefined,
  version: Version, page: number, names?: string[],
) {
  const evidence = review ? generation?.provenance?.generation : undefined;
  const skipped = evidence?.declarations?.metric_limit;
  const filter = names && reviewTableFilter(names, version, review ? generation : undefined);
  const matches = filter?.matches;
  const { slice, info } = modelPage(page);
  const entries = Object.entries(review ?? {}).map(([key, value]) => [
    key, Array.isArray(value) ? slice(matches ? value.filter(matches) : value) : value,
  ]);
  const offers = matches ? evidence?.metric_offers?.filter(matches) : evidence?.metric_offers;
  const saved = version.provenance?.decisions ?? [];
  const decisions = matches ? saved.filter(matches) : saved;
  filter?.assertKnown();
  return {
    review: review ? Object.fromEntries(entries) : null,
    decisions: slice(decisions),
    decisions_total: decisions.length,
    ...(skipped?.length && { metric_limit: skipped }),
    ...(offers && { metric_offers: slice(offers), metric_offers_total: offers.length }),
    ...info(),
  };
}

// Compare the fully resolved result, including indirect permission changes.
// The compact projection is for display only. Never use it as the save payload.
function changedEntries<T>(before: T[], after: T[], key: (row: T) => string) {
  const previous = new Map(before.map(row => [key(row), row]));
  const unchanged = new Set<string>();
  const changed = after.filter(row => {
    const id = key(row);
    const old = previous.get(id);
    if (old !== row && canonical(old) !== canonical(row)) return true;
    unchanged.add(id);
    return false;
  });
  return { before: before.filter(row => !unchanged.has(key(row))), after: changed };
}

function displayChecks(plan: Plan) {
  return plan.checks.map(({ bytes, ...check }) => ({ ...check, sql_bytes: bytes }));
}

function validationPriority(check: Check) {
  if (check.status === 'blocked') return 1;
  if (active(check)) return 2;
  if (check.status === 'missing') return 3;
  if (passed(check)) return 4;
  return 0; // Includes failed, cancelled, skipped, timed out, expired and stale.
}

const pageBudget = 64 * 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Bind the offset to the entire ordered result, including rows outside this page.
// Reserve room for the cursor and any approval. A single indivisible item
// can exceed the target, but must be the only item on that page.
function pageRows<T>(rows: T[], cursor: string | undefined, identity: unknown, envelope: object) {
  const fingerprint = createHash('sha256').update(JSON.stringify([identity, rows])).digest('hex');
  const token = (offset: number) => offset + '.' + createHash('sha256').update(fingerprint + ':' + offset).digest('hex');
  const start = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
  if (cursor !== undefined && (!Number.isSafeInteger(start) || start < 1 || start >= rows.length || cursor !== token(start)))
    throw new Error('REVIEW_CHANGED');
  const capacity = pageBudget - jsonBytes({ ...envelope, next_cursor: token(rows.length) });
  if (capacity < 0) throw new Error('PREVIEW_TOO_LARGE');
  let bytes = 0;
  let end = start;
  while (end < rows.length) {
    bytes += jsonBytes(rows[end]) + Number(end !== start);
    if (bytes > capacity && end > start) break;
    end++;
  }
  return { values: rows.slice(start, end), next_cursor: end < rows.length ? token(end) : null };
}

function validationPage(
  plan: Plan, cursor: string | undefined, identity: unknown, summary: Record<string, unknown>,
) {
  const status_counts: Record<string, number> = {};
  let expires_at: string | null = null;
  for (const check of plan.checks) {
    status_counts[check.status] = (status_counts[check.status] ?? 0) + 1;
    if (check.expires_at && (!expires_at || Date.parse(check.expires_at) < Date.parse(expires_at)))
      expires_at = check.expires_at;
  }
  // Never reorder the execution plan. Dependency checks and job grouping use
  // the original order, including the index of each check in a shared job.
  const ordered = displayChecks({ ...plan, checks: [...plan.checks].sort((a, b) =>
    validationPriority(a) - validationPriority(b)) });
  const header = { ...summary, status_counts, expires_at, previews: [], failures: [] };
  const { values, next_cursor } = pageRows(ordered, cursor, [identity, plan.approval], { ...header, checks: [] });
  return { ...header, checks: values, next_cursor };
}

// Publication and undo start from whole definitions. A draft preview already
// has the authoritative diff, including renames and inherited permission loss.
function reviewPreview(
  full: Record<string, unknown>, cursor: string | undefined, approval: string | undefined,
  before: Document | null, after: Document | null, prior: Decision[], resolved: Decision[],
) {
  const preview = approval ? { ...full, approval } : full;
  if (jsonBytes(preview) <= pageBudget) {
    if (cursor !== undefined) throw new Error('REVIEW_CHANGED');
    return preview;
  }
  const empty = { name: '', datasets: [], metrics: [] };
  const removed: string[][] = [];
  const losses = metricScopeLosses(before ?? empty, new Map(after?.metrics.map(m => [m.name, m])), removed);
  const diff = draftChanges(before ?? empty, after ?? empty, prior, resolved, losses,
    full.decision_changes as object[] | undefined);
  return pageDiff(full, cursor, approval, before, after, diff, removed);
}

function draftPreview(
  full: ReturnType<typeof draftChanges> & { approval: string; removed_paths: string[][]; [key: string]: unknown },
  cursor?: string,
) {
  if (jsonBytes(full) <= pageBudget) {
    if (cursor !== undefined) throw new Error('REVIEW_CHANGED');
    return full;
  }
  return pageDiff(full, cursor, full.approval, full.before, full.after, full, full.removed_paths);
}

function pageDiff(
  full: Record<string, unknown>, cursor: string | undefined, approval: string | undefined,
  before: object | null, after: object | null, diff: ReturnType<typeof draftChanges>, removed: string[][],
) {
  const summary: Record<string, unknown> = {};
  const counts: Record<string, number> = {};
  const rows: { section: string; value: unknown }[] = [];
  function add(section: string, values: unknown[]) {
    counts[section] = values.length;
    for (const value of values) rows.push({ section, value });
  }
  add('field_sets', diff.field_sets ?? []);
  for (const [section, value] of Object.entries(full)) {
    if (['approval', 'shared_draft', 'decisions', 'removed_paths', 'before', 'after', 'field_sets',
      'decisions_before', 'decisions_after', 'decision_changes', 'dependencies', 'metric_scope_losses'].includes(section)) continue;
    if (Array.isArray(value)) add(section, value);
    else if ((section === 'catalog_ids' || section === 'binding_issues') && value) {
      add(section, Object.entries(value).map(([dataset, detail]) => ({ dataset, detail })));
    } else if (section === 'review') {
      for (const [key, entries] of Object.entries(value as object))
        add(section + '.' + key, Array.isArray(entries) ? entries : [entries]);
    } else summary[section] = value;
  }
  for (const side of ['before', 'after'] as const) {
    const doc = side === 'before' ? before : after;
    const collections = ['datasets', 'relationships', 'metrics'] as const;
    add(side, doc ? [Object.fromEntries(Object.entries(doc).filter(([k]) =>
      !collections.some(c => c === k)))] : []);
    for (const key of collections) add(side + '.' + key, diff[side][key]);
  }
  add('decisions_before', diff.decisions_before);
  add('decisions_after', diff.decisions_after);
  if (diff.decision_changes) add('decision_changes', diff.decision_changes);
  add('dependencies', diff.dependencies);
  add('metric_scope_losses', diff.metric_scope_losses);
  add('removed_paths', removed);

  const header = { ...summary, counts };
  const { values, next_cursor } = pageRows(rows, cursor, [approval, header], { ...header, items: [], approval });
  return { ...header, items: values, next_cursor, ...(next_cursor === null && approval && { approval }) };
}

function draftChanges(
  before: Document, after: Document, prior: Decision[], resolved: Decision[],
  losses: ReturnType<typeof metricScopeLosses>, changes?: object[],
) {
  const byName = (item: Item) => item.name;
  const datasets = changedEntries(before.datasets, after.datasets, byName);
  const links = changedEntries(before.relationships ?? [], after.relationships ?? [], byName);
  const metrics = changedEntries(before.metrics, after.metrics, byName);
  const decisions = changedEntries(prior, resolved, d => canonical(d.path));
  const changedTables = new Set([...datasets.before, ...datasets.after].map(byName));
  const changedLinks = new Set([...links.before, ...links.after].map(byName));
  for (const link of after.relationships ?? []) {
    if (typeof link.to === 'string' && changedTables.has(link.to)) changedLinks.add(link.name);
  }
  const changedMetrics = new Set(metrics.after.map(byName));
  const dependencies = after.metrics
    .filter(m => changedMetrics.has(m.name) || (m.dataset && changedTables.has(m.dataset)) ||
      m.allowed_joins?.some(join => changedLinks.has(join)))
    .map(m => ({ metric: m.name, dataset: m.dataset, joins: m.allowed_joins ?? [] }));

  // A batch can repeat the same hundred columns on every metric and decision.
  // Intern wide lists in this response only. Preserve ordering, missing keys
  // and explicit empty filters. The resolved objects also feed approval.
  const fieldSets: string[][] = [];
  const indices = new Map<string, number>();
  function compact(row: object) {
    const result: Record<string, unknown> = { ...row };
    for (const key of [...permissions, 'reviewed_dimensions', 'excluded', 'joins', 'dimensions', 'filters',
      'reviewed_dimensions_removed', 'reviewed_dimensions_added', 'reopened_dimensions']) {
      const fields = result[key];
      if (!Array.isArray(fields) || fields.length <= 10) continue;
      const signature = JSON.stringify(fields);
      if (!indices.has(signature)) indices.set(signature, fieldSets.push(fields) - 1);
      result[key] = { field_set: indices.get(signature) };
    }
    return result;
  }
  return {
    before: { name: before.name, datasets: datasets.before, relationships: links.before, metrics: metrics.before.map(compact) },
    after: { name: after.name, datasets: datasets.after, relationships: links.after, metrics: metrics.after.map(compact) },
    decisions_before: decisions.before.map(compact),
    decisions_after: decisions.after.map(compact),
    metric_scope_losses: losses.map(compact),
    dependencies: dependencies.map(compact),
    ...(changes && { decision_changes: changes.map(compact) }),
    ...(fieldSets.length && { field_sets: fieldSets }),
  };
}

// editable_models checks workspace and datasource editor access, including for
// published models that a viewer can otherwise read. Never export a client document.
export async function exportModel(
  client: DynamicSupabaseClient, workspace: string,
  input: { datasource: string; model: string; revision_id?: string },
) {
  const address = { p_workspace_id: workspace, p_datasource_id: input.datasource, p_model: input.model };
  const { models } = await rpc<{ models: Header[] }>(client, 'editable_models', address);
  const [header] = models;
  if (!header || header.model !== input.model) throw new Error('MODEL_REQUIRED');
  const revision = input.revision_id ?? header.draft_id ?? header.publication_id;
  if (!revision) throw new Error('DRAFT_REQUIRED');
  const [row] = await rpc<Version[]>(client, 'get_semantic_model_revisions', {
    ...address, p_revision_id: revision,
  });
  if (row?.revision_id !== revision || !row.definition || row.definition.name !== input.model ||
      (row.status !== 'draft' && row.status !== 'published')) throw new Error('REVISION_CONFLICT');
  const { exportOssie } = await import('../ossie/interchange.js');
  try {
    return {
      model: input.model, revision_id: revision, status: row.status,
      ...exportOssie(row.definition as unknown as Definition, input.datasource),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('Unsupported or ambiguous properties in ') || message === 'Ossie export exceeds 8 MiB.')
      throw new Error('INVALID_DEFINITION. ' + message);
    throw new Error('INVALID_DEFINITION. Cannot export this revision as Ossie. Check the model and field bindings.');
  }
}

// Catalog supplies its authenticated actor. Programmatic clients also pass
// the model-authoring gate in runModelTool before entering this path.
export async function importModel(
  client: DynamicSupabaseClient, workspace: string, actor: string,
  input: { datasource: string; model?: string; ossie_yaml: string; confirm?: boolean; approval?: string },
) {
  const { reviewOssieDraft, UnsupportedOssieItems } = await import('../ossie/draft.js');
  const { datasource, ossie_yaml, confirm, approval } = input;
  if ((confirm !== undefined || approval !== undefined) && (confirm !== true || !approval || !input.model))
    throw new Error('INVALID_REQUEST');
  try {
    const result = await reviewOssieDraft(client, { workspace, datasource, model: input.model }, ossie_yaml, actor,
      confirm && approval ? { confirm, approval } : undefined);
    const model = 'draft' in result ? result.draft.name : input.model!;
    const link = '/catalog?tab=models&datasource=' + datasource + '&model=' + encodeURIComponent(model);
    if ('revision_id' in result) return { model, link, revision_id: result.revision_id };
    const before = (result.before ?? { name: model, datasets: [], metrics: [] }) as Document;
    const after = result.draft as Document;
    const removed_paths: string[][] = [];
    for (const key of ['datasets', 'relationships', 'metrics'] as const) {
      const names = new Set(after[key]?.map(item => item.name));
      for (const row of before[key] ?? []) if (!names.has(row.name)) removed_paths.push([key, row.name]);
    }
    const retained = new Map(result.draft.datasets.map(dataset => [dataset.name, dataset]));
    for (const dataset of result.before?.datasets ?? []) {
      const next = retained.get(dataset.name);
      if (!next) continue; // The whole dataset was already listed.
      const fields = new Set(next.fields.map(field => field.name));
      for (const field of dataset.fields) {
        if (!fields.has(field.name)) removed_paths.push(['datasets', dataset.name, 'fields', field.name]);
      }
    }
    const losses = metricScopeLosses(before, new Map(after.metrics.map(m => [m.name, m])), removed_paths);
    return {
      model, link, existing: !!result.before, approval: result.approval,
      warnings: result.warnings, proposed: result.proposed, removed_paths,
      description_before: result.before?.description ?? null, description_after: result.draft.description ?? null,
      ...draftChanges(before, after, [], [], losses),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (error instanceof UnsupportedOssieItems) throw new OssieItemError(error.paths);
    if (message === 'MODEL_NAME_WHITESPACE') throw new Error('INVALID_DEFINITION. Remove leading and trailing whitespace from the YAML model name.');
    if (message === 'MODEL_NAME_MISMATCH') throw new Error('INVALID_DEFINITION. The YAML model name must match the target.');
    if (/^(Unknown or unavailable table |Ambiguous table )/.test(message))
      throw new Error('INVALID_DEFINITION. ' + message);
    if (modelError(error).startsWith('Model operation unavailable'))
      throw new Error(confirm ? 'OSSIE_SAVE_FAILED' : 'OSSIE_PREVIEW_FAILED');
    throw error;
  }
}

const warehouseErrors = {
  PUBLICATION_REQUIRED: "This model can't check, create or update warehouse views. Use a live Snowflake or Databricks model. If its source tables were recreated, refresh the Catalog and publish the model again.",
  INVALID_WAREHOUSE_SCHEMA: 'Enter only the schema name, such as SALES, without the database.',
  STATUS_WITH_APPROVAL: "check_status can't be combined with confirm or approval.",
  PREVIEW_REQUIRED: 'Confirm with the completed review job_id and approval for this target.',
  WAREHOUSE_JOB_UNKNOWN: 'Submission could not be verified. Check the job history before taking further action. Do not resubmit.',
  WAREHOUSE_JOB_UNAVAILABLE: 'Check the workspace, destination, model, schema and job_id. Do not submit a new job to check progress.',
  WAREHOUSE_JOB_LIMIT: 'No job was submitted. Check the workspace job allowance.',
};

type WarehouseRequest = z.infer<typeof modelTools.models_publish_to_warehouse.inputSchema>;
type WarehouseJob = {
  created_by: string;
  job_command: 'preview_native_views' | 'publish_native_views' | 'check_native_views' | 'update_native_views';
  job_status: string;
  status_message: string | null;
  job_parameters: { model: string; schema: string; revision: string };
  job_response: {
    digest?: string; publish_digest?: string; revision?: string; schema?: string;
    skipped?: Record<string, string>;
    views?: Array<{ name: string; action?: string; metrics?: string[]; descriptions?: Record<string, string>; change?: string; changes?: string[]; warning?: string; status?: string; reason?: string }>;
  } | null;
};

// Polling only reads the submitted job, including partial results after a failure.
// A draft may coexist with the publication and is never part of this approval.
export async function warehousePublication(
  client: DynamicSupabaseClient, workspace: string, actor: string,
  input: WarehouseRequest, currentPublication: () => Promise<string | null>, waitForJob = true,
): Promise<Record<string, unknown>> {
  const { datasource, model, schema, job_id, confirm, approval, check_status } = input;
  let publication = await currentPublication();
  if (check_status && (confirm || approval)) throw new Error('STATUS_WITH_APPROVAL');
  // Validate here so both MCP transports and the CLI return the same actionable error.
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(schema)) throw new Error('INVALID_WAREHOUSE_SCHEMA');
  if (confirm ? !job_id || !approval : approval !== undefined) throw new Error('PREVIEW_REQUIRED');
  const target = { datasource, model, schema };
  const load = async (id: string) => {
    const { data, error } = await client.from('jobs')
      .select('created_by,job_command,job_status,status_message,job_parameters,job_response')
      .eq('workspace_id', workspace).eq('reference_id', datasource).eq('id', id)
      .eq('job_type', 'datasource_maintenance').in('job_command', ['preview_native_views', 'publish_native_views', 'check_native_views', 'update_native_views'])
      .maybeSingle<WarehouseJob>();
    if (error) throw new Error('WAREHOUSE_JOB_UNAVAILABLE');
    if (!data || (check_status && data.job_command !== 'check_native_views') || data.job_parameters.model !== model || data.job_parameters.schema !== schema)
      throw new Error('WAREHOUSE_JOB_UNAVAILABLE');
    return data;
  };
  // model_authoring_access returns model_digest(to_jsonb(requesting_user_id())).
  // Match the database's creator-only rule without exposing a user ID.
  const ownJob = (job: WarehouseJob) => !!job.created_by &&
    createHash('sha256').update(JSON.stringify(job.created_by)).digest('hex') === actor;
  const code = (id: string, job: WarehouseJob) => {
    if (!ownJob(job)) return;
    const report = job.job_response;
    const checking = job.job_command === 'check_native_views';
    const digest = checking ? report?.publish_digest : report?.digest;
    if (job.job_status !== 'completed' || !digest || !report?.views?.length || !publication ||
        report.revision !== publication || job.job_parameters.revision !== publication) return;
    if (checking) {
      const actions = report.views.filter(v => v.action);
      if (!actions.length || !actions.every(v => v.action === 'create'
        ? v.change === 'would add' && (v.status === 'missing' || v.status === 'not found or no access') && v.metrics?.length
        : v.action === 'update' && v.status === 'behind Supaflow' && v.changes?.length)) return;
    } else if (job.job_command !== 'preview_native_views') return;
    const binding = [actor, workspace, target, id, publication, digest];
    if (checking) binding.push('publish');
    return createHash('sha256').update(canonical(binding)).digest('hex');
  };
  async function submit() {
    if (!publication) throw new Error('PUBLICATION_REQUIRED');
    let digest: string | undefined;
    let reviewed = false;
    if (confirm && job_id) {
      const preview = await load(job_id);
      if (code(job_id, preview) !== approval) throw new Error('REVIEW_CHANGED');
      reviewed = preview.job_command === 'check_native_views';
      digest = reviewed ? preview.job_response?.publish_digest : preview.job_response?.digest;
    }
    try {
      const id = confirm
        ? await rpc<string>(client, reviewed ? 'request_native_update' : 'request_native_publication', { p_preview_job_id: job_id, p_digest: digest })
        : await rpc<string>(client, check_status ? 'check_native_views' : 'native_publication_preview', {
            p_workspace_id: workspace, p_datasource_id: datasource, p_model: model, p_schema: schema,
          });
      if (!id) throw new Error('WAREHOUSE_JOB_LIMIT');
      return id;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!confirm && message === 'Publication changed. Preview again.') throw new Error('PUBLICATION_REQUIRED');
      if (/^(Publication changed|Preview unavailable or changed)\. Preview again\.$/.test(message))
        throw new Error('REVIEW_CHANGED');
      if (['ACCESS_DENIED', 'WAREHOUSE_JOB_LIMIT', 'INVALID_REQUEST'].includes(message)) throw error;
      throw new Error('WAREHOUSE_JOB_UNKNOWN');
    }
  }
  const id = job_id && !confirm ? job_id : await submit();
  const context = { ...target, job_id: id };
  const until = Date.now() + 15000;
  let waited = false;
  for (;;) {
    let job: WarehouseJob;
    try {
      job = await load(id);
    } catch (error) {
      if (job_id && !confirm) throw error;
      return { ...context, status: 'unknown', next: 'Poll this job_id without confirm or approval. Do not resubmit.' };
    }
    const { job_status: status, job_response: report } = job;
    const preview = job.job_command === 'preview_native_views';
    const active = ['queued', 'picked', 'running'].includes(status);
    if (active && waitForJob && Date.now() < until) {
      waited = true;
      await new Promise(resolve => setTimeout(resolve, 1500));
      continue;
    }
    const checking = job.job_command === 'check_native_views';
    const result = { ...context, status, operation: checking ? 'status' : preview ? 'preview' : job.job_command === 'update_native_views' ? 'publish' : 'create',
      ...(checking && { target_schema: report?.schema }),
      revision: job.job_parameters.revision, views: report?.views ?? [], skipped: report?.skipped ?? {} };
    if (active) return { ...result, next: 'Poll this job_id without confirm or approval. Do not resubmit.' };
    if (!result.views.length && ['failed', 'cancelled', 'timed_out', 'skipped'].includes(status) && job.status_message?.trim())
      return { ...result, message: job.status_message };
    if ((!preview && !checking) || status !== 'completed') return result;
    // A publication can change while a submitted job runs. Preserve the ID
    // for polling if the final read fails, without offering an old approval.
    if (waited || !job_id) {
      try {
        publication = await currentPublication();
      } catch {
        return { ...context, status: 'unknown', next: 'Poll this job_id without confirm or approval. Do not resubmit.' };
      }
    }
    if (preview && publication !== job.job_parameters.revision) throw new Error('REVIEW_CHANGED');
    const stale = !publication || job.job_parameters.revision !== publication ||
      (report?.revision !== undefined && report.revision !== publication);
    const token = code(id, job);
    const next = stale
      ? 'Historical report only. The live publication changed or was withdrawn. Check the current model before requesting a new review.'
      : !ownJob(job) ? 'Only the owner who requested this review can approve it. Request your own review before making changes.' : undefined;
    return {
      ...result, target_schema: report?.schema, current_publication_id: publication, stale,
      ...(checking && { scope: 'View definitions at check time only. Lookup keys may have changed since creation. Data and totals can differ.' }),
      ...(next && { next }), ...(token && { approval: token }),
    };
  }
}

export async function runModelTool(
  client: DynamicSupabaseClient,
  workspace: string,
  tool: ModelTool,
  input: unknown,
  options: { waitForWarehouseJob?: boolean } = {},
): Promise<Record<string, unknown>> {
  const ds = z.object({ datasource: z.uuid() }).safeParse(input);
  const access = await modelAccess(client, workspace, ds.success ? ds.data.datasource : undefined);
  if (!canAuthor(tool, access)) throw new Error('ACCESS_DENIED');
  const parsed = modelTools[tool].inputSchema.safeParse(input);
  if (!parsed.success) throw new Error('INVALID_REQUEST');
  const a = parsed.data;
  const cursor = 'preview_cursor' in a && typeof a.preview_cursor === 'string' ? a.preview_cursor : undefined;
  if (cursor !== undefined && (('confirm' in a && a.confirm) || ('approval' in a && a.approval)))
    throw new Error('INVALID_REQUEST');
  const validation = tool === 'models_validate' ? modelTools.models_validate.inputSchema.parse(a) : undefined;
  if (validation?.job_id && (validation.mode !== 'poll' || cursor !== undefined || validation.confirm || validation.approval))
    throw new Error('INVALID_REQUEST');
  const scope = { p_workspace_id: workspace, p_datasource_id: a.datasource ?? null };
  if (!('model' in a))
    return rpc(client, 'editable_models', {
      ...scope,
      p_page: a.page ?? 1,
      p_archived: a.archived ?? false,
    });
  const request = tool === 'models_get' ? modelTools.models_get.inputSchema.parse(a) : undefined;
  if (request?.section === 'ossie') {
    if (request.names !== undefined || request.page !== undefined) throw new Error('INVALID_REQUEST');
    return exportModel(client, workspace, request);
  }
  if ('ossie_yaml' in a && a.ossie_yaml !== undefined) {
    if (a.changes.length || a.decisions.length || a.reviewed_catalog_ids !== undefined) throw new Error('INVALID_REQUEST');
    const result = await importModel(client, workspace, access.actor, { ...a, ossie_yaml: a.ossie_yaml });
    return 'approval' in result ? draftPreview(result, cursor) : result;
  }
  const addressed = { ...scope, p_model: a.model };
  const readHeader = async () => (await rpc<{ models: Header[] }>(client, 'editable_models', {
    ...addressed,
    p_archived: tool === 'models_restore',
  })).models[0];
  if (tool === 'models_publish_to_warehouse')
    return warehousePublication(client, workspace, access.actor, modelTools.models_publish_to_warehouse.inputSchema.parse(a),
      async () => (await readHeader())?.publication_id ?? null, options.waitForWarehouseJob);
  const header = await readHeader();
  const headId = header?.draft_id ?? header?.publication_id ?? null;
  const expected = { ...addressed, p_expected_revision_id: headId };
  const link =
    '/catalog?tab=models&datasource=' + a.datasource + '&model=' + encodeURIComponent(a.model);
  const scopeId = [access.actor, expected, header ?? null];
  function approve(details: unknown) {
    const approval = createHash('sha256')
      .update(
        canonical([scopeId, tool === 'models_save_draft' ? 'models_prepare_draft' : tool, details]),
      )
      .digest('hex');
    if ('confirm' in a && a.confirm === true && (!('approval' in a) || approval !== a.approval))
      throw new Error('REVIEW_CHANGED');
    return approval;
  }
  if (tool === 'models_archive' || tool === 'models_restore') {
    if (!header) throw new Error('MODEL_REQUIRED');
    if (header.is_default) throw new Error('DEFAULT_MODEL_REQUIRED');
    if (header.publication != null && !access.owner) throw new Error('ACCESS_DENIED');
    const action = tool === 'models_archive' ? 'archive' : 'restore';
    const impact =
      header.publication == null
        ? 'No live publication.'
        : 'Publication ' +
          header.publication +
          (action === 'archive' ? ' will stop serving queries.' : ' will serve queries again.');
    const approval = approve(action);
    if (!('confirm' in a && a.confirm)) return { model: header, impact, approval };
    await rpc(client, 'update_semantic_model', {
      ...addressed,
      p_action: action,
      p_expected_version: header.state_version,
      p_expected_publication: header.publication,
    });
    return {
      model: a.model,
      archived: action === 'archive',
      publication: header.publication,
      link,
    };
  }
  const read = (id?: string) =>
    rpc<Version[]>(client, 'get_semantic_model_revisions', {
      ...addressed,
      p_revision_id: id ?? null,
    });
  const history = await read();
  const current = history.find((h) => h.revision_id === headId);
  const generation = history.find((h) => h.status === 'generated');
  if (
    (headId && !current?.definition) ||
    (generation?.revision_id ?? null) !== (header?.generation_id ?? null)
  )
    throw new Error('REVIEW_CHANGED');
  const review = generation?.provenance?.current_review ?? {};
  const context = {
    model: a.model,
    binding_issues: header?.binding_issues,
    catalog_ids: header?.catalog_ids,
    editing_revision_id: headId,
    baseline_id: current?.provenance?.baseline ?? null,
    generation_id: generation?.revision_id ?? null,
    publication_id: header?.publication_id ?? null,
    link,
  };
  if (request) {
    if (!header) throw new Error('MODEL_REQUIRED');
    const { revision_id, section, names, page } = request;
    if (names !== undefined && !section) throw new Error('INVALID_REQUEST');
    if (page !== undefined && section !== 'review' && section !== 'metrics') throw new Error('INVALID_REQUEST');
    const version = revision_id ? (await read(revision_id))[0] : (current ?? generation);
    if (!version?.definition) throw new Error('REVISION_CONFLICT');
    const editing = version.revision_id === headId;
    const selectedReview =
      editing || (!headId && version.revision_id === generation?.revision_id) ? review : null;
    const { binding_issues, catalog_ids, ...identity } = context;
    const issues = editing ? binding_issues : version.provenance?.binding_issues;
    const metadata = {
      ...identity,
      can_undo: editing && !!header.can_undo,
      baseline_id: version.provenance?.baseline ?? null,
      revision_id: version.revision_id,
      status: version.status,
    };
    if (!section) {
      // Keep even wide models bounded. Binding maps and review paths belong to detail reads.
      return {
        ...metadata,
        version: version.version,
        format_version: version.definition.format_version,
        datasets_total: version.definition.datasets.length,
        relationships_total: version.definition.relationships?.length ?? 0,
        metrics_total: version.definition.metrics?.length ?? 0,
        binding_issues_total: Object.keys(issues ?? {}).length,
        ...(selectedReview && {
          metric_limit_total: generation?.provenance?.generation?.declarations?.metric_limit?.length ?? 0,
        }),
      };
    }
    let selected: Record<string, unknown>;
    if (section === 'review') {
      selected = reviewPage(selectedReview, generation, version, page ?? 1, names);
    } else if (section === 'metrics') {
      const metrics = (version.definition.metrics ?? []).filter(m => !names || names.includes(m.name));
      const pager = modelPage(page ?? 1);
      selected = { metrics: pager.slice(metrics), metrics_total: metrics.length, ...pager.info() };
    } else {
      selected = {
        [section]: (version.definition[section] ?? []).filter(x => !names || names.includes(x.name)),
      };
    }
    return { ...metadata, binding_issues: issues, ...(editing && { catalog_ids }), ...selected };
  }
  if ('changes' in a) {
    const bindingOnly = !a.changes.length && !a.decisions.length;
    if (bindingOnly && !a.reviewed_catalog_ids?.length) throw new Error('INVALID_REQUEST');
    const before = current?.definition ?? {
      format_version: 1,
      name: a.model,
      datasets: [],
      metrics: [],
      relationships: [],
    };
    const { after: proposed, removed_paths } = patchDocument(before, a.changes);
    const added = addsTables(before as unknown as Definition, proposed as unknown as Definition);
    const resolves = added || a.decisions.some(d => d.path.length === 4 && d.path[0] === 'metric') ||
      a.changes.some(c => c.section === 'relationships' && c.remove);
    const resolved = resolves ? await rpc<{ definition: Document; decisions: Decision[]; preview_digest?: string }>(client,
      'preview_model_decisions', { ...expected, p_generation: generation?.revision_id ?? null,
        p_definition: proposed, p_decisions: a.decisions }) : undefined;
    if ((resolves && !resolved?.definition) || (added && !resolved?.preview_digest)) throw new Error('REVIEW_CHANGED');
    const after = resolved?.definition ?? proposed;
    try {
      reviewedDefinition(
        after as unknown as Definition,
        before as unknown as Definition,
        a.datasource,
      );
    } catch (error) {
      if (error instanceof Error && error.constructor === Error)
        throw new Error('INVALID_DEFINITION. ' + error.message);
      throw new Error('INVALID_DEFINITION');
    }
    const binding_changes = [];
    if (bindingOnly) {
      // A new catalog ID can also accompany a lost or changed column outside
      // the curated fields. Only a same-path replacement can keep the document.
      const affected = Object.entries(header?.binding_issues ?? {});
      const remaining = new Set(a.reviewed_catalog_ids);
      if (!current?.definition || !affected.length || affected.length !== remaining.size ||
          remaining.size !== a.reviewed_catalog_ids?.length) throw new Error('STALE_BINDING');
      const { physicalColumn, availableModelColumn } = await import('../ossie/fieldBinding.js');
      type Column = Parameters<typeof availableModelColumn>[0];
      const datasets = (after as unknown as Definition).datasets;
      for (const [dataset, issue] of affected) {
        const catalog_id = header.catalog_ids?.[dataset];
        const table = datasets.find(d => d.name === dataset);
        if (!table || !catalog_id || !remaining.delete(catalog_id)) throw new Error('STALE_BINDING');
        if (issue !== dataset + ' no longer matches the approved table.') throw new Error('INVALID_BINDING');
        const { source } = table;
        const rows = await rpc<{
          source_catalog_id: string;
          source_metadata: { fields?: Column[]; deleted?: boolean; skipped?: boolean };
        }[]>(client, 'get_pipeline_object_fields', {
          p_pipeline_id: null, p_datasource_id: a.datasource, p_deleted_object_mode: 'EXCLUDE',
          p_fully_qualified_source_object_name: [source.catalog, source.schema, source.table].join('.'),
        });
        if (rows?.length !== 1 || rows[0].source_catalog_id !== catalog_id) throw new Error('STALE_BINDING');
        const metadata = rows[0].source_metadata;
        if (metadata?.deleted || metadata?.skipped || !Array.isArray(metadata?.fields)) throw new Error('INVALID_BINDING');
        const columns = new Map<string, Column | null>();
        for (const column of metadata.fields) {
          const key = column.name.toLowerCase();
          columns.set(key, columns.has(key) ? null : column);
        }
        for (const field of table.fields) {
          const name = physicalColumn(field);
          const column = name && columns.get(name.toLowerCase());
          if (!column || column.name !== name || !availableModelColumn(column) ||
              !field.canonical_type || field.canonical_type !== column.canonical_type ||
              (field.precision != null && field.precision !== column.precision) ||
              (field.scale != null && field.scale !== column.scale) ||
              (!field.exclude_samples && (column.system_field || column.sensitive ||
                ['sensitive', 'pii', 'is_pii', 'is_sensitive'].some(k => String(column.custom_attributes?.[k]) === 'true'))))
            throw new Error('INVALID_BINDING');
        }
        // A missing catalog history prevents whole-table comparison. Authored
        // SQL can reference physical columns outside the curated fields.
        binding_changes.push({
          dataset, source, issue, catalog_id,
          checked_columns: table.fields.map(physicalColumn),
          warning: 'Only curated columns were checked. Verify SQL references and joins against the current catalog before saving. Revalidate before publishing.',
        });
      }
    }
    const payload = {
      ...expected,
      // Reapply the user's edits to current declarations on save. Sending the
      // seeded preview as the input would make stale joins look caller-supplied.
      p_definition: proposed,
      ...(resolved?.preview_digest && { p_preview_digest: resolved.preview_digest }),
      p_generation: generation?.revision_id ?? null,
      p_state: header?.state_version ?? null,
      p_decisions: a.decisions,
      p_reviewed_catalog_ids: a.reviewed_catalog_ids ?? null,
    };
    const approval = approve(resolved ? { ...payload, resolved } : payload);
    if (tool === 'models_prepare_draft') {
      const decisions_before = current?.provenance?.decisions ?? [];
      const decisions_after = resolved?.decisions ?? (a.decisions.length
        ? await rpc<Decision[]>(client, 'preview_model_decisions', {
            ...expected,
            p_generation: payload.p_generation,
            p_definition: after,
            p_decisions: a.decisions,
          })
        : decisions_before);
      const metrics = resolvedMetricsByPriorName(
        proposed, decisions_before, a.decisions, resolved, generation?.provenance?.generation?.metric_offers,
      );
      const metric_scope_losses = metricScopeLosses(before, metrics, removed_paths);
      const changes = draftChanges(before, after, decisions_before, decisions_after, metric_scope_losses);
      // Name-only fields are legal on Lake. An approval covers the proposed
      // diff, not a successful physical binding or a promise the save will pass.
      const warnings = (changes.after.datasets as unknown as Definition['datasets'])
        .filter(table => table.fields.some(field => !field.canonical_type))
        .map(table => table.name + ': Some fields have no canonical_type. Warehouse fields require the exact discovered type. Check the catalog before saving.');
      return draftPreview({
        removed_paths,
        ...context,
        ...(bindingOnly && { binding_changes }),
        ...changes,
        ...(warnings.length && { warnings }),
        approval,
      }, cursor);
    }
    const revision_id = await rpc<string>(client, 'commit_model_draft', payload);
    return { revision_id, link, model: a.model };
  }
  if (!header?.draft_id || current?.status !== 'draft') throw new Error('DRAFT_REQUIRED');
  if ('action' in a) {
    if (a.action === 'discard' && !header.publication_id && !header.is_default)
      throw new Error('ARCHIVE_REQUIRED');
    if (a.action === 'undo' && (!current.provenance?.review_decision || !header.can_undo))
      throw new Error('INVALID_UNDO');
    const prior = a.action === 'undo' ? current.provenance?.parent : header.publication_id;
    const approval = approve(a.action);
    if (!('confirm' in a && a.confirm)) {
      const restored = prior ? (await read(prior))[0] : null;
      if (prior && !restored?.definition) throw new Error('REVISION_CONFLICT');
      const decisions_before = current.provenance?.decisions ?? [];
      const decisions_after = restored?.provenance?.decisions ?? [];
      return reviewPreview({
        ...context,
        decisions_before,
        decisions_after,
        decision_changes: decisionChanges(
          decisions_before, decisions_after, restored?.definition ?? null, generation?.provenance?.generation?.metric_offers,
        ),
        action: a.action,
        shared_draft: current.definition,
        after: restored?.definition ?? null,
      }, cursor, approval, current.definition, restored?.definition ?? null, decisions_before, decisions_after);
    }
    return {
      revision_id: await rpc(client, 'save_semantic_model_draft', {
        ...expected,
        p_definition: null,
        p_undo: a.action === 'undo',
        p_discard: a.action === 'discard',
      }),
      link,
    };
  }
  const inspect = () => rpc<Plan>(client, 'semantic_validation', expected);
  let plan = await inspect();
  if (tool === 'models_publish') {
    const warnings = sampleWarnings(current.definition as Definition, plan.sample_exclusions);
    const approval = approve([plan.approval, warnings]);
    if (!('confirm' in a && a.confirm)) {
      const published = header.publication_id ? (await read(header.publication_id))[0] : null;
      if (header.publication_id && !published?.definition) throw new Error('REVISION_CONFLICT');
      return reviewPreview({
        ...context,
        warnings,
        before: published?.definition ?? null,
        after: current.definition,
        decisions: current.provenance?.decisions,
        review,
        checks: displayChecks(plan),
        ready: plan.ready,
        review_blocked: plan.review_blocked,
      }, cursor, plan.ready ? approval : undefined, published?.definition ?? null, current.definition,
        published?.provenance?.decisions ?? [], current.provenance?.decisions ?? []);
    }
    if (!plan.ready) throw new Error('CHECKS_REQUIRED');
    const publication_id = await rpc<string>(client, 'publish_semantic_model', {
      ...expected,
      p_restore_revision_id: null,
      p_approval: plan.approval,
    });
    const published = (await read(publication_id))[0];
    return { publication_id, publication: published.version, link };
  }
  if (!validation) throw new Error('INVALID_REQUEST');
  const { mode, confirm: run, job_id: selectedJob } = validation;
  const tasks = batches(plan, mode === 'all');
  const approval = approve([mode, plan.approval]);
  const submitted: string[] = [];
  // semantic_validation selects evidence only from this actor's jobs for
  // this model. Never use an input job ID as a general result lookup.
  const selected = selectedJob ? plan.checks.filter(c => c.job_id === selectedJob) : undefined;
  if (selected && !selected.length) throw new Error('ACCESS_DENIED');
  const large = () => jsonBytes(displayChecks(plan)) > pageBudget;
  // Evidence can shrink when a job is rechecked. Do not silently start
  // downloading private samples partway through a large run.
  let explicitSamplesOnly = large();
  const page = () => validationPage(
    plan, cursor, [scopeId, run ? 'poll' : mode],
    {
      ...context, ready: plan.ready, review_blocked: plan.review_blocked, submitted,
      estimated_jobs: run ? batches(plan, false).length : tasks.length,
      ...(!run && mode !== 'poll' && !cursor && { approval }),
    },
  );
  try {
    if (run && mode !== 'poll') {
      const until = Date.now() + 45000;
      const scope = (p: Plan) =>
        canonical([
          p.revision_id,
          p.review_blocked,
          p.checks.map((c) => [c.id, c.kind, c.label, c.dataset, c.dependencies, c.bytes]),
        ]);
      const reviewed = scope(plan);
      const initial = new Map(plan.checks.map((c) => [c.id, c]));
      for (const scheduled of tasks) {
        if (scope(plan) !== reviewed) throw new Error('VALIDATION_CHANGED');
        const candidates = scheduled.filter((id) => {
          const c = plan.checks.find((item) => item.id === id)!;
          if (active(c) || (mode === 'missing' && passed(c))) return false;
          if (mode === 'missing' && c.job_id !== initial.get(id)?.job_id)
            throw new Error('VALIDATION_CHANGED');
          return true;
        });
        const group = candidates.filter(
          (id) =>
            plan.checks
              .find((c) => c.id === id)
              ?.dependencies?.every((dep) =>
                plan.checks.some((c) => c.id === dep && ['pass', 'partial'].includes(c.status)),
              ) ?? true,
        );
        if (!group.length) continue;
        const { job_id } = await rpc<{ job_id: string }>(client, 'semantic_validation', {
          ...expected,
          p_checks: group,
          p_approval: plan.approval,
        });
        submitted.push(job_id);
        do {
          plan = await inspect();
          explicitSamplesOnly ||= large();
          if (
            !plan.checks.some(
              (c) => c.job_id === job_id && ['queued', 'picked', 'running'].includes(c.status),
            )
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        } while (Date.now() < until);
        if (Date.now() >= until) break;
        if (
          plan.checks.some(
            (c) => c.job_id === job_id && ['failed', 'cancelled', 'skipped'].includes(c.status),
          )
        ) {
          // A failed check may still have a completed SQL job. For wide
          // plans only read its status here, never the private artifact.
          const result = explicitSamplesOnly
            ? (await client.rpc('query_results', { p_job_id: job_id, p_row_limit: 10 })).data
            : await queryResults(client, job_id, 10);
          if (!result) throw new Error('ACCESS_DENIED');
          if (
            result.status !== 'completed' &&
            result.status !== 'timed_out' &&
            result.error !== 'TIMED_OUT'
          )
            break;
        }
      }
    }
    if (!selected && large()) return page();
    if (cursor !== undefined) throw new Error('REVIEW_CHANGED');
    const checks = selected ?? plan.checks;
    const previews = [];
    const failures = [];
    const finished = new Set(
      checks
        .filter(
          (c) =>
            c.job_id &&
            ['pass', 'empty', 'partial', 'failed', 'timed_out', 'cancelled', 'skipped'].includes(
              c.status,
            ),
        )
        .map((c) => c.job_id!),
    );
    if (selected || (!explicitSamplesOnly && (mode === 'poll' || run)))
      for (const id of Array.from(finished)) {
        const result = await queryResults(client, id, 10);
        if (result.status !== 'completed')
          failures.push({ job_id: id, status: result.status, error: result.error });
        else
          previews.push({ job_id: id, columns: result.result.columns, rows: result.result.rows });
      }
    return {
      ...context,
      checks: displayChecks({ ...plan, checks }),
      ready: plan.ready,
      review_blocked: plan.review_blocked,
      submitted,
      previews,
      failures,
      ...(!run && mode !== 'poll' && { estimated_jobs: tasks.length, approval }),
    };
  } catch (error) {
    if (!submitted.length) throw error;
    // Admission may have succeeded even when a later status read failed.
    // Retain acknowledged IDs and never present the last snapshot as current.
    const interrupted = {
      ...context, submitted,
      ready: false,
      interrupted: true,
      error: modelError(error),
      next_step:
        'These job IDs were submitted. Poll this revision before previewing any remaining work for fresh approval.',
    };
    // Return recovery details without paging a stale validation snapshot.
    if (explicitSamplesOnly) return interrupted;
    return {
      ...interrupted, checks: displayChecks(plan), review_blocked: plan.review_blocked,
      next_step: 'Checks are the last known snapshot. ' + interrupted.next_step,
    };
  }
}
