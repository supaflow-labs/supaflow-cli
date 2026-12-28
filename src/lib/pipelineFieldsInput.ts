// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import { z } from 'zod';

// Keep the exact physical spelling, including meaningful leading/trailing spaces.
const fieldName = z.string().regex(/\S/, 'Field names must not be blank');
const lookup = z.record(z.string(), z.json());
const selection = z.object({
  name: fieldName,
  selected: z.boolean(),
  primary_key: z.boolean().optional(),
  cursor_field: z.boolean().optional(),
  deleted: z.boolean().describe('Preserve the existing catalog deletion marker. Use selected to change inclusion.').nullish(),
  // Older activation mappings used a single target and lookup. Current
  // mappings have one lookup per target, with null for unmapped lookups.
  activation_target_field: z.union([fieldName, z.array(fieldName)]).nullish(),
  activation_lookup: z.union([lookup, z.array(lookup.nullable())]).nullish(),
  // Hosted list results may carry read-only catalog details. Never silently
  // discard a request to change protected metadata along with those details.
  sensitive: z.never().optional(),
  foreignKeys: z.never().optional(),
  foreign_keys: z.never().optional(),
});

export const pipelineFieldsInput = z.array(selection).refine(
  fields => new Set(fields.map(field => field.name)).size === fields.length,
  'Select each field name only once',
).nullish();

export function fieldSelectionError(error: z.ZodError): string {
  if (error.issues.some(issue => ['sensitive', 'foreignKeys', 'foreign_keys'].includes(String(issue.path[1])))) {
    return 'fields cannot set discovery metadata.';
  }
  const { path, code, message } = error.issues[0];
  if (!path.length) return code === 'invalid_type' ? '"fields" must be null or an array.' : 'fields: ' + message;
  if (path.length === 1) return `fields[${String(path[0])}] is not an object.`;
  return `fields[${String(path[0])}].${path.slice(1).join('.')}: ${message}`;
}
