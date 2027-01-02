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
    for (const field of m.allowed_dimensions ?? []) {
      const parts = field.split('.');
      const column = parts.pop();
      let root = m.dataset;
      for (const role of parts) root = root && doc.graph?.entities[root]?.roles?.[role]?.target;
      const physical = root+'.'+column;
      if (!excluded.has(physical) && !excluded.has(field)) continue;
      dimensions.add(root ? physical : field);
      if (!m.allowed_filters || m.allowed_filters.includes(field)) filters.add(root ? physical : field);
    }
  }
  if (!dimensions.size) return [];
  return ['These breakdowns are excluded from AI sampling and may contain sensitive values: ' +
    Array.from(dimensions).join(', ') + '. ' + (filters.size ? 'Also filterable: ' + Array.from(filters).join(', ') + '. ' : '') +
    'Viewers can see values returned by the destination connection. Verify its masking rules before publishing.'];
}
