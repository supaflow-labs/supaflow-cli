import { Command } from 'commander';
import { json } from 'node:stream/consumers';
import { withAuth } from '../lib/middleware.js';
import { printOutput, formatGetJson } from '../lib/output.js';
import { CliError, type ErrorCode } from '../lib/errors.js';
import { modelAccess, modelError, modelTools, runModelTool, type ModelTool } from '../lib/modelAuthoring.js';
import { metricTools, queryFailure, runMetricTool, type MetricTool } from '../lib/publishedMetrics.js';

export function registerMetricCommands(program: Command) {
  const groups = new Map<string, Command>();
  const tools = { ...modelTools, ...metricTools };
  for (const tool of Object.keys(tools) as (MetricTool | ModelTool)[]) {
    const authoring = Object.hasOwn(modelTools, tool);
    const [group, ...action] = tool.split('_');
    if (!groups.has(group))
      groups.set(
        group,
        program
          .command(group)
          .description(
            authoring ? 'Review and edit shared Catalog models' : 'Published metrics and private Lake queries',
          ),
      );
    const spec = tools[tool];
    const command = groups.get(group)!.command(action.join('-')).description(spec.description);
    if (tool === 'models_list') command.option('--capabilities', 'Show available authoring permissions');
    for (const field of Object.keys(spec.inputSchema.shape)) {
      const flag = '--' + field.replaceAll('_', '-') + (['archived', 'confirm'].includes(field) ? '' : ' <value>');
      command.option(
        flag,
        ['dimensions', 'order_by', 'filters', 'changes', 'decisions', 'names', 'reviewed_catalog_ids'].includes(
          field,
        )
          ? 'JSON array'
          : field,
      );
    }
    command.option('--stdin', 'Read the complete JSON argument object from stdin').action(
      withAuth(async (ctx) => {
        try {
          const options = command.opts();
          if (options.capabilities) {
            if (Object.keys(options).length !== 1) throw new Error('INVALID_REQUEST');
            const { editor, owner, validate } = await modelAccess(ctx.supabase, ctx.workspaceId);
            return printOutput(formatGetJson({ editor, owner, validate }));
          }
          const input: Record<string, unknown> = {};
          if (options.stdin) {
            if (Object.keys(options).length !== 1) throw new Error('INVALID_REQUEST');
            Object.assign(input, await json(process.stdin));
          } else {
            for (const [key, value] of Object.entries(options)) {
              const field = key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
              input[field] = [
                'dimensions',
                'order_by',
                'filters',
                'changes',
                'decisions',
                'names',
                'reviewed_catalog_ids',
                'limit',
                'row_limit',
                'page',
              ].includes(field)
                ? JSON.parse(String(value))
                : value;
            }
          }
          const result = authoring
            ? await runModelTool(ctx.supabase, ctx.workspaceId, tool as ModelTool, input)
            : await runMetricTool(ctx.supabase, ctx.workspaceId, tool as MetricTool, input);
          if (tool === 'models_get' && input.section === 'ossie' && !command.optsWithGlobals().json) {
            console.error(result.warning);
            process.stdout.write(String(result.yaml));
            return;
          }
          printOutput(formatGetJson(result));
        } catch (e) {
          if (authoring) {
            const message = modelError(e instanceof SyntaxError ? new Error('INVALID_REQUEST') : e);
            throw new CliError(
              message,
              (message === 'ACCESS_DENIED'
                ? 'FORBIDDEN'
                : /CHANGED|CONFLICT/.test(message)
                  ? 'CONFLICT'
                  : 'INVALID_INPUT') as ErrorCode,
            );
          }
          const failure = queryFailure(e instanceof SyntaxError ? 'INVALID_REQUEST' : e);
          throw new CliError(failure.message, failure.code as ErrorCode);
        }
      }),
    );
  }
}
