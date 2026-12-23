import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { withAuth } from '../lib/middleware.js';
import { printOutput, formatGetJson } from '../lib/output.js';
import { CliError, type ErrorCode } from '../lib/errors.js';
import { metricTools, queryFailure, runMetricTool, type MetricTool } from '../lib/publishedMetrics.js';

export function registerMetricCommands(program: Command) {
  const groups = new Map<string, Command>();
  for (const tool of Object.keys(metricTools) as MetricTool[]) {
    const [group, action] = tool.split('_');
    if (!groups.has(group)) groups.set(group, program.command(group).description('Published metrics and private Lake queries'));
    const spec = metricTools[tool];
    const command = groups.get(group)!.command(action).description(spec.description);
    for (const field of Object.keys(spec.inputSchema.shape)) {
      const flag = '--' + field.replaceAll('_', '-') + ' <value>';
      command.option(flag, ['dimensions','order_by','filters'].includes(field) ? 'JSON array' : field);
    }
    command.option('--stdin', 'Read the complete JSON argument object from stdin').action(withAuth(async ctx => {
      try {
        const options = command.opts();
        const input: Record<string, unknown> = {};
        if (options.stdin) {
          if (Object.keys(options).length !== 1) throw new Error('INVALID_REQUEST');
          Object.assign(input, JSON.parse(readFileSync(0, 'utf8')));
        } else {
          for (const [key, value] of Object.entries(options)) {
            const field = key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
            input[field] = ['dimensions','order_by','filters','limit','row_limit','page'].includes(field)
              ? JSON.parse(String(value)) : value;
          }
        }
        const result = await runMetricTool(ctx.supabase, ctx.workspaceId, tool, input);
        printOutput(formatGetJson(result));
      } catch (e) {
        const failure = queryFailure(e instanceof SyntaxError ? 'INVALID_REQUEST' : e);
        throw new CliError(failure.message, failure.code as ErrorCode);
      }
    }));
  }
}
