import { readFile } from 'node:fs/promises';
import { stdin } from 'node:process';
import { Command, Option } from 'commander';
import { withAuth, type AuthContext } from '../lib/middleware.js';
import { CliError, ErrorCode } from '../lib/errors.js';

export async function requestDbt(
  ctx: AuthContext,
  operation: string,
  input: Record<string, unknown>,
) {
  const origin = process.env.SUPAFLOW_APP_URL || 'https://app.supa-flow.io';
  const response = await fetch(new URL('/api/cli/dbt', origin), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ctx.conn.bearerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ operation, input: { ...input, workspace_id: ctx.workspaceId } }),
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  });
  const result = await response.json();
  if (!response.ok) throw new CliError(result.error || 'dbt request failed', ErrorCode.API_ERROR);
  return result;
}

export function registerDbtCommands(program: Command) {
  const dbt = program.command('dbt').description('Author and verify dbt models');
  const projects = dbt.command('projects');
  const files = dbt.command('files');
  const runs = dbt.command('run');
  type Inputs = Record<string, unknown>;
  function action<T extends unknown[]>(
    command: Command,
    operation: string,
    input: (...args: T) => Inputs | Promise<Inputs>,
  ) {
    command.action(
      withAuth(async (ctx, ...args) => {
        const result = await requestDbt(ctx, operation, await input(...(args as T)));
        console.log(JSON.stringify(result, null, ctx.outputOptions.json ? undefined : 2));
      }),
    );
  }
  action(
    projects.command('list').option('--limit <n>').option('--offset <n>'),
    'dbt_projects_list',
    (opts: { limit?: string; offset?: string }) => ({
      limit: opts.limit === undefined ? undefined : Number(opts.limit),
      offset: opts.offset === undefined ? undefined : Number(opts.offset),
    }),
  );
  action(projects.command('get <project>'), 'dbt_projects_get', (project_id) => ({ project_id }));
  action(files.command('list <project>'), 'dbt_files_list', (project_id) => ({ project_id }));
  action(files.command('get <project> <path>'), 'dbt_files_get', (project_id, path) => ({
    project_id,
    path,
  }));
  action(
    files
      .command('save <project> <path>')
      .requiredOption('--expected-revision <n>')
      .requiredOption('--file <file>', 'Read UTF-8 content from file, or - for stdin'),
    'dbt_files_save',
    async (project_id: string, path: string, opts: { file: string; expectedRevision: string }) => {
      let content: string;
      if (opts.file === '-') {
        stdin.setEncoding('utf8');
        const parts: string[] = [];
        for await (const chunk of stdin) parts.push(String(chunk));
        content = parts.join('');
      } else {
        content = await readFile(opts.file, 'utf8');
      }
      return { project_id, path, expected_revision: Number(opts.expectedRevision), content };
    },
  );
  action(
    dbt
      .command('execute <project>')
      .addOption(
        new Option('--command <command>')
          .choices(['compile', 'run', 'test', 'build'])
          .makeOptionMandatory(),
      )
      .option('--select <selectors...>')
      .option('--exclude <selectors...>'),
    'dbt_execute',
    (project_id: string, opts: { command: string; select?: string[]; exclude?: string[] }) => ({
      project_id,
      command: opts.command,
      select: opts.select,
      exclude: opts.exclude,
    }),
  );
  action(runs.command('results <job>'), 'dbt_run_results', (job_id) => ({ job_id }));
}
