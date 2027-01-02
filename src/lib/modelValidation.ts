// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
export type Field = { name: string; expression?: ModelExpression; canonical_type?: string; description?: string; exclude_samples?: boolean; precision?: number; scale?: number; dimension?: { is_time?: boolean } };
export type ModelExpression = { sql: string; nonportable_dialects?: { dialect: string; expression: string }[] };
export type Dataset = {
  name: string;
  source: { schema: string; table: string; catalog: string; datasource_id: string };
  description?: string;
  primary_key?: string[];
  unique_keys?: string[][];
  fields: Field[];
};
export type Definition = {
  graph?: import("./format2.js").Model;
  name: string;
  description?: string;
  format_version: number;
  datasets: Dataset[];
  metrics: { name: string; dates?: string[]; missing?: string[]; description?: string; dataset?: string; allowed_joins?: string[]; allowed_filters?: string[]; allowed_dimensions?: string[]; expression?: ModelExpression }[];
  relationships?: { name?: string; from: string; to: string; from_columns: string[]; to_columns: string[]; cardinality: string }[];
};


// Review paths use catalog.schema for warehouse tables. Neither identifier
// permits a dot. Lake paths keep their existing schema keys.
export function reviewSchema(source: { catalog: string; schema: string } | { catalog: string; name: string }) {
  const schema = 'schema' in source ? source.schema : source.name;
  return source.catalog === 'lake' ? schema : source.catalog + '.' + schema;
}

export const validWarehouseName = (name: string) => typeof name === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_ $-]*$/.test(name);
export const validLakeTableName = (name: string) => /^[a-zA-Z0-9_]+$/.test(name);
const tableId = (d: Dataset) => JSON.stringify([d.source?.catalog, d.source?.schema, d.source?.table]);

export function addsTables(before: Definition | undefined, after: Definition) {
  const existing = new Set(before?.datasets.map(tableId));
  return after.datasets.some(d => !existing.has(tableId(d)));
}

const integers = new Set(['SHORT', 'INT', 'LONG']);

export function joinTypeError(source: Dataset, target: Dataset, from: string[], to: string[]) {
  for (let i = 0; i < from.length; i++) {
    const name = from[i];
    const left = source.fields.find(f => f.name === name)?.canonical_type;
    const right = target.fields.find(f => f.name === to[i])?.canonical_type;
    // Older publications may lack type metadata. The worker always checks physical types.
    if (left && right && left !== right && !(integers.has(left) && integers.has(right))) {
      return `${source.name}.${name} (${left}) and ${target.name}.${to[i]} (${right}) have incompatible key types. Convert the column upstream.`;
    }
  }
}

export function structuralErrors(doc: Definition) {
  const errors: string[] = [];
  const byName = new Map(doc.datasets.map(d => [d.name, d]));
  if (byName.size !== doc.datasets.length) errors.push('Dataset aliases must be unique.');
  const has = (d: Dataset | undefined, cols: string[]) => !!d && !!cols.length && new Set(cols).size === cols.length
    && cols.every(name => d.fields.some(f => f.name === name));
  for (const dataset of doc.datasets) for (const columns of [dataset.primary_key, ...(dataset.unique_keys ?? [])]) {
    if (!columns) continue;
    const label = dataset.name + ' (' + columns.join(', ') + ')';
    if (!has(dataset, columns)) errors.push('Check the key columns for ' + label);
  }
  for (const link of doc.relationships ?? []) {
    const source = byName.get(link.from);
    const target = byName.get(link.to);
    if (link.cardinality !== 'ManyToOne' || link.from === link.to || !has(source, link.from_columns) || !has(target, link.to_columns)
        || link.from_columns.length !== link.to_columns.length || ![target?.primary_key, ...(target?.unique_keys ?? [])]
          .some(cols => JSON.stringify(cols) === JSON.stringify(link.to_columns))) {
      errors.push('Check the columns and lookup key for ' + (link.name || link.from + ' → ' + link.to));
    } else if (source && target) {
      const mismatch = joinTypeError(source, target, link.from_columns, link.to_columns);
      if (mismatch) errors.push(mismatch);
    }
  }
  return errors;
}

export function validateDefinition(model: Definition, datasource: string) {
  const checkNames = (items: { name?: string }[], what: string) => {
    if (!Array.isArray(items) || items.some(i => typeof i?.name !== 'string' || !i.name.trim()) ||
        new Set(items.map(i => i.name!.toLowerCase())).size !== items.length)
      throw new Error('Use a unique name for each ' + what + '.');
  };
  const names = (list: string[]) => Array.isArray(list) && list.every(s => typeof s === 'string' && !!s) &&
    new Set(list).size === list.length;
  checkNames(model.datasets, 'table');
  checkNames(model.metrics, 'metric');
  if (model.description !== undefined && typeof model.description !== 'string') throw new Error('Descriptions must be text.');
  if (new Set(model.datasets.map(tableId)).size !== model.datasets.length)
    throw new Error('Include each physical table only once.');
  const links = model.relationships === undefined ? [] : model.relationships;
  checkNames(links, 'relationship');
  for (const d of model.datasets) {
    if (d.source?.datasource_id !== datasource || typeof d.source.schema !== 'string' ||
        typeof d.source.table !== 'string' || !d.source.table) throw new Error('Use a table from this destination for ' + d.name + '.');
    if (d.source.catalog === 'lake') {
      if (!validLakeTableName(d.source.table)) throw new Error('Lake table names can contain only letters, numbers and underscores. Check ' + d.name + '.');
    } else if (![d.source.catalog, d.source.schema, d.source.table].every(validWarehouseName)
        || d.source.schema.toLowerCase() === 'information_schema') {
      throw new Error('Use a discovered catalog, schema and table for ' + d.name + '.');
    }
    checkNames(d.fields, 'column in ' + d.name);
    if (!d.fields.length || (d.primary_key !== undefined && !names(d.primary_key)) ||
        (d.unique_keys !== undefined && (!Array.isArray(d.unique_keys) || !d.unique_keys.every(names)))) throw new Error('Check fields and keys on ' + d.name + '.');
    if ([d, ...d.fields].some(v => v.description !== undefined && typeof v.description !== 'string')) throw new Error('Descriptions must be text.');
  }
  for (const l of links) if (!names(l.from_columns) || !names(l.to_columns)) throw new Error('Check the columns on ' + l.name + '.');
  const issue = structuralErrors(model)[0];
  if (issue) throw new Error(issue);
  for (const m of model.metrics) {
    const base = model.datasets.find(d => d.name === m.dataset);
    if (model.graph && Object.hasOwn(model.graph.metrics,m.name)) {
      if (!base) throw new Error('Check the scope for '+m.name);
      continue;
    }
    const { allowed_joins: joins = [], allowed_dimensions: dimensions = [], allowed_filters: filters = [] } = m;
    if (!base || typeof m.expression?.sql !== 'string' || !m.expression.sql.trim() || !names(joins) || !names(dimensions) || !names(filters))
      throw new Error('Check the base table, SQL and allowed fields for ' + m.name + '.');
    const targets = new Set([base.name]);
    for (const name of joins) {
      const link = links.find(l => l.name === name && l.from === base.name);
      if (!link) throw new Error('Update metric ' + m.name + ' before removing its relationship ' + name + '.');
      if (targets.has(link.to)) throw new Error('Check the allowed join ' + name + ' on ' + m.name + '.');
      targets.add(link.to);
    }
    if (filters.some(f => !dimensions.includes(f)) || dimensions.some(field => {
      const [name, column, extra] = field.split('.');
      return extra !== undefined || !targets.has(name) || !model.datasets.find(d => d.name === name)?.fields.some(f => f.name === column);
    })) throw new Error('Check allowed dimensions and filters on ' + m.name + '.');
  }
}

export function reviewedDefinition(doc: Definition, original: Definition, datasource: string,
  mode?: 'ossie-preview'): Definition {
  if (doc?.name !== original.name || doc.format_version !== 2) throw new Error('Keep the model name and format version unchanged.');
  const allowed = (obj: object, keys: string[], previous?: object) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Expected a mapping.');
    for (const name of Object.keys(obj)) {
      if (!keys.includes(name) && !(previous && Object.hasOwn(previous, name))) throw new Error('Unknown property “' + name + '”.');
    }
  };
  // YAML mapping order is immaterial, including inside dialect entries.
  const binding = (expr: Dataset['fields'][number]['expression']) => JSON.stringify(expr, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  // Existing direct bindings may carry the same ANSI expression on ordinary edits.
  const validateExpression = (expr: NonNullable<Dataset['fields'][number]['expression']>) => {
    allowed(expr, ['sql', 'nonportable_dialects']);
    const dialects = expr.nonportable_dialects;
    if (dialects !== undefined) {
      if (!Array.isArray(dialects) || dialects.length !== 1 || dialects[0]?.dialect !== 'ANSI_SQL' ||
          dialects[0].expression !== expr.sql) throw new Error('Conflicting expression dialects.');
      allowed(dialects[0], ['dialect', 'expression']);
    }
  };
  allowed(doc, ['graph', 'name', 'format_version', 'datasets', 'relationships', 'metrics', 'description'], original);
  validateDefinition(doc, datasource);
  const model: Definition = doc;
  const existing = new Map(original.datasets.map(d => [tableId(d), d]));
  for (const d of model.datasets) {
    const before = existing.get(tableId(d));
    allowed(d, ['name', 'source', 'description', 'fields', 'primary_key', 'unique_keys'], before);
    allowed(d.source, ['datasource_id', 'catalog', 'schema', 'table']);
    const fields = new Map(before?.fields.map(f => [f.name, f]));
    for (const f of d.fields) {
      const prev = fields.get(f.name);
      allowed(f, ['name', 'description', 'canonical_type', 'precision', 'scale', 'dimension', 'exclude_samples',
        'expression'], prev);
      if (f.expression !== undefined) validateExpression(f.expression);
      if (prev && mode !== 'ossie-preview' && binding(prev?.expression) !== binding(f.expression))
        throw new Error('Keep the field binding unchanged on ' + f.name + '.');
      if (prev?.exclude_samples && !f.exclude_samples) throw new Error('Keep sample exclusion on ' + f.name + '.');
      if (f.exclude_samples !== undefined && typeof f.exclude_samples !== 'boolean') throw new Error('Sample exclusion must be true or false.');
      if (f.dimension !== undefined) {
        allowed(f.dimension, ['is_time'], prev?.dimension);
        if (f.dimension.is_time !== undefined && typeof f.dimension.is_time !== 'boolean') throw new Error('Time dimension must be true or false.');
      }
    }
  }
  for (const r of model.relationships ?? []) allowed(r, ['name', 'from', 'to', 'from_columns', 'to_columns', 'cardinality'], original.relationships?.find(v => v.name === r.name));
  for (const m of model.metrics) {
    const before = original.metrics.find(v => v.name === m.name);
    allowed(m, ['dates','missing','name', 'dataset', 'description', 'expression', 'allowed_joins', 'allowed_dimensions', 'allowed_filters'], before);
    if (m.expression && mode !== 'ossie-preview') allowed(m.expression!, ['sql'], before?.expression);
    if (m.expression && (mode === 'ossie-preview' || m.expression.nonportable_dialects !== undefined)) validateExpression(m.expression!);
  }
  return model;
}
