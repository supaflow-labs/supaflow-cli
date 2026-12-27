import fs from 'node:fs';
import { CliError, ErrorCode } from './errors.js';

export interface EnvHeader {
  name: string | null;
  connector: string | null;
  api_name: string | null;
  description: string | null;
  role?: string;
}

export interface PropertyForEnv {
  name: string;
  label: string;
  required: boolean;
  defaultValue: unknown;
  enumValues: string[] | null;
  sensitive: boolean;
  hidden: boolean;
}

export interface PropertyGroup {
  name: string;
  properties: PropertyForEnv[];
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [index, line] of content.split('\n').entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const assignment = /^([\w.-]+)\s*=/.exec(trimmed);
    if (!assignment) {
      // A malformed line can contain part of a secret. Never echo it.
      throw new CliError(
        `Line ${index + 1} is not a valid KEY=value entry. For multiline values, use \${VAR}.`,
        ErrorCode.INVALID_INPUT,
      );
    }
    const [prefix, key] = assignment;
    result[key] = trimmed.slice(prefix.length).trim();
  }
  return result;
}

export function extractHeader(content: string): EnvHeader {
  let role: string | undefined;
  let name: string | null = null;
  let connector: string | null = null;
  let api_name: string | null = null;
  let description: string | null = null;
  let inHeader = true;
  for (const line of content.split('\n')) {
    if (!line.trim().startsWith('#')) inHeader = false;
    const nameMatch = line.match(/^#\s*Supaflow Datasource:\s*(.+)/);
    if (nameMatch) name = nameMatch[1].trim();
    const roleMatch = line.match(/^#\s*Role:\s*(.+)/);
    if (inHeader && roleMatch) role = roleMatch[1].trim();
    const connMatch = line.match(/^#\s*Connector:\s*(.+)/);
    if (connMatch) connector = connMatch[1].trim();
    const apiMatch = line.match(/^#\s*API Name:\s*(.+)/);
    if (apiMatch) api_name = apiMatch[1].trim();
    const descMatch = line.match(/^#\s*Description:\s*(.+)/);
    if (descMatch) description = descMatch[1].trim();
  }
  return { name, connector, api_name, description, ...(role ? { role } : {}) };
}

export function resolveEnvVars(values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    result[key] = resolveValue(value);
  }
  return result;
}

function resolveValue(value: string): string {
  // Replace $$ with a placeholder, resolve vars, then restore literal $
  const placeholder = '\x00DOLLAR\x00';
  let s = value.replace(/\$\$/g, placeholder);

  s = s.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
    const defaultIndex = expr.indexOf(':-');
    if (defaultIndex !== -1) {
      const varName = expr.slice(0, defaultIndex);
      const defaultVal = expr.slice(defaultIndex + 2);
      return process.env[varName] ?? defaultVal;
    }
    const envVal = process.env[expr];
    if (envVal === undefined) {
      throw new Error(
        `Environment variable ${expr} is not set. Set it or use \${${expr}:-default} syntax.`,
      );
    }
    return envVal;
  });

  return s.replace(new RegExp(placeholder, 'g'), '$');
}

export function writeEnvFile(
  filePath: string,
  dsName: string,
  connectorType: string,
  connectorDisplayName: string,
  groups: PropertyGroup[],
  role?: string,
): void {
  const lines: string[] = [];
  lines.push(`# Supaflow Datasource: ${dsName}`);
  lines.push(`# Connector: ${connectorType}`);
  if (role) lines.push(`# Role: ${role}`);
  // Generate default api_name and description; user can edit these
  const defaultApiName = dsName
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '');
  lines.push(`# API Name: ${defaultApiName}`);
  lines.push(`# Description: ${connectorDisplayName} datasource`);

  for (const group of groups) {
    lines.push('');
    lines.push(`# === ${group.name} ===`);
    lines.push('');
    for (const prop of group.properties) {
      const annotations: string[] = [];
      annotations.push(prop.required ? 'required' : 'optional');
      if (prop.sensitive) annotations.push('sensitive');
      if (prop.hidden) annotations.push('hidden');
      if (prop.defaultValue != null) annotations.push(`default: ${prop.defaultValue}`);
      if (prop.enumValues && prop.enumValues.length > 0) {
        annotations.push(`values: ${prop.enumValues.join('|')}`);
      }
      lines.push(`# ${prop.label} (${annotations.join(', ')})`);
      if (prop.sensitive) {
        lines.push(
          '# Single-line values only. For PEM keys or multiline JSON, use ${VAR}.',
          '# To encrypt a single-line value here, run: supaflow encrypt --file <this-file>',
        );
      }
      const defaultStr = prop.defaultValue != null ? String(prop.defaultValue) : '';
      lines.push(`${prop.name}=${defaultStr}`);
    }
  }

  lines.push('');
  fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
}
