// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import { z } from 'zod';

// Validate only values supplied by the caller. Persisted pipelines can have
// extra version-specific settings that an unrelated edit must preserve.
const metadata = z.record(z.string(), z.json());
const namespaceRule = z.strictObject({
  name_template: z.string().describe('Destination identifier template').nullish(),
  identifier_quote_preference: z.enum(['QUOTE_ALWAYS', 'QUOTE_NEVER', 'QUOTE_IF_NEEDED']).nullish(),
  identifier_beginning_character_matching_regex: z.string().describe('Initial character pattern').nullish(),
  identifier_special_character_regex: z.string().describe('Special character pattern').nullish(),
  identifier_replacement_characters: z.string().describe('Replacement for matched characters').nullish(),
});
const namespaceRules = z.union([
  z.enum(['MIRROR_SOURCE', 'DESTINATION_DEFINED', 'FIVETRAN_NAMING']),
  z.strictObject({
    pipeline_prefix: z.string().optional(),
    transliterate: z.boolean().optional(),
    database_name_rule: namespaceRule.optional(),
    schema_name_rule: namespaceRule.optional(),
    table_name_rule: namespaceRule.optional(),
    column_name_rule: namespaceRule.optional(),
  }),
]);
const positiveInteger = z.int32().positive().nullable();

export const pipelineConfigInput = z.strictObject({
  pipeline_type: z.enum(['REPLICATION', 'ACTIVATION']),
  ingestion_mode: z.enum(['INCREMENTAL', 'HISTORICAL_PLUS_INCREMENTAL', 'HISTORICAL']),
  error_handling: z.enum(['STRICT', 'MODERATE']),
  upload_error_files_to_control_plane: z.boolean(),
  load_mode: z.enum(['APPEND', 'MERGE', 'TRUNCATE_AND_LOAD', 'OVERWRITE']),
  keyless_object_handling: z.enum(['UUID', 'ROW_HASH']).nullable(),
  namespace_rules: namespaceRules,
  destination_table_handling: z.enum(['MERGE', 'FAIL', 'DROP']),
  perform_hard_deletes: z.boolean(),
  schema_evolution_mode: z.enum(['ALLOW_ALL', 'BLOCK_ALL', 'COLUMN_LEVEL_ONLY']),
  trigger_auto_re_sync_on_new_table: z.boolean(),
  trigger_auto_re_sync_on_new_column: z.boolean(),
  trigger_auto_re_sync_on_schema_change: z.boolean(),
  trigger_auto_re_sync_on_schema_failure: z.boolean(),
  load_optimization_mode: z.enum(['LATENCY', 'COST', 'ADAPTIVE']).nullable(),
  propagate_empty_table_schema: z.boolean(),
  checksum_validation_level: z.enum(['NONE', 'ROW_COUNT', 'COLUMN_STATISTICS', 'FULL_INTEGRITY']).nullable(),
  checksum_threshold_percent: z.number().min(0).max(100).nullable(),
  ingestion_parallelism: positiveInteger,
  staging_parallelism: positiveInteger,
  loading_parallelism: positiveInteger,
  chunk_size_mb: positiveInteger,
  buffer_size_bytes: positiveInteger,
  force_schema_refresh: z.boolean(),
  is_custom_prefix: z.boolean(),
  pipeline_prefix: z.string(),
  full_sync_frequency: z.enum(['NEVER', 'DAILY', 'WEEKLY', 'MONTHLY', 'EVERY_RUN']).nullable(),
  full_resync_frequency: z.enum(['NEVER', 'DAILY', 'WEEKLY', 'MONTHLY']).nullable(),
  pipeline_version_config: metadata.nullable(),
  source_config: metadata.nullable(),
  destination_config: metadata.nullable(),
  file_format: z.object({ type: z.enum(['CSV', 'JSON', 'PARQUET', 'ORC']) }).catchall(z.json()).nullable(),
}).partial();

// Never echo configuration values in an error.
export function pipelineConfigIssue(input: unknown): string | undefined {
  const result = pipelineConfigInput.safeParse(input);
  if (result.success) return;
  const issue = result.error.issues[0];
  if (issue.code === 'unrecognized_keys' && !issue.path.length)
    return 'Unknown pipeline config field(s): ' + issue.keys.join(', ');
  if (issue.path[0] === 'keyless_object_handling')
    return 'keyless_object_handling must be UUID or ROW_HASH';
  return issue.path.length
    ? 'Invalid pipeline config field: ' + issue.path.join('.')
    : 'Pipeline config must be a JSON object';
}
