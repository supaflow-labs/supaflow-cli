import { requestDbt } from './dbt.js';
import { Command, Option } from 'commander';
import { withAuth, type AuthContext } from '../lib/middleware.js';
import {
  formatTable,
  formatListJson,
  formatGetJson,
  printOutput,
  truncateUuid,
} from '../lib/output.js';
import { isUuid } from '../lib/resolve.js';
import { CliError, ErrorCode } from '../lib/errors.js';
import { generateApiName } from '../lib/connector.js';
import { softDeleteEntity } from '../lib/client.js';
import { confirmDestructiveAction } from '../lib/confirmation.js';
import { fetchAllRowsByKey } from '../lib/supabase-pagination.js';

interface ProjectListRow extends Record<string, unknown> {
  id: string;
  name: string;
  api_name: string;
  type: string;
  state: string;
  warehouse_datasource_id: string | null;
  warehouse_name: string | null;
  warehouse_connector_name: string | null;
  pipeline_count: number | null;
  created_at: string;
}

export function registerProjectsCommands(program: Command): void {
  const projects = program.command('projects').description('Manage projects');

  projects
    .command('list')
    .description('List projects in workspace')
    .action(
      withAuth(async (ctx: AuthContext) => {
        const { supabase, workspaceId, outputOptions } = ctx;

        let rows: ProjectListRow[];
        try {
          rows = await fetchAllRowsByKey<ProjectListRow>(() =>
            supabase
              .from('projects_with_access')
              .select(
                'id, name, api_name, type, state, warehouse_datasource_id, warehouse_name, warehouse_connector_name, pipeline_count, created_at',
              )
              .eq('workspace_id', workspaceId)
              .neq('state', 'deleted'),
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new CliError(message, ErrorCode.API_ERROR);
        }
        rows.sort(
          (left, right) =>
            right.created_at.localeCompare(left.created_at) || left.id.localeCompare(right.id),
        );

        if (outputOptions.json) {
          printOutput(formatListJson(rows, rows.length, rows.length, 0));
        } else {
          if (rows.length === 0) {
            console.log('No projects found.');
            return;
          }
          const headers = ['ID', 'NAME', 'DESTINATION', 'TYPE', 'PIPELINES', 'STATE'];
          const tableRows = rows.map((p) => [
            truncateUuid(p.id),
            p.name,
            p.warehouse_name || '',
            p.type || '',
            String(p.pipeline_count ?? 0),
            p.state || '',
          ]);
          printOutput(formatTable(headers, tableRows));
        }
      }),
    );

  projects
    .command('create')
    .description('Create a new project')
    .requiredOption('--name <name>', 'Project name')
    .option('--target-namespace <name>', 'Target namespace for a scratch dbt project')
    .requiredOption('--destination <identifier>', 'Destination datasource ID or api_name')
    .addOption(
      new Option('--type <type>', 'Project type (pipeline|transformation)')
        .choices(['pipeline', 'transformation'])
        .default('pipeline'),
    )
    .action(
      withAuth(
        async (
          ctx: AuthContext,
          opts: { name: string; destination: string; type: string; targetNamespace?: string },
        ) => {
          const { supabase, workspaceId, outputOptions, conn } = ctx;

          if (opts.targetNamespace && opts.type !== 'transformation') {
            throw new CliError(
              'A target namespace requires a transformation project.',
              ErrorCode.INVALID_INPUT,
            );
          }
          // Resolve destination datasource
          let destQuery = supabase
            .from('datasources_with_access')
            .select('id, name')
            .eq('workspace_id', workspaceId);

          if (isUuid(opts.destination)) {
            destQuery = destQuery.eq('id', opts.destination);
          } else {
            destQuery = destQuery.eq('api_name', opts.destination);
          }

          const { data: dest, error: destError } = await destQuery.single();
          if (destError || !dest) {
            throw new CliError(
              `Destination datasource "${opts.destination}" not found.`,
              ErrorCode.NOT_FOUND,
            );
          }

          const apiName = generateApiName(opts.name);
          if (opts.type === 'transformation') {
            const result = await requestDbt(ctx, 'create_scratch', {
              target_namespace: opts.targetNamespace,
              name: opts.name,
              api_name: apiName,
              warehouse_datasource_id: dest.id,
            });
            printOutput(
              outputOptions.json
                ? formatGetJson({
                    id: result.projectId,
                    name: opts.name,
                    api_name: apiName,
                    init_job_id: result.initJobId,
                  })
                : `Project ${result.projectId} created. Initialization job: ${result.initJobId}`,
            );
            return;
          }
          const jwtPayload = JSON.parse(
            atob(conn.bearerToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
          );
          const userId = jwtPayload.user_id || jwtPayload.sub;

          const { data: project, error } = await supabase
            .from('projects')
            .insert({
              workspace_id: workspaceId,
              name: opts.name,
              api_name: apiName,
              type: opts.type,
              warehouse_datasource_id: dest.id,
              state: 'active',
              created_by: userId,
              updated_by: userId,
            })
            .select('id')
            .single();

          if (error) {
            throw new CliError(`Failed to create project: ${error.message}`, ErrorCode.API_ERROR);
          }

          if (outputOptions.json) {
            printOutput(formatGetJson({ id: project.id, name: opts.name, api_name: apiName }));
          } else {
            console.log(`Project "${opts.name}" created. ID: ${project.id}`);
          }
        },
      ),
    );

  projects
    .command('delete <identifier>')
    .description('Delete a project (soft delete)')
    .option('-y, --yes', 'Skip confirmation prompt')
    .action(
      withAuth(async (ctx: AuthContext, identifier: string, opts: { yes?: boolean }) => {
        const { supabase, workspaceId, outputOptions } = ctx;

        let query = supabase
          .from('projects_with_access')
          .select('id, name, api_name')
          .eq('workspace_id', workspaceId)
          .neq('state', 'deleted');
        query = isUuid(identifier) ? query.eq('id', identifier) : query.eq('api_name', identifier);

        const { data: project, error } = await query.limit(1).single();
        if (error || !project) {
          throw new CliError(`Project "${identifier}" not found.`, ErrorCode.NOT_FOUND);
        }

        const confirmed = await confirmDestructiveAction({
          yes: opts.yes,
          json: outputOptions.json,
          question: `Delete project "${project.name}" and its pipelines? This cannot be undone. [y/N] `,
          nonInteractiveMessage:
            'Refusing to delete a project without --yes in non-interactive mode.',
        });
        if (!confirmed) {
          console.log('Aborted.');
          return;
        }

        await softDeleteEntity(supabase, 'project', project.id);

        if (outputOptions.json) {
          printOutput(formatGetJson({ id: project.id, name: project.name, state: 'deleted' }));
        } else {
          console.log(`Project "${project.name}" deleted.`);
        }
      }),
    );
}
