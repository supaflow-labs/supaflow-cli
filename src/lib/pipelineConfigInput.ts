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

// Match FileFormat's Jackson subtypes. Keep descriptions on the inner types
// so nullable options use separate JSON Schema branches for MCP clients.
const formatString = (description: string) => z.string().describe(description).nullish();
const formatFlag = (description: string) => z.boolean().describe(description).nullish();
const commonOptions = {
  compression: formatString('Compression algorithm'),
  null_if: z.array(z.string()).nullish(),
  trim_space: formatFlag('Trim surrounding spaces'),
  replace_invalid_characters: formatFlag('Replace invalid characters'),
};
const textOptions = {
  ...commonOptions,
  file_extension: formatString('File extension'),
  date_format: formatString('Date format'),
  time_format: formatString('Time format'),
  timestamp_format: formatString('Timestamp format'),
  binary_format: formatString('Binary encoding'),
  skip_byte_order_mark: formatFlag('Skip a leading byte order mark'),
};
const fileFormat = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('CSV'),
    ...textOptions,
    record_delimiter: formatString('Record delimiter'),
    field_delimiter: formatString('Field delimiter'),
    parse_header: formatFlag('Parse the header row'),
    skip_header: z.int32().nullish(),
    skip_blank_lines: formatFlag('Skip blank lines'),
    escape: formatString('Escape character'),
    escape_unenclosed_field: formatString('Escape character in unquoted fields'),
    field_optionally_enclosed_by: formatString('Optional field quote character'),
    error_on_column_count_mismatch: formatFlag('Fail on a column count mismatch'),
    empty_field_as_null: formatFlag('Treat empty fields as null'),
    encoding: formatString('Character encoding'),
  }),
  z.strictObject({
    type: z.literal('JSON'),
    ...textOptions,
    enable_octal: formatFlag('Allow octal numbers'),
    allow_duplicate: formatFlag('Allow duplicate object keys'),
    strip_outer_array: formatFlag('Remove the outer array'),
    strip_null_values: formatFlag('Remove null values'),
    ignore_utf8_errors: formatFlag('Ignore UTF-8 errors'),
    multi_line: formatFlag('Allow records spanning multiple lines'),
  }),
  z.strictObject({
    type: z.literal('PARQUET'),
    ...commonOptions,
    snappy_compression: formatFlag('Use Snappy compression'),
    binary_as_text: formatFlag('Read binary values as text'),
    use_logical_type: formatFlag('Use Parquet logical types'),
    use_vectorized_scanner: formatFlag('Use the vectorized scanner'),
  }),
  z.strictObject({ type: z.literal('ORC'), ...commonOptions }),
]);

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
  file_format: fileFormat.nullable(),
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
