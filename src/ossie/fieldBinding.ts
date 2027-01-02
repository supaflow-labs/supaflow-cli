// Generated from supaflow-app by sync-metrics.mjs.
import type { Dataset, Field } from '../lib/modelValidation.js';
import type { FieldMetadata } from '../types/backendTypes.js';

const identifier = /^(?:([a-zA-Z_][a-zA-Z0-9_]*)|"([a-zA-Z_][a-zA-Z0-9_]*)")$/;

// Match SupaflowInternalNames.isSystemColumn. Sources can manage ordinary copied fields too.
export function isReservedColumn(name: string) {
  return /^_supa_(synced|deleted|index|id|job_id)$/i.test(name);
}

export function availableModelColumn(field: FieldMetadata) {
  return !field.deleted && !field.skipped && !isReservedColumn(field.name);
}

// Direct identifiers only. An invalid expression must never fall back to an alias.
export function physicalColumn(field: Field) {
  if (!('expression' in field)) return field.name;
  const sql = field.expression?.sql;
  const match = typeof sql === 'string' && identifier.exec(sql);
  return match ? match[1] ?? match[2] : undefined;
}

// Keep editing and metric references logical. Resolve only at the catalog boundary.
export function physicalColumns(dataset: Dataset, names: string[]) {
  // Match semantic_key_columns for unaliased, partially loaded proposals.
  if (!dataset.fields.some(f => 'expression' in f)) return names;
  return names.map(name => {
    const field = dataset.fields.find(f => f.name === name);
    return field && physicalColumn(field);
  });
}

export function fieldForColumn(dataset: Dataset, column: string) {
  return dataset.fields.find(f => physicalColumn(f) === column);
}

// Review paths for columns are physical. Role and key declarations use field names.
export function declaredColumns(dataset: Dataset | undefined, keys: string[]) {
  return keys.map(key => {
    const field = dataset?.fields.find(f => f.name === key);
    return field ? physicalColumn(field) ?? key : key;
  });
}
