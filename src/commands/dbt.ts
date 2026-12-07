import { formatTable } from '../lib/output.js';
import { readFile } from 'node:fs/promises';
import { stdin } from 'node:process';
import { Command, Option } from 'commander';
import {
  dbtInterfaces,
  dbtPositionals,
  dbtFlag,
  dbtOptionKind,
  dbtFieldDescriptions,
  dbtCommands,
} from '../lib/dbtOperations.js';
import { getBootstrapUrl } from '../lib/client.js';
import { withAuth, type AuthContext } from '../lib/middleware.js';
import { CliError, ErrorCode } from '../lib/errors.js';

export async function requestDbt(
  ctx: AuthContext,
  operation: string,
  input: Record<string, unknown>,
) {
  let response: Response;
  try {
    response = await fetch(new URL('/api/cli/dbt', getBootstrapUrl()), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.conn.bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ operation, input: { ...input, workspace_id: ctx.workspaceId } }),
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new CliError(
      'Could not reach the dbt API. Check job or project state before retrying a write.',
      ErrorCode.NETWORK_ERROR,
    );
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    const invalidInput = [400, 413, 422].includes(response.status);
    const message = typeof result?.error === 'string' ? result.error : 'Invalid dbt API response';
    if (response.status === 409) throw new CliError(`${message} (HTTP 409)`, ErrorCode.CONFLICT);
    throw new CliError(
      `${message} (HTTP ${response.status})`,
      invalidInput ? ErrorCode.INVALID_INPUT : ErrorCode.API_ERROR,
    );
  }
  return result;
}

async function readContent(file: string) {
  if (file !== '-') return readFile(file, 'utf8');
  stdin.setEncoding('utf8');
  const chunks: string[] = [];
  for await (const chunk of stdin) chunks.push(String(chunk));
  return chunks.join('');
}

const listColumns: Record<string, string[]> = {
  projects: ['id', 'name', 'state', 'target_namespace'],
  jobs: ['id', 'job_command', 'job_status', 'created_at', 'command_args'],
  files: ['path', 'size'],
  nodes: ['unique_id', 'status', 'failures', 'message'],
};

function displayValue(value: unknown): string {
  if (value == null) return '-';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function formatDbtResult(result: Record<string, unknown>): string {
  return Object.entries(result).map(([field, value]) => {
    if (field === 'preview' && value && typeof value === 'object' &&
        'columns' in value && Array.isArray(value.columns) &&
        'rows' in value && Array.isArray(value.rows)) {
      return formatTable(value.columns.map(String), value.rows.map(row => row.map(displayValue)));
    }
    if (field === 'warnings' && Array.isArray(value)) {
      return 'warnings  ' + (value.map(displayValue).join('\n') || '-');
    }
    const columns = listColumns[field];
    if (columns && Array.isArray(value)) {
      if (!value.length) return `No ${field}.`;
      const table = formatTable(columns.map(key => key.toUpperCase()), value.map(row =>
        columns.map(key => key === 'command_args' && row[key] && !Object.keys(row[key]).length ? '-' : displayValue(row[key]))));
      if (field === 'nodes' && result.command === 'compile') {
        const sql = value.filter(node => node.compiled_sql).map(node => node.unique_id + '\n' + node.compiled_sql);
        return [table, ...sql].join('\n\n');
      }
      return table;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return field + '\n' + formatTable(['FIELD', 'VALUE'], Object.entries(value)
        .map(([key, item]) => [key, displayValue(item)]));
    }
    return field + '  ' + displayValue(value);
  }).join('\n');
}

export function registerDbtCommands(program: Command) {
  const dbt = program.command('dbt').description('Author and verify dbt models');
  const groups = new Map<string, Command>();
  for (const spec of dbtInterfaces) {
    const [group, subcommand] = spec.command.split(' ');
    let parent = dbt;
    if (subcommand) {
      if (!groups.has(group)) {
        const child = dbt.command(group);
        groups.set(group, child);
      }
      parent = groups.get(group)!;
    }
    const cmd = parent.command(subcommand ?? group).description(spec.description);
    const positional = dbtPositionals(spec);
    for (const field of positional) cmd.argument(`<${field}>`);
    const fields = [...spec.required, ...spec.optional].filter(
      (field) => !positional.includes(field),
    );
    const optionKeys = new Map<string, string>();
    for (const field of fields) {
      const kind = dbtOptionKind(field);
      const flag = dbtFlag(field);
      const option = new Option(
        flag + (kind === 'boolean' ? '' : ' <value>'),
        dbtFieldDescriptions[field],
      ).makeOptionMandatory(spec.required.includes(field));
      if (kind === 'selectors')
        option.argParser((value, previous: string[] = []) => [...previous, value]);
      if (kind === 'integer')
        option.argParser((value) => {
          const number = Number(value);
          if (!value.trim() || !Number.isSafeInteger(number))
            throw new CliError(`${flag} requires an integer`, ErrorCode.INVALID_INPUT);
          return number;
        });
      if (kind === 'json')
        option.argParser((value) => {
          try {
            return JSON.parse(value);
          } catch {
            throw new CliError(`${flag} requires valid JSON`, ErrorCode.INVALID_INPUT);
          }
        });
      if (field === 'command') option.choices(dbtCommands);
      optionKeys.set(field, option.attributeName());
      cmd.addOption(option);
    }
    cmd.action(
      withAuth(async (ctx, ...args) => {
        const input: Record<string, unknown> = Object.fromEntries(
          positional.map((field, i) => [field, args[i]]),
        );
        for (const [field, key] of optionKeys) {
          const value = cmd.getOptionValue(key);
          if (value !== undefined)
            input[field] = field === 'content' ? await readContent(value) : value;
        }
        const result = await requestDbt(ctx, spec.tool, input);
        console.log(ctx.outputOptions.json ? JSON.stringify(result) : formatDbtResult(result));
      }),
    );
  }
}
