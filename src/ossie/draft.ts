// Generated from supaflow-app by sync-metrics.mjs.
import { editorView, modelDocument } from '../lib/format2.js';
import { createHash } from 'node:crypto';
import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';
import type { Definition } from '../lib/modelValidation.js';
import { addsTables } from '../lib/modelValidation.js';
import { ossiePaths, prepareOssie, UnsupportedOssieItems } from './interchange.js';
export { UnsupportedOssieItems } from './interchange.js';
import { importCatalog, importRpc } from './catalog.js';

type Target = { workspace: string; datasource: string; model?: string };

// Only the synchronous parser and converter can report file validation errors.
function validateInput<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof UnsupportedOssieItems) throw error;
    if (error instanceof Error && error.constructor === Error)
      throw new Error('INVALID_DEFINITION. ' + error.message);
    throw error;
  }
}

export async function reviewOssieDraft(
  client: DynamicSupabaseClient,
  target: Target,
  yaml: string,
  actor: string,
  save?: { confirm: boolean; approval: string },
) {
  const { workspace, datasource } = target;
  const file = validateInput(() => prepareOssie(yaml));
  if (file.name !== file.name.trim()) throw new Error('MODEL_NAME_WHITESPACE');
  const model = target.model ?? file.name;
  if (!model.trim() || model.length > 255 || file.name !== model) throw new Error('MODEL_NAME_MISMATCH');
  const scope = { p_workspace_id: workspace, p_datasource_id: datasource };
  const address = { ...scope, p_model: model };
  // editable_models checks both editor grants, including for a new model.
  // The server supplies the authenticated actor, never the YAML or request.
  if (!actor) throw new Error('ACCESS_DENIED');
  const page = await importRpc(client, 'editable_models', address);
  if (page?.name_conflict === 'archived') throw new Error('MODEL_ARCHIVED');
  if (page?.name_conflict) throw new Error('MODEL_NAME_IN_USE');
  if (!Array.isArray(page?.models) || page.models.length > 1) throw new Error('REVIEW_CHANGED');
  const [header] = page.models;
  if (header && header.model !== model) throw new Error('REVIEW_CHANGED');
  const head = header?.draft_id ?? header?.publication_id ?? null;
  let existing: Definition | undefined;
  if (head) {
    const data = await importRpc(client, 'get_semantic_model_revisions', {
      ...address, p_revision_id: head,
    });
    const current = data?.[0];
    if (!current?.is_current || !current.bindings_current || current.revision_id !== head ||
        current.model !== model || !current.definition) throw new Error('REVIEW_CHANGED');
    existing = editorView(current.definition);
    for (const metric of existing.metrics) {
      Object.assign(metric,ossiePaths(existing,metric));
    }
  }
  const { tables, eligible, revision, warehouse } = await importCatalog(client, workspace, datasource, file.sources);
  const preview = validateInput(() => file.convert({ datasource, tables, eligible, existing, warehouse }));
  if (existing?.graph) {
    // Preserve the destination, account, source settings and binding metadata for retained tables.
    const graph=existing.graph;
    const entities=Object.fromEntries(preview.draft.datasets.flatMap(d=>{
      const prior=existing.datasets.find(t=>t.name===d.name);
      return prior && prior.source.catalog===d.source.catalog && prior.source.schema===d.source.schema &&
        prior.source.table===d.source.table ? [[d.name,graph.entities[d.name]]] : [];
    }));
    preview.draft.graph={...graph,entities,metrics:{},scopes:{},measures:{}};
    // Ossie has no default/alternate date slots. Preserve retained dates only
    // when the file still grants the corresponding dimensions and filters.
    const rebuilt = modelDocument(preview.draft);
    for (const [name, metric] of Object.entries(rebuilt.metrics)) {
      const old = graph.metrics[name];
      if (typeof old?.value === 'string' && typeof metric.value === 'string' &&
          graph.measures[old.value]?.op === 'expression' && rebuilt.measures[metric.value]?.op === 'expression')
        metric.unit = old.unit;
      if (!old?.date) continue;
      const dates = [old.date, ...old.dates ?? []];
      const scope = rebuilt.scopes[metric.scope];
      if (!dates.every(date => scope.breakdowns.includes(date) && scope.filters.includes(date)))
        throw new UnsupportedOssieItems(['metrics.' + name + ' (date access changed)']);
      metric.date = old.date;
      if (old.dates) metric.dates = old.dates;
      const prior = graph.scopes[old.scope];
      scope.breakdowns = scope.breakdowns.filter(f => !dates.includes(f) || prior.breakdowns.includes(f));
      scope.filters = scope.filters.filter(f => !dates.includes(f) || prior.filters.includes(f));
    }
    preview.draft.graph = rebuilt;
  }
  const expected = { ...address, p_expected_revision_id: head, p_generation: header?.generation_id ?? null,
    p_definition: modelDocument(preview.draft) };
  const added = addsTables(existing, preview.draft);
  const resolved = added ? await importRpc(client, 'preview_model_decisions', { ...expected, p_decisions: [] }) : undefined;
  if (added && (!resolved?.definition || !resolved.preview_digest)) throw new Error('REVIEW_CHANGED');
  const payload = {
    ...expected, ...(added && { p_preview_digest: resolved.preview_digest }),
    p_state: header?.state_version ?? null, p_sources: file.sources,
    p_catalog_revision: revision,
  };
  const approval = createHash('sha256')
    .update(JSON.stringify(['ossie-draft', actor, payload, preview.warnings, preview.proposed]))
    .digest('hex');
  if (!save) return { ...preview, draft: resolved?.definition ? { ...preview.draft,graph:editorView(resolved.definition).graph } : preview.draft, before: existing ?? null, approval };
  if (save.confirm !== true || save.approval !== approval) throw new Error('REVIEW_CHANGED');
  const revision_id = await importRpc(client, 'commit_ossie_draft', payload);
  if (!revision_id) throw new Error('DRAFT_REQUIRED');
  return { revision_id };
}
