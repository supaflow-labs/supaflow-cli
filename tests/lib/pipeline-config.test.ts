import { describe, it, expect } from 'vitest';
import { pipelineConfigInput } from '../../src/lib/pipelineConfigInput.js';
import {
  createPipelineConfig,
  generateCapabilityAwareConfig,
  generateConfigJson,
  generateConfigReference,
  resolvePipelinePrefix,
  PIPELINE_DEFAULTS,
  validateKeylessObjectHandling,
} from '../../src/lib/pipeline-config.js';

describe('createPipelineConfig', () => {
  it('accepts every real default and distinguishes partial overrides from a full config', () => {
    expect(Object.keys(pipelineConfigInput.shape).sort()).toEqual(Object.keys(PIPELINE_DEFAULTS).sort());
    expect(pipelineConfigInput.parse(PIPELINE_DEFAULTS)).toEqual(PIPELINE_DEFAULTS);
    const patch = { source_config: { settings: [{ enabled: false }] }, load_optimization_mode: null };
    expect(pipelineConfigInput.parse(patch)).toEqual(patch);
  });

  it('returns defaults when no overrides provided', () => {
    const config = createPipelineConfig();
    expect(config.pipeline_type).toBe('REPLICATION');
    expect(config.ingestion_mode).toBe('HISTORICAL_PLUS_INCREMENTAL');
    expect(config.load_mode).toBe('MERGE');
    expect(config.schema_evolution_mode).toBe('ALLOW_ALL');
  });

  it('merges user overrides with defaults', () => {
    const config = createPipelineConfig({ load_mode: 'APPEND', ingestion_mode: 'HISTORICAL' });
    expect(config.load_mode).toBe('APPEND');
    expect(config.ingestion_mode).toBe('HISTORICAL');
    // Defaults preserved for unset fields
    expect(config.error_handling).toBe('MODERATE');
  });

  it('forces BLOCK_ALL schema evolution for ACTIVATION pipelines', () => {
    const config = createPipelineConfig({
      pipeline_type: 'ACTIVATION',
      schema_evolution_mode: 'ALLOW_ALL', // User tries to override
    });
    expect(config.pipeline_type).toBe('ACTIVATION');
    expect(config.schema_evolution_mode).toBe('BLOCK_ALL'); // Forced
  });

  it('allows ALLOW_ALL for REPLICATION pipelines', () => {
    const config = createPipelineConfig({ pipeline_type: 'REPLICATION' });
    expect(config.schema_evolution_mode).toBe('ALLOW_ALL');
  });

  it('includes all default keys', () => {
    const config = createPipelineConfig();
    for (const key of Object.keys(PIPELINE_DEFAULTS)) {
      expect(config).toHaveProperty(key);
    }
  });

  it('rejects unknown config fields', () => {
    expect(() => createPipelineConfig({ destinationSchemaPrefix: 'test' })).toThrow(
      'Unknown pipeline config field(s): destinationSchemaPrefix',
    );
  });

  it('rejects multiple unknown fields and lists all of them', () => {
    expect(() => createPipelineConfig({ foo: 1, bar: 2 })).toThrow(
      'Unknown pipeline config field(s): foo, bar',
    );
  });

  it('accepts valid override keys', () => {
    expect(() => createPipelineConfig({ pipeline_prefix: 'my_prefix', is_custom_prefix: true })).not.toThrow();
  });
});

describe('error file storage opt-in', () => {
  it('defaults to off and accepts explicit choices for either pipeline type', () => {
    expect(createPipelineConfig().upload_error_files_to_control_plane).toBe(false);
    for (const pipeline_type of ['REPLICATION', 'ACTIVATION']) {
      for (const enabled of [false, true]) {
        const config = createPipelineConfig({
          pipeline_type,
          upload_error_files_to_control_plane: enabled,
        });
        expect(config.upload_error_files_to_control_plane).toBe(enabled);
      }
    }
  });

  it('rejects malformed opt-ins before creating a pipeline', () => {
    for (const value of [null, 'true', 1]) {
      expect(() => createPipelineConfig({ upload_error_files_to_control_plane: value }))
        .toThrow('upload_error_files_to_control_plane');
    }
  });

  it('includes the setting in init config and explains its privacy impact', () => {
    const config = generateCapabilityAwareConfig(null, {
      error_handling: { supported_values: ['STRICT'], default_value: 'STRICT' },
      upload_error_files_to_control_plane: { supported: true, default_value: true },
    }, 'MYSQL');
    const generated = JSON.parse(generateConfigJson(config));
    expect(generated.upload_error_files_to_control_plane).toBe(false);
    generated.upload_error_files_to_control_plane = true;
    expect(createPipelineConfig(generated).upload_error_files_to_control_plane).toBe(true);
    const reference = generateConfigReference(config, null, null);
    expect(reference).toContain('upload_error_files_to_control_plane: false');
    expect(reference).toContain('files may contain customer data');
  });
});

describe('generateCapabilityAwareConfig', () => {
  it('resolves error_handling from a STRICT-only destination (e.g. Databricks)', () => {
    const config = generateCapabilityAwareConfig(
      null,
      { error_handling: { supported_values: ['STRICT'], default_value: 'STRICT' } },
      'MYSQL',
    );
    expect(config.error_handling).toBe('STRICT');
  });

  it('keeps the destination default when both error handling modes are supported', () => {
    const config = generateCapabilityAwareConfig(
      null,
      { error_handling: { supported_values: ['STRICT', 'MODERATE'], default_value: 'MODERATE' } },
      'MYSQL',
    );
    expect(config.error_handling).toBe('MODERATE');
  });

  it('keeps the static MODERATE default when the destination declares no error_handling capability', () => {
    const config = generateCapabilityAwareConfig(null, {}, 'MYSQL');
    expect(config.error_handling).toBe('MODERATE');
  });
});

describe('resolvePipelinePrefix', () => {
  it('defaults an empty non-custom prefix to the lowercased connector type', () => {
    // The bug: `create` without --config stored '' and persisted a null schema.
    const config = createPipelineConfig(); // pipeline_prefix '', is_custom_prefix false
    expect(resolvePipelinePrefix(config, 'SUCCESSFACTORS')).toBe('successfactors');
  });

  it('keeps an already-set non-custom prefix (e.g. from pipelines init)', () => {
    const config = createPipelineConfig({ pipeline_prefix: 'successfactors' });
    expect(resolvePipelinePrefix(config, 'SUCCESSFACTORS')).toBe('successfactors');
  });

  it('honors an explicit custom prefix verbatim', () => {
    const config = createPipelineConfig({ pipeline_prefix: 'hr_data', is_custom_prefix: true });
    expect(resolvePipelinePrefix(config, 'SUCCESSFACTORS')).toBe('hr_data');
  });

  it('preserves a deliberate empty (mirror) prefix when is_custom_prefix is true', () => {
    const config = createPipelineConfig({ pipeline_prefix: '', is_custom_prefix: true });
    expect(resolvePipelinePrefix(config, 'SUCCESSFACTORS')).toBe('');
  });

  it('uses the full local name after the group separator for customer defaults', () => {
    const type = 'COM_ACME__SERVICE__DESK';
    expect(generateCapabilityAwareConfig(null, null, type).pipeline_prefix).toBe('service__desk');
    expect(resolvePipelinePrefix(createPipelineConfig(), type)).toBe('service__desk');
  });

  it('lowercases the connector type for the default', () => {
    const config = createPipelineConfig();
    expect(resolvePipelinePrefix(config, 'SQL_SERVER')).toBe('sql_server');
  });
});


describe('keyless object policy', () => {
  it('explains duplicate rows and deferred resets in the generated reference', () => {
    const reference = generateConfigReference(createPipelineConfig(), null, null);
    expect(reference).toContain('keyless_object_handling: "UUID"');
    expect(reference).toContain('Every full refresh appends another full copy');
    expect(reference).toContain('identical source rows collapse into one');
    expect(reference).toContain('destination reset for affected objects on the next sync');
    expect(reference).toContain('Save does not start a sync');
  });
  it.each([undefined, null])('defaults %s to UUID', value => {
    expect(createPipelineConfig({keyless_object_handling: value}).keyless_object_handling).toBe('UUID');
  });
  it.each(['UUID', 'ROW_HASH'])('preserves %s in init and creation', policy => {
    const config = createPipelineConfig({keyless_object_handling: policy, load_mode: 'APPEND'});
    expect(JSON.parse(generateConfigJson(config)).keyless_object_handling).toBe(policy);
    expect(config.load_mode).toBe('APPEND');
  });
  it.each([true, false, 0, {}, [], '', 'APPEND', 'HASH_AND_MERGE'])('rejects %j', value => {
    expect(() => createPipelineConfig({keyless_object_handling: value})).toThrow('UUID or ROW_HASH');
  });
  it('rejects unsupported hash policy without changing supported UUID', () => {
    expect(() => validateKeylessObjectHandling('ROW_HASH', null)).toThrow('does not support');
    expect(validateKeylessObjectHandling('UUID', null)).toBe('UUID');
    expect(validateKeylessObjectHandling('ROW_HASH', {supports_row_hash_merge: {supported: true}})).toBe('ROW_HASH');
  });
});
