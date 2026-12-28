// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import { z } from 'zod';

// Keep the exact physical spelling, including meaningful leading/trailing spaces.
const fieldName = z.string().regex(/\S/, 'Field names must not be blank');
const attributes = z.record(z.string(), z.json());
// Old wizard saves carried discovery hints even for a direct Salesforce ID.
// Only a complete parent match is an instruction to resolve an external key.
const hints = {
  reference_to: z.array(fieldName).min(1).optional(),
  relationship_name: fieldName.nullish(),
};
const parent = z.object({
  object_api_name: fieldName,
  is_selected: z.boolean().describe('Use this parent for a polymorphic lookup.').nullish(),
}).catchall(z.json());
const lookup = z.union([
  z.strictObject(hints).refine(value => !Object.keys(value).length || !!value.reference_to),
  z.object({
    ...hints,
    relationship_api_name: fieldName,
    parent_match_field: fieldName,
    parent_object_api_name: fieldName.nullish(),
    parent_objects: z.array(parent).nullish(),
  }).catchall(z.json()).refine(value => !!value.parent_object_api_name ||
    value.parent_objects?.length === 1 ||
    value.parent_objects?.filter(p => p.is_selected).length === 1,
  'Specify a single parent object for the lookup.'),
]);
const selection = z.object({
  name: fieldName,
  selected: z.boolean(),
  primary_key: z.boolean().describe('Use this field as part of the pipeline business key. Omit or pass null to use the source default.').nullish(),
  cursor_field: z.boolean().describe('Use this field as an incremental sync cursor. Omit or pass null to use the source default.').nullish(),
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

export const pipelineFieldsInput = z.array(selection).superRefine((fields, ctx) => {
  const names = new Set<string>();
  const destinations = new Set<string>();
  const outputs = new Set<string>();
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (names.has(field.name)) {
      ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Select each field name only once' });
    }
    names.add(field.name);
    const targets = [field.activation_target_field ?? []].flat();
    const lookups = [field.activation_lookup ?? []].flat();
    if (lookups.length && lookups.length !== targets.length) {
      ctx.addIssue({ code: 'custom', path: [index, 'activation_lookup'],
        message: 'Provide one lookup per destination field, using null for a direct value.' });
    }
    if (!field.selected) continue;
    for (let slot = 0; slot < targets.length; slot++) {
      const target = targets[slot];
      const entry = lookups[slot];
      const output = entry && 'relationship_api_name' in entry ? entry.relationship_api_name : target;
      if (destinations.has(target) || outputs.has(output)) {
        ctx.addIssue({ code: 'custom', path: [index, 'activation_target_field'],
          message: 'Map each destination field only once.' });
      }
      destinations.add(target);
      outputs.add(output);
    }
  }
}).nullish();

export const activationSettingsInput = z.object({
  activation_target: attributes.describe('Destination object metadata for activation.').nullish(),
  activation_behaviour: attributes.describe('Destination-specific activation settings.').nullish(),
  selected_merge_keys: z.array(fieldName).describe('Ordered destination merge key names.').nullish(),
});

// Reject unrecognized object attributes before applying the selection default.
export const objectSelection = z.strictObject({
  fully_qualified_name: fieldName.max(1_000),
  selected: z.boolean().default(true),
  fields: pipelineFieldsInput,
  ...activationSettingsInput.shape,
});

export function fieldSelectionError(error: z.ZodError): string {
  if (error.issues.some(issue => ['sensitive', 'foreignKeys', 'foreign_keys'].includes(String(issue.path[1])))) {
    return 'fields cannot set discovery metadata.';
  }
  const { path, code, message } = error.issues[0];
  if (!path.length) return code === 'invalid_type' ? '"fields" must be null or an array.' : 'fields: ' + message;
  if (path.length === 1) return `fields[${String(path[0])}] is not an object.`;
  return `fields[${String(path[0])}].${path.slice(1).join('.')}: ${message}`;
}

type CatalogRow = Record<string, unknown>;

// The save RPC returns one row. A partial save still resolves without an RPC error.
export function hasMappingCounts(
  value: unknown,
  expected: number,
): value is [{ processed_count: number; error_count: number }] {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const row = value[0];
  return row?.processed_count === expected && Number.isInteger(row.error_count) &&
    row.error_count >= 0 && row.error_count <= expected;
}

// A nonempty list replaces the selection. SQL joins on exact catalog names and
// silently ignores unknown ones, which can deselect the intended field.
export async function pipelineFieldNameIssue(
  selected: { fully_qualified_name?: unknown; fields?: unknown }[],
  rows: CatalogRow[],
  readPage: (start: number, limit: number) => Promise<CatalogRow[]>,
): Promise<string | undefined> {
  const requested = new Map<string, Set<string>>();
  for (const item of selected) {
    if (!Array.isArray(item.fields) || !item.fields.length) continue;
    const name = String(item.fully_qualified_name);
    const fields = requested.get(name) ?? new Set<string>();
    for (const field of item.fields) fields.add(field.name);
    requested.set(name, fields);
  }
  if (!requested.size) return;

  // The single-object RPC already includes fields. For batches only hydrate
  // adjacent requests, in bounded pages using the same cursor as the summary.
  const names = rows.map(row => String(row.fully_qualified_source_object_name));
  for (let start = 0; start < rows.length;) {
    if (!requested.has(names[start])) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < rows.length && end - start < 50 && requested.has(names[end])) end++;
    const page = selected.length === 1 ? rows : await readPage(start, end - start);
    const byName = new Map(page.map(row => [row.fully_qualified_source_object_name, row]));
    for (const name of names.slice(start, end)) {
      const row = byName.get(name);
      const metadata = (row?.source_metadata ?? row?.merged_metadata) as CatalogRow | undefined;
      if (!Array.isArray(metadata?.fields)) return `Cannot verify fields for ${name}. Read the current schema and retry.`;
      const known = new Set(metadata.fields.map(field => field?.name));
      for (const field of Array.from(requested.get(name)!)) {
        if (!known.has(field)) return `Unknown field ${JSON.stringify(field)} on ${name}. Check the exact catalog name.`;
      }
    }
    start = end;
  }
}
