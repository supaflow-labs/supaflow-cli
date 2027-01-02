// Generated from supaflow-app by sync-metrics.mjs.
import type { Definition } from '../lib/modelValidation.js';

// Sampling exclusions can also cover keys and fields excluded by an editor.
// Do not claim that every excluded field is classified as PII.
export function sampleWarnings(doc: Definition, current: string[] = []) {
  const excluded = new Set(doc.datasets.flatMap(d =>
    (d.fields ?? []).filter(f => f.exclude_samples).map(f => d.name + '.' + f.name)));
  for (const field of current) excluded.add(field);
  const dimensions = new Set<string>();
  const filters = new Set<string>();
  for (const m of doc.metrics) {
    const breakdowns = m.allowed_dimensions ?? [];
    const allowedFilters = m.allowed_filters ?? breakdowns;
    for (const field of Array.from(new Set([...breakdowns, ...allowedFilters]))) {
      const parts = field.split('.');
      const column = parts.pop();
      let root = m.dataset;
      for (const role of parts) root = root && doc.graph?.entities[root]?.roles?.[role]?.target;
      const physical = root+'.'+column;
      if (!excluded.has(physical) && !excluded.has(field)) continue;
      if (breakdowns.includes(field)) dimensions.add(root ? physical : field);
      if (allowedFilters.includes(field)) filters.add(root ? physical : field);
    }
  }
  if (!dimensions.size && !filters.size) return [];
  const fields = new Set(Array.from(dimensions).concat(Array.from(filters)));
  return ['These fields are excluded from AI sampling and may contain sensitive values: ' +
    Array.from(fields).join(', ') + '. ' + (filters.size ? 'Also filterable: ' + Array.from(filters).join(', ') + '. ' : '') +
    'Viewers can see values returned by the destination connection. Verify its masking rules before publishing.'];
}
