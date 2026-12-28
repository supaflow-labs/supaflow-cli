import fs from 'node:fs';
import { Command } from 'commander';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withAuth, type AuthContext } from '../lib/middleware.js';
import {
  formatTable,
  formatListJson,
  formatGetJson,
  printOutput,
  truncateUuid,
  relativeTime,
} from '../lib/output.js';
import {
  readSchemaMappingFile,
  assertMappingSaveSuccess,
  schemaMappingFromRpcRow,
  type SchemaMapping,
} from '../lib/schema-file.js';
import { pipelineFieldNameIssue } from '../lib/pipelineFieldsInput.js';
import { resolveIdentifier, isUuid } from '../lib/resolve.js';
import { softDeleteEntity } from '../lib/client.js';
import { confirmDestructiveAction } from '../lib/confirmation.js';
import { CliError, ErrorCode } from '../lib/errors.js';
import {
  createPipelineConfig,
  validatePipelineOverrides,
  parseKeylessObjectHandling,
  validateKeylessObjectHandling,
  generateCapabilityAwareConfig,
  generateConfigJson,
  generateConfigReference,
  resolvePipelinePrefix,
} from '../lib/pipeline-config.js';
import { generateApiName } from '../lib/connector.js';
import {
  fetchAllMetadataMappings,
  savePipelineMetadataMappings,
} from '../lib/metadata-mappings.js';
import { fetchAllRowsByKey } from '../lib/supabase-pagination.js';
import {
  catalogRowAvailabilityMetadata,
  isSchemaObjectUnavailable,
  schemaMappingFromCatalogRow,
} from '../lib/schema-availability.js';

interface PipelineRow {
  pipeline_id: string;
  pipeline_name: string;
  pipeline_api_name: string;
  pipeline_state: string;
  pipeline_configs: unknown;
  pipeline_created_at: string;
  pipeline_updated_at: string;
  source_datasource_id: string | null;
  source_name: string | null;
  source_connector_name: string | null;
  destination_datasource_id: string | null;
  destination_name: string | null;
  destination_connector_name: string | null;
  project_id: string | null;
  project_name: string | null;
  last_sync_at: string | null;
  last_job_status: string | null;
  schedules: unknown;
}

const SORT_MAP: Record<string, string> = {
  id: 'pipeline_id',
  name: 'pipeline_name',
  state: 'pipeline_state',
  created_at: 'pipeline_created_at',
  updated_at: 'pipeline_updated_at',
  last_sync_at: 'last_sync_at',
};

function normalizePipeline(row: PipelineRow) {
  return {
    id: row.pipeline_id,
    name: row.pipeline_name,
    api_name: row.pipeline_api_name,
    state: row.pipeline_state,
    created_at: row.pipeline_created_at,
    updated_at: row.pipeline_updated_at,
    source: {
      datasource_id: row.source_datasource_id,
      name: row.source_name,
      connector_name: row.source_connector_name,
    },
    destination: {
      datasource_id: row.destination_datasource_id,
      name: row.destination_name,
      connector_name: row.destination_connector_name,
    },
    project: { id: row.project_id, name: row.project_name },
    last_sync_at: row.last_sync_at,
    last_job_status: row.last_job_status,
    schedules: row.schedules,
  };
}

// Full normalization including configs (for get/single pipeline)
function normalizePipelineFull(row: PipelineRow) {
  return {
    ...normalizePipeline(row),
    configs: row.pipeline_configs,
  };
}

export async function fetchDefaultPipelineObjectMappings(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  datasourceId: string,
): Promise<SchemaMapping[]> {
  const catalog = await fetchAllMetadataMappings(supabase, {
    pipelineId: null,
    datasourceId,
    includeFields: false,
    deletedObjectMode: 'EXCLUDE',
  });

  return catalog.map(schemaMappingFromCatalogRow);
}

async function validateObjectSelection(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  datasourceId: string,
  pipelineId: string | null,
  mappings: SchemaMapping[],
) {
  const selected = mappings.filter((item) => item.selected);
  if (!selected.length) return;

  // A single addition needs only one exact lookup. Validate a batch against
  // current catalog summaries before saving any of its chunks.
  const deletedObjectMode = pipelineId ? 'INCLUDE_SELECTED' : 'EXCLUDE';
  let rows: Record<string, unknown>[];
  if (selected.length === 1) {
    const { data, error } = await supabase.rpc('get_pipeline_object_fields', {
      p_pipeline_id: pipelineId,
      p_datasource_id: datasourceId,
      p_fully_qualified_source_object_name: selected[0].fully_qualified_name,
      p_deleted_object_mode: deletedObjectMode,
    });
    if (error || !Array.isArray(data)) {
      throw new CliError('Pipeline object lookup failed.', ErrorCode.API_ERROR);
    }
    rows = data;
  } else {
    rows = await fetchAllMetadataMappings(supabase, {
      pipelineId, datasourceId, includeFields: false, deletedObjectMode,
    });
  }
  const eligible = new Set(rows
    .filter((row) => !isSchemaObjectUnavailable(catalogRowAvailabilityMetadata(row))
      || (pipelineId && schemaMappingFromRpcRow(row).selected))
    .map((row) => row.fully_qualified_source_object_name));
  for (const item of selected) {
    if (!eligible.has(item.fully_qualified_name)) {
      throw new CliError(
        `Unknown or unavailable source object: ${item.fully_qualified_name}`,
        ErrorCode.INVALID_INPUT,
      );
    }
  }
  const issue = await pipelineFieldNameIssue(selected, rows, async (start, limit) => {
    const { data, error } = await supabase.rpc('get_pipeline_metadata_mappings_keyset', {
      p_pipeline_id: pipelineId,
      p_datasource_id: datasourceId,
      p_limit: limit,
      p_after_fully_qualified_name: start ? rows[start - 1].fully_qualified_source_object_name : null,
      p_include_fields: true,
      p_deleted_object_mode: deletedObjectMode,
    });
    if (error || !Array.isArray(data)) {
      throw new CliError('Pipeline field lookup failed.', ErrorCode.API_ERROR);
    }
    return data;
  });
  if (issue) throw new CliError(issue, ErrorCode.INVALID_INPUT);
}

interface SelectedSchemaRow extends Record<string, unknown> {
  id: string;
  source_fully_qualified_name: string;
}

export async function fetchSelectedPipelineMappings(
  supabase: Pick<SupabaseClient, 'from'>,
  pipelineId: string,
  withFields: boolean,
): Promise<Array<{ row: Record<string, unknown>; mapping: SchemaMapping }>> {
  const mappings = await fetchAllRowsByKey<SelectedSchemaRow>(
    () =>
      supabase
        .from('pipeline_metadata_mappings')
        .select('id, source_fully_qualified_name, selected_source_metadata, selection_origin')
        .eq('pipeline_id', pipelineId),
    { key: 'id' },
  );

  return mappings
    .map((row) => ({
      row,
      mapping: schemaMappingFromRpcRow(row, { withFields }),
    }))
    .filter((item) => item.mapping.selected)
    .sort(
      (left, right) =>
        left.mapping.fully_qualified_name.localeCompare(right.mapping.fully_qualified_name) ||
        String(left.row.id).localeCompare(String(right.row.id)),
    );
}

// Shared helper: resolve source, project, and destination datasource.
// Used by both `init` and `create` to guarantee same destination resolution.
const DS_CAPS_SELECT =
  'id, name, api_name, state, connector_type, connector_version_capabilities_config';

async function resolveSourceProjectDestination(
  supabase: AuthContext['supabase'],
  workspaceId: string,
  sourceIdentifier: string,
  projectIdentifier: string,
) {
  // Resolve source
  let srcQuery = supabase
    .from('datasources_with_access')
    .select(DS_CAPS_SELECT)
    .eq('workspace_id', workspaceId);
  srcQuery = isUuid(sourceIdentifier)
    ? srcQuery.eq('id', sourceIdentifier)
    : srcQuery.eq('api_name', sourceIdentifier);
  const { data: src, error: srcError } = await srcQuery.single();
  if (srcError || !src) {
    throw new CliError(`Source datasource "${sourceIdentifier}" not found.`, ErrorCode.NOT_FOUND);
  }

  // Resolve project
  let projQuery = supabase
    .from('projects')
    .select('id, name, api_name, warehouse_datasource_id')
    .eq('workspace_id', workspaceId)
    .neq('state', 'deleted');
  projQuery = isUuid(projectIdentifier)
    ? projQuery.eq('id', projectIdentifier)
    : projQuery.eq('api_name', projectIdentifier);
  const { data: proj, error: projError } = await projQuery.single();
  if (projError || !proj) {
    throw new CliError(`Project "${projectIdentifier}" not found.`, ErrorCode.NOT_FOUND);
  }

  // Resolve destination from project
  const destId = proj.warehouse_datasource_id;
  if (!destId) {
    throw new CliError(
      `Project "${proj.name}" has no destination datasource configured.`,
      ErrorCode.INVALID_INPUT,
    );
  }
  const { data: dest, error: destError } = await supabase
    .from('datasources_with_access')
    .select(DS_CAPS_SELECT)
    .eq('id', destId)
    .single();
  if (destError || !dest) {
    throw new CliError(
      `Project destination datasource not found (ID: ${destId}).`,
      ErrorCode.NOT_FOUND,
    );
  }

  return { src, proj, dest };
}

export function registerPipelinesCommands(program: Command): void {
  const pipelines = program.command('pipelines').description('Manage pipelines');

  // list
  pipelines
    .command('list')
    .description('List pipelines in the current workspace')
    .option('-l, --limit <n>', 'Maximum number of results', '25')
    .option(
      '-o, --offset <n>',
      'Offset into a fresh live result; concurrent updates can move rows between calls',
      '0',
    )
    .option('-s, --state <state>', 'Filter by pipeline state (e.g. active, inactive)')
    .option(
      '--sort <field>',
      'Sort field: id, name, state, created_at, updated_at, last_sync_at (use id with --after-id for cursor pagination)',
      'name',
    )
    .option('--order <dir>', 'Sort direction: asc, desc', 'asc')
    .option('--after-id <uuid>', 'Immutable pipeline ID cursor; forces ascending ID order')
    .action(
      withAuth(async (ctx: AuthContext, opts: unknown) => {
        const options = opts as {
          limit: string;
          offset: string;
          state?: string;
          sort: string;
          order: string;
          afterId?: string;
        };

        const limit = Math.min(parseInt(options.limit, 10) || 25, 200);
        const offset = parseInt(options.offset, 10) || 0;
        const cursorPagination = options.sort === 'id' || options.afterId !== undefined;
        if (options.afterId && !isUuid(options.afterId)) {
          throw new CliError('After ID must be a UUID.', ErrorCode.INVALID_INPUT);
        }
        if (cursorPagination && offset !== 0) {
          throw new CliError(
            'Use --after-id instead of --offset when sorting by ID.',
            ErrorCode.INVALID_INPUT,
          );
        }
        if (cursorPagination && options.order === 'desc') {
          throw new CliError('ID cursor pagination requires --order asc.', ErrorCode.INVALID_INPUT);
        }
        const sortField = cursorPagination
          ? 'pipeline_id'
          : (SORT_MAP[options.sort] ?? 'pipeline_name');
        const ascending = cursorPagination || options.order !== 'desc';

        let query = ctx.supabase
          .from('pipelines_and_datasources')
          .select('*', { count: 'exact' })
          .eq('workspace_id', ctx.workspaceId);

        if (options.state) {
          query = query.eq('pipeline_state', options.state);
        }

        if (cursorPagination) {
          if (options.afterId) query = query.gt('pipeline_id', options.afterId);
          query = query.order('pipeline_id', { ascending: true }).limit(limit);
        } else {
          query = query.order(sortField, { ascending }).order('pipeline_id', { ascending: true });
          query = query.range(offset, offset + limit - 1);
        }

        const { data, error, count } = await query;

        if (error) {
          throw new CliError(`Failed to list pipelines: ${error.message}`, ErrorCode.API_ERROR);
        }

        const rows = (data as PipelineRow[]) ?? [];
        const total = count ?? 0;

        if (ctx.outputOptions.json) {
          printOutput(formatListJson(rows.map(normalizePipeline), total, limit, offset));
          return;
        }

        if (rows.length === 0) {
          console.log('No pipelines found.');
          return;
        }

        const headers = ['ID', 'NAME', 'STATE', 'SOURCE', 'DESTINATION', 'LAST SYNC'];
        const tableRows = rows.map((row) => [
          truncateUuid(row.pipeline_id),
          row.pipeline_name ?? '-',
          row.pipeline_state ?? '-',
          row.source_connector_name ?? '-',
          row.destination_connector_name ?? '-',
          relativeTime(row.last_sync_at),
        ]);

        printOutput(formatTable(headers, tableRows));
        if (total > offset + rows.length) {
          console.log(
            `\nShowing ${offset + 1}-${offset + rows.length} of ${total}. Use --offset to page.`,
          );
        }
      }),
    );

  // get
  pipelines
    .command('get <identifier>')
    .description('Get details of a pipeline by UUID or api_name')
    .action(
      withAuth(async (ctx: AuthContext, identifier: unknown) => {
        const id = identifier as string;

        let query = ctx.supabase
          .from('pipelines_and_datasources')
          .select('*')
          .eq('workspace_id', ctx.workspaceId);

        if (isUuid(id)) {
          query = query.eq('pipeline_id', id);
        } else {
          query = query.eq('pipeline_api_name', id);
        }

        const { data, error } = await query.limit(1).single();

        if (error || !data) {
          throw new CliError(`Pipeline "${id}" not found.`, ErrorCode.NOT_FOUND);
        }

        const normalized = normalizePipelineFull(data as PipelineRow);

        if (ctx.outputOptions.json) {
          printOutput(formatGetJson(normalized));
          return;
        }

        const row = data as PipelineRow;
        console.log(`ID:          ${row.pipeline_id}`);
        console.log(`Name:        ${row.pipeline_name}`);
        console.log(`API Name:    ${row.pipeline_api_name}`);
        console.log(`State:       ${row.pipeline_state}`);
        console.log(`Source:      ${row.source_name ?? '-'} (${row.source_connector_name ?? '-'})`);
        console.log(
          `Destination: ${row.destination_name ?? '-'} (${row.destination_connector_name ?? '-'})`,
        );
        console.log(`Project:     ${row.project_name ?? '-'}`);
        console.log(`Last Sync:   ${relativeTime(row.last_sync_at)}`);
        console.log(`Last Job:    ${row.last_job_status ?? '-'}`);
        console.log(`Created:     ${relativeTime(row.pipeline_created_at)}`);
        console.log(`Updated:     ${relativeTime(row.pipeline_updated_at)}`);
      }),
    );

  // disable
  pipelines
    .command('disable <identifier>')
    .description('Disable a pipeline (set state to inactive)')
    .action(
      withAuth(async (ctx: AuthContext, identifier: unknown) => {
        const id = await resolveIdentifier(
          ctx.supabase,
          'pipelines_and_datasources',
          identifier as string,
          'pipeline_id',
          'pipeline_api_name',
          ctx.workspaceId,
        );

        // pipelines table has no workspace_id column; workspace scoping
        // was already enforced by resolveIdentifier on the view.
        // RLS on the base table enforces editor access.
        const { data: updatedPipeline, error } = await ctx.supabase
          .from('pipelines')
          .update({ state: 'inactive' })
          .eq('id', id)
          .select('id')
          .maybeSingle();

        if (error) {
          throw new CliError(`Failed to disable pipeline: ${error.message}`, ErrorCode.API_ERROR);
        }
        if (!updatedPipeline) {
          throw new CliError(
            'Failed to disable pipeline: no row was affected.',
            ErrorCode.API_ERROR,
          );
        }

        if (ctx.outputOptions.json) {
          printOutput(formatGetJson({ id, state: 'inactive' }));
        } else {
          console.log(`Pipeline ${truncateUuid(id)} disabled.`);
        }
      }),
    );

  // enable
  pipelines
    .command('enable <identifier>')
    .description('Enable a pipeline (set state to active)')
    .action(
      withAuth(async (ctx: AuthContext, identifier: unknown) => {
        const id = await resolveIdentifier(
          ctx.supabase,
          'pipelines_and_datasources',
          identifier as string,
          'pipeline_id',
          'pipeline_api_name',
          ctx.workspaceId,
        );

        // pipelines table has no workspace_id column; workspace scoping
        // was already enforced by resolveIdentifier on the view.
        const { data: updatedPipeline, error } = await ctx.supabase
          .from('pipelines')
          .update({ state: 'active' })
          .eq('id', id)
          .select('id')
          .maybeSingle();

        if (error) {
          throw new CliError(`Failed to enable pipeline: ${error.message}`, ErrorCode.API_ERROR);
        }
        if (!updatedPipeline) {
          throw new CliError(
            'Failed to enable pipeline: no row was affected.',
            ErrorCode.API_ERROR,
          );
        }

        if (ctx.outputOptions.json) {
          printOutput(formatGetJson({ id, state: 'active' }));
        } else {
          console.log(`Pipeline ${truncateUuid(id)} enabled.`);
        }
      }),
    );

  // delete
  pipelines
    .command('delete <identifier>')
    .description('Delete a pipeline (soft delete)')
    .option('-y, --yes', 'Skip confirmation prompt')
    .action(
      withAuth(async (ctx: AuthContext, identifier: unknown, opts: unknown) => {
        const options = opts as { yes?: boolean };

        const id = await resolveIdentifier(
          ctx.supabase,
          'pipelines_and_datasources',
          identifier as string,
          'pipeline_id',
          'pipeline_api_name',
          ctx.workspaceId,
        );

        const confirmed = await confirmDestructiveAction({
          yes: options.yes,
          json: ctx.outputOptions.json,
          question: `Delete pipeline ${truncateUuid(id)}? This cannot be undone. [y/N] `,
          nonInteractiveMessage:
            'Refusing to delete a pipeline without --yes in non-interactive mode.',
        });
        if (!confirmed) {
          console.log('Aborted.');
          return;
        }

        await softDeleteEntity(ctx.supabase, 'pipeline', id);

        if (ctx.outputOptions.json) {
          printOutput(formatGetJson({ id, state: 'deleted' }));
        } else {
          console.log(`Pipeline ${truncateUuid(id)} deleted.`);
        }
      }),
    );

  // init -- generate capability-aware pipeline config
  pipelines
    .command('init')
    .description(
      'Generate a pipeline config file based on source and project destination capabilities',
    )
    .requiredOption('--source <identifier>', 'Source datasource (ID or api_name)')
    .requiredOption(
      '--project <identifier>',
      'Project (ID or api_name; destination resolved from project)',
    )
    .option(
      '--output <file>',
      'Output file path (default: pipeline-config.json)',
      'pipeline-config.json',
    )
    .action(
      withAuth(
        async (ctx: AuthContext, opts: { source: string; project: string; output: string }) => {
          const { supabase, workspaceId, outputOptions } = ctx;

          // Resolve source, project, and destination (same path as create)
          const { src, dest, proj } = await resolveSourceProjectDestination(
            supabase,
            workspaceId,
            opts.source,
            opts.project,
          );

          const srcCaps = src.connector_version_capabilities_config || null;
          const destCaps = dest.connector_version_capabilities_config || null;

          // Generate capability-aware config
          const config = generateCapabilityAwareConfig(srcCaps, destCaps, src.connector_type);

          // Write valid JSON config file
          const configJson = generateConfigJson(config);
          fs.writeFileSync(opts.output, configJson, 'utf-8');

          // Write reference file with comments explaining each field
          const refPath = opts.output.endsWith('.json')
            ? opts.output.replace(/\.json$/, '-reference.txt')
            : `${opts.output}-reference.txt`;
          const reference = generateConfigReference(config, srcCaps, destCaps);
          fs.writeFileSync(refPath, reference, 'utf-8');

          if (outputOptions.json) {
            printOutput(
              formatGetJson({
                file: opts.output,
                reference: refPath,
                source: src.name,
                source_type: src.connector_type,
                destination: dest.name,
                project: proj.name,
                pipeline_prefix: config.pipeline_prefix,
                config,
              }),
            );
          } else {
            console.log(
              `Generated ${opts.output} for ${src.name} -> ${dest.name} (project: ${proj.name})`,
            );
            console.log(`Reference: ${refPath} (explains each field and valid options)`);
            console.log(`Default prefix: ${config.pipeline_prefix}`);
            console.log(
              `Edit the config, then: supaflow pipelines create --source ${src.api_name} --project ${proj.api_name} --config ${opts.output}`,
            );
          }
        },
      ),
    );

  // create
  pipelines
    .command('create')
    .description('Create a new pipeline')
    .requiredOption('--name <name>', 'Pipeline name')
    .requiredOption('--source <identifier>', 'Source datasource (ID or api_name)')
    .requiredOption(
      '--project <identifier>',
      'Project (ID or api_name; destination comes from project)',
    )
    .option('--config <file>', 'JSON file with pipeline config overrides')
    .option(
      '--objects <file>',
      'JSON file with object selections (default: select all available discovered objects)',
    )
    .option('--description <desc>', 'Pipeline description')
    .option('--confirm-schema-reuse', 'Allow the destination schema to be shared with a different connector type')
    .action(
      withAuth(
        async (
          ctx: AuthContext,
          opts: {
            name: string;
            source: string;
            project: string;
            config?: string;
            objects?: string;
            description?: string;
            confirmSchemaReuse?: boolean;
          },
        ) => {
          const { supabase, workspaceId, outputOptions, conn } = ctx;

          // 1-3. Resolve source, project, and destination (shared with init)
          const { src, proj, dest } = await resolveSourceProjectDestination(
            supabase,
            workspaceId,
            opts.source,
            opts.project,
          );

          if (src.state !== 'active') {
            throw new CliError(
              `Source datasource "${src.name}" is "${src.state}". Pipelines can only be created from active sources. Wait for the datasource to become active and run "supaflow datasources refresh ${src.api_name}" before creating the pipeline.`,
              ErrorCode.INVALID_INPUT,
            );
          }

          // 4. Get active pipeline version
          const { data: versionData, error: versionError } = await supabase.rpc(
            'get_active_pipeline_version',
          );
          if (versionError || !versionData || versionData.length === 0) {
            throw new CliError('No active pipeline version found.', ErrorCode.API_ERROR);
          }
          const versionId = (versionData as Array<{ id: string }>)[0].id;

          // 5. Build pipeline config (defaults + optional overrides from file)
          let configOverrides: Record<string, unknown> = {};
          if (opts.config) {
            if (!fs.existsSync(opts.config)) {
              throw new CliError(`Config file "${opts.config}" not found.`, ErrorCode.NOT_FOUND);
            }
            configOverrides = JSON.parse(fs.readFileSync(opts.config, 'utf-8')) as Record<
              string,
              unknown
            >;
          }
          const pipelineConfig = createPipelineConfig(configOverrides);
          validateKeylessObjectHandling(
            pipelineConfig.keyless_object_handling,
            dest.connector_version_capabilities_config || null,
          );

          // Validate the current source before reserving a prefix or creating a draft.
          const objectMappings = opts.objects
            ? readSchemaMappingFile(opts.objects)
            : await fetchDefaultPipelineObjectMappings(supabase, src.id);
          if (!objectMappings.length && !opts.objects) {
            throw new CliError(
              'No objects discovered in source. Run "supaflow datasources refresh <source>" first.',
              ErrorCode.INVALID_INPUT,
            );
          }
          const selectedObjectCount = objectMappings.filter((mapping) => mapping.selected).length;
          if (!selectedObjectCount) {
            throw new CliError(
              'No selectable objects were selected. Review the source catalog or provide --objects with at least one available object.',
              ErrorCode.INVALID_INPUT,
            );
          }
          if (opts.objects) await validateObjectSelection(supabase, src.id, null, objectMappings);

          // 6. Generate api_name and extract user ID from JWT
          const apiName = generateApiName(opts.name);
          const jwtPayload = JSON.parse(
            Buffer.from(
              conn.bearerToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'),
              'base64',
            ).toString('utf-8'),
          ) as { user_id?: string; sub?: string };
          const userId = jwtPayload.user_id || jwtPayload.sub;

          const prefix = resolvePipelinePrefix(pipelineConfig, src.connector_type);
          const { data: reservation, error: reservationError } = await supabase.rpc(
            'get_and_reserve_schema_prefix',
            {
              p_workspace_id: workspaceId,
              p_destination_id: dest.id,
              p_source_datasource_id: src.id,
              p_requested_prefix: prefix,
              p_previous_reservation_id: null,
              p_confirm_cross_type: opts.confirmSchemaReuse === true,
            },
          );
          if (reservationError) {
            throw new CliError(reservationError.message, ErrorCode.API_ERROR);
          }
          if (reservation?.requires_confirmation) {
            throw new CliError(
              `Destination schema "${reservation.prefix || '(default)'}" is already used by ${reservation.conflicting_connector_type}. Pass --confirm-schema-reuse after confirming this schema can be shared.`,
              ErrorCode.INVALID_INPUT,
            );
          }
          if (!reservation?.reservation_id) {
            throw new CliError('Could not reserve the destination schema.', ErrorCode.API_ERROR);
          }
          pipelineConfig.pipeline_prefix = reservation.prefix;

          // 7. Insert pipeline in DRAFT state
          if (!outputOptions.json) {
            process.stderr.write('Creating pipeline...\n');
          }

          let pipeline: { id: string };
          try {
            const { data, error } = await supabase
              .from('pipelines')
              .insert({
                project_id: proj.id,
                name: opts.name,
                api_name: apiName,
                description: opts.description || `${src.name} to ${dest.name}`,
                source_datasource_id: src.id,
                destination_datasource_id: dest.id,
                version_id: versionId,
                configs: pipelineConfig,
                state: 'draft',
                created_by: userId,
                updated_by: userId,
              })
              .select('id')
              .single();
            if (error || !data) {
              throw new CliError(
                `Failed to create pipeline: ${error?.message || 'not created'}`,
                ErrorCode.API_ERROR,
              );
            }
            pipeline = data;
          } finally {
            // The release RPC only removes reservations the save did not activate.
            try {
              const { error } = await supabase.rpc('release_reserved_schema_prefix', {
                p_reservation_id: reservation.reservation_id,
              });
              if (error) throw error;
            } catch {
              process.stderr.write('Could not release the destination schema reservation.\n');
            }
          }

          // Steps 8-9 can fail after the draft insert. Wrap in try/catch
          // to clean up the orphaned draft pipeline on any failure.
          try {
            // 8. Save the validated schema mappings
            if (!outputOptions.json) {
              process.stderr.write('Selecting objects...\n');
            }

            const mappingResult = await savePipelineMetadataMappings(
              supabase,
              pipeline.id,
              src.id,
              objectMappings,
            );

            // Block activation if any objects failed to save
            assertMappingSaveSuccess([mappingResult]);

            // 10. Activate pipeline (draft -> active)
            const { data: activatedPipeline, error: activateError } = await supabase
              .from('pipelines')
              .update({ state: 'active', updated_by: userId })
              .eq('id', pipeline.id)
              .select('id')
              .maybeSingle();

            if (activateError) {
              throw new CliError(
                `Failed to activate pipeline: ${activateError.message}`,
                ErrorCode.API_ERROR,
              );
            }
            if (!activatedPipeline) {
              throw new CliError(
                'Failed to activate pipeline: no row was affected.',
                ErrorCode.API_ERROR,
              );
            }
          } catch (err) {
            // Clean up the orphaned draft through the same recursive RPC as the UI.
            try {
              await softDeleteEntity(supabase, 'pipeline', pipeline.id);
            } catch {
              // Cleanup is best-effort; the original error is more important
            }
            throw err;
          }

          if (outputOptions.json) {
            printOutput(
              formatGetJson({
                id: pipeline.id,
                name: opts.name,
                api_name: apiName,
                source: src.name,
                destination: dest.name,
                project: proj.name,
                pipeline_prefix: pipelineConfig.pipeline_prefix,
                objects_selected: selectedObjectCount,
                state: 'active',
              }),
            );
          } else {
            console.log(`Pipeline "${opts.name}" created. ID: ${pipeline.id}`);
            console.log(`Objects selected: ${selectedObjectCount}`);
            console.log(`Trigger sync: supaflow pipelines sync ${apiName}`);
          }
        },
      ),
    );

  // edit
  pipelines
    .command('edit <identifier>')
    .description('Update pipeline configuration')
    .option('--config <file>', 'JSON file with config overrides')
    .option('--name <name>', 'Update pipeline name')
    .option('--description <desc>', 'Update pipeline description')
    .action(
      withAuth(
        async (
          ctx: AuthContext,
          identifier: string,
          opts: {
            config?: string;
            name?: string;
            description?: string;
          },
        ) => {
          const { supabase, workspaceId, outputOptions, conn } = ctx;

          // Find pipeline by UUID or api_name via the view
          let query = supabase
            .from('pipelines_and_datasources')
            .select(
              'pipeline_id, pipeline_name, pipeline_api_name, pipeline_state, pipeline_configs, destination_datasource_id, workspace_id',
            )
            .eq('workspace_id', workspaceId);

          if (isUuid(identifier)) {
            query = query.eq('pipeline_id', identifier);
          } else {
            query = query.eq('pipeline_api_name', identifier);
          }

          const { data, error } = await query.single();
          if (error || !data) {
            throw new CliError(`Pipeline "${identifier}" not found.`, ErrorCode.NOT_FOUND);
          }

          const pipelineId = data.pipeline_id;
          const currentConfigs = data.pipeline_configs as Record<string, unknown>;

          // Build update payload
          const jwtPayload = JSON.parse(
            Buffer.from(
              conn.bearerToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'),
              'base64',
            ).toString('utf-8'),
          ) as { user_id?: string; sub?: string };
          const userId = jwtPayload.user_id || jwtPayload.sub;

          const updateData: Record<string, unknown> = {
            updated_by: userId,
          };

          if (opts.name) {
            updateData.name = opts.name;
          }

          if (opts.description) {
            updateData.description = opts.description;
          }

          if (opts.config) {
            if (!fs.existsSync(opts.config)) {
              throw new CliError(`Config file "${opts.config}" not found.`, ErrorCode.NOT_FOUND);
            }
            const configOverrides = JSON.parse(fs.readFileSync(opts.config, 'utf-8')) as Record<
              string,
              unknown
            >;
            validatePipelineOverrides(configOverrides);
            // Shallow merge: preserve unchanged fields, apply overrides on top
            updateData.configs = { ...currentConfigs, ...configOverrides };
            if (Object.hasOwn(configOverrides, 'keyless_object_handling')) {
              const policy = parseKeylessObjectHandling(configOverrides.keyless_object_handling);
              if (policy === 'ROW_HASH') {
                const { data: destination, error: destinationError } = await supabase
                  .from('datasources_with_access')
                  .select('connector_version_capabilities_config')
                  .eq('workspace_id', workspaceId)
                  .eq('id', data.destination_datasource_id)
                  .single();
                if (destinationError || !destination) {
                  throw new CliError(
                    'Unable to verify destination row-hash merge support.',
                    ErrorCode.API_ERROR,
                  );
                }
                validateKeylessObjectHandling(policy, destination.connector_version_capabilities_config);
              }
              (updateData.configs as Record<string, unknown>).keyless_object_handling = policy;
            }
          }

          if (Object.keys(updateData).length === 1) {
            // Only updated_by set -- nothing substantive to change
            throw new CliError(
              'Nothing to update. Provide --config, --name, or --description.',
              ErrorCode.INVALID_INPUT,
            );
          }

          // pipelines table has no workspace_id column; RLS enforces access
          const { data: updatedPipeline, error: updateError } = await supabase
            .from('pipelines')
            .update(updateData)
            .eq('id', pipelineId)
            .select('id')
            .maybeSingle();

          if (updateError) {
            throw new CliError(
              `Failed to update pipeline: ${updateError.message}`,
              ErrorCode.API_ERROR,
            );
          }
          if (!updatedPipeline) {
            throw new CliError(
              'Failed to update pipeline: no row was affected.',
              ErrorCode.API_ERROR,
            );
          }

          const displayName = opts.name || data.pipeline_name;

          if (outputOptions.json) {
            printOutput(
              formatGetJson({
                id: pipelineId,
                name: displayName,
                api_name: data.pipeline_api_name,
                updated: Object.keys(updateData).filter((k) => k !== 'updated_by'),
              }),
            );
          } else {
            console.log(`Pipeline "${displayName}" updated.`);
          }
        },
      ),
    );

  // schema subcommand group
  const schema = pipelines.command('schema').description('Manage pipeline schema/object selection');

  schema
    .command('list <identifier>')
    .description(
      'List selected objects for a pipeline (JSON output is consumable by schema select --from)',
    )
    .option('--all', 'Include deselected objects available for selection')
    .option(
      '--with-fields',
      'Include per-object field selections in JSON output. The raw JSON remains consumable by pipelines create --objects and schema select --from.',
    )
    .action(
      withAuth(
        async (
          ctx: AuthContext,
          identifier: string,
          opts: { all?: boolean; withFields?: boolean },
        ) => {
          const { supabase, workspaceId, outputOptions } = ctx;

          // Resolve pipeline
          let query = supabase
            .from('pipelines_and_datasources')
            .select('pipeline_id, pipeline_name, source_datasource_id, workspace_id')
            .eq('workspace_id', workspaceId);

          query = isUuid(identifier)
            ? query.eq('pipeline_id', identifier)
            : query.eq('pipeline_api_name', identifier);

          const { data: pipeline, error } = await query.single();
          if (error || !pipeline) {
            throw new CliError(`Pipeline "${identifier}" not found.`, ErrorCode.NOT_FOUND);
          }

          const pipelineRow = pipeline as {
            pipeline_id: string;
            pipeline_name: string;
            source_datasource_id: string | null;
          };

          if (!pipelineRow.source_datasource_id) {
            throw new CliError(
              `Pipeline "${identifier}" does not have a source datasource.`,
              ErrorCode.INVALID_INPUT,
            );
          }

          const rows: Array<{
            row: Record<string, unknown>;
            mapping: ReturnType<typeof schemaMappingFromRpcRow>;
          }> = [];

          if (opts.all) {
            // --all is intentionally explicit: it scans every active catalog object plus
            // selected tombstones. Without --all, keep the request scoped to saved selections.
            let allMappings: Array<Record<string, unknown>>;
            try {
              allMappings = await fetchAllMetadataMappings(supabase, {
                pipelineId: pipelineRow.pipeline_id,
                datasourceId: pipelineRow.source_datasource_id,
                includeFields: opts.withFields === true,
                deletedObjectMode: 'INCLUDE_SELECTED',
                fullFieldsPageSize: 50,
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              throw new CliError(`Failed to fetch schema: ${message}`, ErrorCode.API_ERROR);
            }

            rows.push(
              ...allMappings
                .map((row) => ({
                  row,
                  mapping: schemaMappingFromRpcRow(row, { withFields: opts.withFields === true }),
                }))
                .filter(({ row, mapping }) =>
                  mapping.selected || !isSchemaObjectUnavailable(catalogRowAvailabilityMetadata(row))),
            );
          } else {
            try {
              rows.push(
                ...(await fetchSelectedPipelineMappings(
                  supabase,
                  pipelineRow.pipeline_id,
                  opts.withFields === true,
                )),
              );
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              throw new CliError(`Failed to fetch schema: ${message}`, ErrorCode.API_ERROR);
            }
          }

          if (outputOptions.json) {
            // Import-ready format: raw array consumable by `schema select --from`
            printOutput(
              JSON.stringify(
                rows.map((item) => item.mapping),
                null,
                2,
              ),
            );
          } else {
            if (rows.length === 0) {
              console.log(opts.all ? 'No objects found.' : 'No objects selected.');
              return;
            }
            const headers = ['OBJECT', 'ORIGIN'];
            const tableRows = rows.map((item) => [
              item.mapping.fully_qualified_name,
              (item.row.selection_origin as string) || '',
            ]);
            printOutput(formatTable(headers, tableRows));
          }
        },
      ),
    );

  schema
    .command('select <identifier>')
    .description('Update object selections for a pipeline')
    .requiredOption(
      '--from <file>',
      'JSON file with object selections (use output from schema list --json, optionally with --with-fields)',
    )
    .action(
      withAuth(async (ctx: AuthContext, identifier: string, opts: { from: string }) => {
        const { supabase, workspaceId, outputOptions } = ctx;

        // Resolve pipeline
        let query = supabase
          .from('pipelines_and_datasources')
          .select('pipeline_id, pipeline_name, source_datasource_id, workspace_id')
          .eq('workspace_id', workspaceId);

        query = isUuid(identifier)
          ? query.eq('pipeline_id', identifier)
          : query.eq('pipeline_api_name', identifier);

        const { data: pipeline, error } = await query.single();
        if (error || !pipeline) {
          throw new CliError(`Pipeline "${identifier}" not found.`, ErrorCode.NOT_FOUND);
        }

        const objectMappings = readSchemaMappingFile(opts.from);

        const pipelineRow = pipeline as {
          pipeline_id: string;
          pipeline_name: string;
          source_datasource_id: string;
        };

        await validateObjectSelection(
          supabase, pipelineRow.source_datasource_id, pipelineRow.pipeline_id, objectMappings,
        );
        const result = await savePipelineMetadataMappings(
          supabase,
          pipelineRow.pipeline_id,
          pipelineRow.source_datasource_id,
          objectMappings,
        );

        const saveResult = assertMappingSaveSuccess([result]);

        if (outputOptions.json) {
          printOutput(formatGetJson(saveResult));
        } else {
          console.log(`Schema selections updated for "${pipelineRow.pipeline_name}".`);
        }
      }),
    );

  schema
    .command('add <identifier> <object>')
    .description('Add a single object to a pipeline by name')
    .action(
      withAuth(async (ctx: AuthContext, identifier: string, objectName: string) => {
        const { supabase, workspaceId, outputOptions } = ctx;

        let query = supabase
          .from('pipelines_and_datasources')
          .select('pipeline_id, pipeline_name, source_datasource_id, workspace_id')
          .eq('workspace_id', workspaceId);

        query = isUuid(identifier)
          ? query.eq('pipeline_id', identifier)
          : query.eq('pipeline_api_name', identifier);

        const { data: pipeline, error } = await query.single();
        if (error || !pipeline) {
          throw new CliError(`Pipeline "${identifier}" not found.`, ErrorCode.NOT_FOUND);
        }

        const pipelineRow = pipeline as {
          pipeline_id: string;
          pipeline_name: string;
          source_datasource_id: string;
        };

        const mapping = [{ fully_qualified_name: objectName, selected: true, fields: null }];

        await validateObjectSelection(
          supabase, pipelineRow.source_datasource_id, pipelineRow.pipeline_id, mapping,
        );
        const result = await savePipelineMetadataMappings(
          supabase,
          pipelineRow.pipeline_id,
          pipelineRow.source_datasource_id,
          mapping,
        );

        const saveResult = assertMappingSaveSuccess([result]);

        if (outputOptions.json) {
          printOutput(formatGetJson({ object: objectName, ...saveResult }));
        } else {
          console.log(`Added "${objectName}" to pipeline "${pipelineRow.pipeline_name}".`);
        }
      }),
    );

  // sync
  pipelines
    .command('sync <identifier>')
    .description('Trigger a pipeline sync')
    .option('--full-resync', 'Reset cursors and re-sync all data from scratch')
    .option('--reset-target', 'Drop and recreate destination tables (use with --full-resync)')
    .action(
      withAuth(
        async (
          ctx: AuthContext,
          identifier: string,
          opts: { fullResync?: boolean; resetTarget?: boolean },
        ) => {
          const { supabase, workspaceId, outputOptions } = ctx;

          if (opts.resetTarget && !opts.fullResync) {
            throw new CliError(
              '--reset-target requires --full-resync. Use: supaflow pipelines sync <identifier> --full-resync --reset-target',
              ErrorCode.INVALID_INPUT,
            );
          }

          const pipelineId = await resolveIdentifier(
            supabase,
            'pipelines_and_datasources',
            identifier,
            'pipeline_id',
            'pipeline_api_name',
            workspaceId,
          );

          const { data, error } = await supabase.rpc('create_pipeline_run_job', {
            p_pipeline_id: pipelineId,
            p_job_type: 'pipeline_run',
            p_reset_target: opts.resetTarget ?? false,
            p_full_resync: opts.fullResync ?? false,
          });

          if (error) throw new CliError(error.message, ErrorCode.API_ERROR);

          const jobId = data as string;

          if (outputOptions.json) {
            printOutput(
              formatGetJson({ job_id: jobId, pipeline_id: pipelineId, status: 'queued' }),
            );
          } else {
            console.log(`Sync triggered for pipeline ${truncateUuid(pipelineId)}.`);
            console.log(`Job ID: ${jobId}`);
            console.log(`Track progress: supaflow jobs get ${jobId}`);
          }
        },
      ),
    );
}
