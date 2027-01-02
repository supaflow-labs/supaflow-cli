// Generated from supaflow-app by sync-metrics.mjs.
import { sampleWarnings } from './sampleWarnings.js';
import { isReservedColumn, physicalColumn } from './fieldBinding.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { parseDocument, stringify, visit } from 'yaml';
import type { Dataset, Definition, Field } from '../lib/modelValidation.js';
import { reviewedDefinition } from '../lib/modelValidation.js';
import schema from './ossie-schema.json';

// Server-side draft adapter. Only the fixed, reviewed schema is compiled.
// Callers must supply destination-visible catalog metadata, never YAML-supplied permissions.
type Metric = Definition['metrics'][number];
type Table = Pick<Dataset, 'source' | 'fields'>;
type Context = {
  datasource: string;
  tables: readonly Table[];
  existing?: Definition;
  // Suggestion eligibility only. An explicit scope is reviewed with the draft.
  eligible?: (table: Table, field: Field) => boolean;
  warehouse?: boolean;
};
type Extension = { vendor_name: string; data: Record<string, unknown> };
type Extra = { nonportable_extensions?: Extension[] };
type StoredExpression = NonNullable<Field['expression']>;
type Expression = Partial<StoredExpression>;
const simpleAggregate =
  /^(?:COUNT|SUM|AVG|MIN|MAX)\((?:DISTINCT +)?([A-Za-z_][A-Za-z_0-9]*)\.([A-Za-z_][A-Za-z_0-9]*)\)$/i;

function storedExpression(input: Expression): StoredExpression | undefined {
  const dialects = input.nonportable_dialects;
  if (!dialects) return input.sql ? { sql: input.sql } : undefined;
  if (input.sql || dialects.length !== 1 || dialects[0].dialect !== 'ANSI_SQL') return undefined;
  return { sql: dialects[0].expression, nonportable_dialects: dialects };
}

function exportedExpression(expr: StoredExpression): Expression {
  return expr.nonportable_dialects ? { nonportable_dialects: expr.nonportable_dialects } : expr;
}

type Document = Extra & {
  version: string;
  name: string;
  description?: string;
  datasets: (Extra &
    Pick<Dataset, 'name' | 'description' | 'primary_key' | 'unique_keys'> & {
      source: string | { kind: 'table'; identifier: string[] };
      fields?: (Extra &
        Pick<Field, 'name' | 'description' | 'dimension'> & {
          expression: Expression;
          datatype?: string;
        })[];
    })[];
  metrics?: (Extra & Pick<Metric, 'name' | 'description'> & { expression: Expression })[];
  relationships?: (Extra & NonNullable<Definition['relationships']>[number])[];
};
const validate = new AjvJsonSchemaValidator().getValidator(schema);
const vendor = 'Supaflow';
const version = schema.properties.version.const;
const types: Record<string, string> = {
  STRING: 'String',
  BOOLEAN: 'Boolean',
  LONG: 'Integer',
  INT: 'Integer',
  SHORT: 'Integer',
  BIGDECIMAL: 'Decimal',
  FLOAT: 'Float',
  DOUBLE: 'Float',
  LOCALDATE: 'Date',
  LOCALDATETIME: 'DateTime',
  INSTANT: 'DateTimeTz',
  JSON: 'Opaque',
  BINARY: 'Opaque',
  XML: 'Opaque',
};
const maxBytes = 8 * 1024 * 1024;
function requireSchema(doc: unknown, message?: string): asserts doc is Document {
  const result = validate(doc);
  if (!result.valid) throw new Error(message || result.errorMessage || 'Invalid Ossie document.');
}
function extension(data: Record<string, unknown>) {
  return { nonportable_extensions: [{ vendor_name: vendor, data }] };
}
function checkKeys(obj: object, keys: string[], path: string, errors: string[]) {
  for (const key of Object.keys(obj)) {
    if (keys.includes(key)) continue;
    const values: unknown = Reflect.get(obj, key);
    if (Array.isArray(values) && values.length && (key === 'metrics' || key === 'nonportable_extensions')) {
      values.forEach((v, i) => errors.push(path + '.' + key + '.' + (v?.name ?? v?.vendor_name ?? i)));
    } else errors.push(path + '.' + key);
  }
}
export class UnsupportedOssieItems extends Error {
  constructor(readonly paths: string[]) {
    super('Unsupported or ambiguous properties in ' + paths.join(', '));
  }
}
function stop(errors: string[]) {
  if (errors.length) throw new UnsupportedOssieItems(errors);
}

// OSSIE paths identify a target dataset. Only an unambiguous direct role can be represented.
export function ossiePaths(doc:Definition,metric:Metric) {
  const entity=metric.dataset!;
  const roles=doc.graph?.entities[entity]?.roles ?? {};
  const qualify=(path:string)=>{
    if (!path.includes('.')) return entity+'.'+path;
    const [name,field,...rest]=path.split('.');
    if (name===entity && !rest.length) return path;
    const role=roles[name];
    if (!role || rest.length || Object.values(roles).filter(r=>r.target===role.target).length!==1)
      throw new UnsupportedOssieItems(['metrics.'+metric.name+' (ambiguous or multi-step role)']);
    return role.target+'.'+field;
  };
  return {allowed_dimensions:metric.allowed_dimensions?.map(qualify),allowed_filters:metric.allowed_filters?.map(qualify)};
}

function conditionalMeasure(doc: Definition, name: string) {
  const value = doc.graph?.metrics[name]?.value;
  return typeof value === 'string' && doc.graph?.measures[value]?.when != null;
}

export function exportOssie(doc: Definition, datasource: string) {
  if (doc.graph && doc.graph.source.timezone !== 'UTC')
    stop(['source.timezone (Ossie cannot preserve a non-UTC calendar)']);
  stop(Object.entries(doc.graph?.entities ?? {}).flatMap(([entity, table]) =>
    Object.entries(table.roles ?? {}).filter(([, role]) => role.conversion?.length)
      .map(([name]) => 'entities.' + entity + '.roles.' + name + '.conversion (unsupported key conversion)')));
  stop(Object.entries(doc.graph?.entities ?? {}).filter(([, entity]) => entity.active != null)
    .map(([name]) => 'entities.' + name + '.active (unsupported population rule)'));
  const unsupported = doc.metrics.filter(m => conditionalMeasure(doc, m.name) || !m.expression?.sql ||
    [...m.allowed_dimensions ?? [],...m.allowed_filters ?? []].some(path => path.split('.').length > 2));
  stop(unsupported.map(m => 'metrics.'+m.name+' (multi-step path or unsupported calculation)'));
  // No passthrough of unknown persisted fields, including credentials or source IDs.
  reviewedDefinition(
    doc,
    { name: doc.name, format_version: 2, datasets: [], metrics: [] },
    datasource,
    'ossie-preview',
  );
  const errors: string[] = [];
  const datasets = doc.datasets.map(({ source, fields, ...d }) => ({
    ...d,
    source: { kind: 'table', identifier: [source.catalog, source.schema, source.table] },
    fields: fields.map(({ canonical_type, precision, scale, exclude_samples, ...field }) => {
      if (canonical_type !== undefined && !Object.hasOwn(types, canonical_type))
        errors.push(d.name + '.' + field.name + '.canonical_type');
      for (const [key, value] of Object.entries({ precision, scale })) {
        if (value !== undefined && !Number.isSafeInteger(value))
          errors.push(d.name + '.' + field.name + '.' + key);
      }
      if (!physicalColumn(field)) errors.push(d.name + '.' + field.name + '.expression');
      // The graph only stores logical types. Do not assert a physical JDBC type on reimport.
      if (doc.graph) canonical_type=undefined;
      const metadata = { canonical_type, precision, scale, exclude_samples };
      return {
        ...field,
        expression: exportedExpression(field.expression ?? { sql: field.name }),
        ...(canonical_type && { datatype: types[canonical_type] }),
        ...(Object.values(metadata).some((x) => x !== undefined) && extension(metadata)),
      };
    }),
  }));
  const metrics = doc.metrics.map(
    (m) => ({
      name:m.name, description:m.description,
      expression: exportedExpression(m.expression!),
      ...extension({ dataset:m.dataset, ...(doc.graph ? ossiePaths(doc,m) : {allowed_dimensions:m.allowed_dimensions, allowed_filters:m.allowed_filters}), allowed_joins:m.allowed_joins }),
    }),
  );
  stop(errors);
  const result = {
    version,
    name: doc.name,
    description: doc.description,
    datasets,
    relationships: doc.relationships,
    metrics,
  };
  const yaml = stringify(result, { lineWidth: 0, aliasDuplicateObjects: false });
  if (Buffer.byteLength(yaml) > maxBytes) throw new Error('Ossie export exceeds 8 MiB.');
  requireSchema(JSON.parse(JSON.stringify(result)));
  return {
    yaml,
    warning:
      'Other tools may ignore Supaflow breakdown, filter and join restrictions. Verify SQL compatibility before use.',
  };
}

function parse(text: string) {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Ossie import exceeds 8 MiB.');
  const parsed = parseDocument(text, { uniqueKeys: true, stringKeys: true });
  const issue = parsed.errors[0] || parsed.warnings[0];
  if (issue) {
    const line = issue.linePos?.[0]?.line;
    throw new Error('Invalid YAML' + (line ? ' at line ' + line : '') + '. Check indentation and duplicate keys.');
  }
  visit(parsed, {
    Alias() {
      throw new Error('YAML aliases are unsupported.');
    },
    Node(_, node, path) {
      if (path.length > 32 || node.tag || node.anchor)
        throw new Error('Use plain YAML without tags or anchors.');
    },
  });
  const input: unknown = parsed.toJS({ maxAliasCount: 0 });
  if (input && typeof input === 'object' && 'version' in input && input.version !== version)
    throw new Error('Unsupported Ossie version. Use version ' + version + '.');
  requireSchema(input, 'Invalid Ossie schema. Check the model name, datasets and field definitions.');
  return input;
}

function sourceParts(source: Document['datasets'][number]['source']) {
  return typeof source === 'string' ? source.split('.') : source.identifier;
}

function matchesSource(source: Dataset['source'], parts: string[]) {
  const path = [source.catalog, source.schema, source.table].slice(-parts.length);
  return parts.length === path.length && parts.every((name, i) => name === path[i]);
}

// Parse and validate once, before any catalog lookup. Only source names leave
// the parser for resolution. The conversion always uses the validated document.
export function prepareOssie(text: string) {
  const doc = parse(text);
  return {
    name: doc.name,
    sources: doc.datasets.map(d => sourceParts(d.source)),
    convert: (context: Context) => convert(doc, context),
  };
}

export function importOssie(text: string, context: Context) {
  return prepareOssie(text).convert(context);
}

function convert(doc: Document, context: Context) {
  const { existing, datasource } = context;
  const errors: string[] = [];
  const warnings: string[] = [];
  if (doc.metrics?.length) warnings.push('Metric SQL requires validation before use.');
  const proposed: { metric: string; dimensions: string[] }[] = [];
  function extra(item: Extra, path: string, keys: string[]) {
    const entries = item.nonportable_extensions ?? [];
    for (const e of entries)
      if (e.vendor_name !== vendor) errors.push(path + '.nonportable_extensions.' + e.vendor_name);
    if (entries.length !== 1 || entries[0].vendor_name !== vendor) {
      if (entries.length > 1) errors.push(path + '.nonportable_extensions');
      return {};
    }
    checkKeys(entries[0].data, keys, path, errors);
    return entries[0].data;
  }
  checkKeys(
    doc,
    ['version', 'name', 'description', 'datasets', 'relationships', 'metrics'],
    doc.name,
    errors,
  );
  if (existing && existing.name !== doc.name) errors.push(doc.name + '.name');
  const resolved = new Map<string, Table>();
  const physicalFields = new Map<string, Field>();
  const unsupported = new Set<string>();
  const datasets = doc.datasets.map((d): Dataset => {
    const path = 'datasets.' + d.name;
    checkKeys(d, ['name', 'description', 'source', 'primary_key', 'unique_keys', 'fields'], path, errors);
    const parts = sourceParts(d.source);
    const matches = context.tables.filter(
      ({ source }) => source.datasource_id === datasource && matchesSource(source, parts),
    );
    const table = matches.length === 1 ? matches[0] : undefined;
    if (!table) errors.push(path + '.source');
    else resolved.set(d.name, table);
    const prior = existing?.datasets.find((x) => x.name === d.name);
    if (
      prior &&
      table &&
      (['catalog', 'schema', 'table', 'datasource_id'] as const).some(
        (k) => prior.source[k] !== table.source[k],
      )
    )
      errors.push(path + '.source');
    if (!d.fields?.length) errors.push(path + '.fields');
    const sourceDataset = existing?.datasets.find(
      (x) =>
        table &&
        (['catalog', 'schema', 'table', 'datasource_id'] as const).every(
          (k) => x.source[k] === table.source[k],
        ),
    );
    const used = new Set<string>();
    const fields = (d.fields ?? []).map((f): Field => {
      const key = path + '.fields.' + f.name;
      checkKeys(
        f,
        ['name', 'description', 'dimension', 'datatype', 'expression', 'nonportable_extensions'],
        key,
        errors,
      );
      const expression = storedExpression(f.expression);
      const actual = expression && physicalColumn({ name: f.name, expression });
      const ref = d.name + '.' + f.name;
      if (
        !actual ||
        !/^[A-Za-z_][A-Za-z_0-9]*$/.test(f.name) ||
        isReservedColumn(actual)
      ) {
        errors.push(key + '.expression');
        unsupported.add(ref);
        return { name: f.name };
      }
      const columns = table?.fields.filter((c) => c.name.toLowerCase() === actual.toLowerCase());
      const physical = columns?.length === 1 && columns[0].name === actual ? columns[0] : undefined;
      if (
        (!physical && table) ||
        used.has(actual.toLowerCase()) ||
        table?.fields.some((c) => c.name.toLowerCase() === f.name.toLowerCase() && c.name !== actual)
      )
        errors.push(key + '.expression (' + actual + ')');
      used.add(actual.toLowerCase());
      if (physical) physicalFields.set(ref, physical);
      const settings = extra(f, key, [
        'canonical_type',
        'precision',
        'scale',
        'exclude_samples',
      ]) as Partial<Field>;
      const previous = prior?.fields.find((x) => x.name === f.name);
      if (previous && physicalColumn(previous) !== actual) errors.push(key + '.expression');
      const original = sourceDataset?.fields.find((x) => physicalColumn(x) === actual);
      if (Object.hasOwn(settings, 'canonical_type') && typeof settings.canonical_type !== 'string')
        errors.push(key + '.canonical_type');
      if (Object.hasOwn(settings, 'exclude_samples') && typeof settings.exclude_samples !== 'boolean')
        errors.push(key + '.exclude_samples');
      // Warehouse bindings require the physical type even when portable YAML omits datatype.
      const type = settings.canonical_type ?? (existing?.graph ? physical?.canonical_type : original?.canonical_type) ??
        physical?.canonical_type;
      if (
        (context.warehouse && physical && !physical.canonical_type) ||
        (type !== undefined &&
          (typeof type !== 'string' ||
            !Object.hasOwn(types, type) ||
            (physical?.canonical_type && type !== physical.canonical_type))) ||
        (f.datatype && (!type || types[type] !== f.datatype))
      )
        errors.push(key + '.datatype');
      for (const k of ['precision', 'scale'] as const) {
        if (Object.hasOwn(settings, k) && !Number.isSafeInteger(settings[k])) errors.push(key + '.' + k);
      }
      const excluded =
        original?.exclude_samples ||
        physical?.exclude_samples ||
        (settings.exclude_samples ?? original?.exclude_samples);
      if ((original?.exclude_samples || physical?.exclude_samples) && settings.exclude_samples !== true)
        warnings.push(key + ' kept sample exclusion');
      return {
        name: f.name,
        ...(expression && (expression.sql !== f.name || expression.nonportable_dialects) && { expression }),
        description: f.description,
        dimension: f.dimension,
        canonical_type: type,
        precision: settings.precision ?? original?.precision,
        scale: settings.scale ?? original?.scale,
        exclude_samples: excluded,
      };
    });
    return {
      name: d.name,
      description: d.description,
      source: table?.source as Dataset['source'],
      primary_key: d.primary_key,
      unique_keys: d.unique_keys,
      fields,
    };
  });
  const relationships = doc.relationships?.map((r) => {
    const key = 'relationships.' + r.name;
    checkKeys(r, ['name', 'from', 'to', 'from_columns', 'to_columns', 'cardinality'], key, errors);
    const cardinality = r.cardinality ?? 'ManyToOne';
    if (cardinality !== 'ManyToOne') errors.push(key + '.cardinality');
    return { ...r, cardinality };
  });
  const incomingNames = new Set(doc.metrics?.map(m => m.name));
  const removesMetric = existing?.metrics.some(m => !incomingNames.has(m.name));
  const metrics = (doc.metrics ?? []).map((m): Metric => {
    const key = 'metrics.' + m.name;
    checkKeys(m, ['name', 'expression', 'description', 'nonportable_extensions'], key, errors);
    const expression = storedExpression(m.expression);
    const aggregate = expression && simpleAggregate.exec(expression.sql);
    // Only promote the single, qualified aggregate form we can bind unambiguously.
    if (!expression || (expression.nonportable_dialects && !aggregate)) errors.push(key + '.expression');
    if (aggregate) {
      const input = aggregate[1] + '.' + aggregate[2];
      if (!physicalFields.has(input) && !unsupported.has(input)) errors.push(key + '.expression');
    }
    unsupported.forEach((ref) => {
      if (expression?.sql.replaceAll('"', '').includes(ref))
        errors.push(key + '.expression depends on ' + ref);
    });
    const settings = extra(m, key, [
      'dataset',
      'allowed_dimensions',
      'allowed_filters',
      'allowed_joins',
    ]) as Partial<Metric>;
    const old = existing?.metrics.find((v) => v.name === m.name);
    if (existing && conditionalMeasure(existing, m.name)) errors.push(key + ' (unsupported calculation)');
    const dataset =
      settings.dataset ??
      old?.dataset ??
      aggregate?.[1] ??
      (datasets.length === 1 ? datasets[0].name : undefined);
    if (aggregate && aggregate[1] !== dataset) errors.push(key + '.dataset');
    if (Object.hasOwn(settings, 'dataset') && typeof settings.dataset !== 'string')
      errors.push(key + '.dataset');
    if (!dataset || typeof dataset !== 'string' || (old && old.dataset !== dataset))
      errors.push(key + '.dataset');
    else if (!settings.dataset) warnings.push(key + ' uses ' + dataset + ' as its base. Review this choice.');
    const metric: Metric = {
      name: m.name,
      description: m.description,
      dataset,
      expression,
    };
    for (const prop of ['allowed_dimensions', 'allowed_filters', 'allowed_joins'] as const) {
      if (Object.hasOwn(settings, prop)) {
        const values = settings[prop];
        if (!Array.isArray(values) || values.some((v) => typeof v !== 'string'))
          errors.push(key + '.' + prop);
        else metric[prop] = values;
      } else if (old && Object.hasOwn(old, prop)) {
        metric[prop] = old[prop];
        warnings.push(key + '.' + prop + ' missing. Kept the existing setting.');
      }
    }
    if (old) {
      const added = (a?: string[], b?: string[]) => a?.some((v) => !b?.includes(v));
      if (
        added(metric.allowed_dimensions, old.allowed_dimensions) ||
        added(metric.allowed_filters, old.allowed_filters ?? old.allowed_dimensions) ||
        added(metric.allowed_joins, old.allowed_joins)
      )
        errors.push(key + '.permissions (import cannot expand access on an existing metric. Review wider breakdowns, filters or joins in a separate draft edit.)');
      for (const name of metric.allowed_joins ?? []) {
        const a = existing?.relationships?.find((r) => r.name === name);
        const b = relationships?.find((r) => r.name === name);
        if (
          !a ||
          !b ||
          a.from !== b.from ||
          a.to !== b.to ||
          JSON.stringify([a.from_columns, a.to_columns]) !== JSON.stringify([b.from_columns, b.to_columns])
        )
          errors.push(key + '.allowed_joins.' + name);
      }
    } else if (dataset && !metric.allowed_dimensions) {
      const table = resolved.get(dataset);
      const base = datasets.find((d) => d.name === dataset);
      const keys = new Set([
        ...(base?.primary_key ?? []),
        ...(relationships ?? []).filter(r => r.from === dataset).flatMap(r => r.from_columns),
      ]);
      const dimensions =
        base?.fields
          ?.filter((f) => {
            const source = physicalFields.get(dataset + '.' + f.name);
            return (
              table &&
              !keys.has(f.name) &&
              source &&
              !source.exclude_samples &&
              !f.exclude_samples &&
              context.eligible?.(table, source)
            );
          })
          .map((f) => dataset + '.' + f.name) ?? [];
      proposed.push({ metric: m.name, dimensions });
    }
    if (!old && (metric.allowed_dimensions?.length || metric.allowed_filters?.length || metric.allowed_joins?.length)) {
      // A rename can also change the formula. SQL text cannot establish identity.
      if (removesMetric)
        errors.push(key + '.permissions (review metric removals and new permissions in separate draft edits to avoid losing restrictions on a rename.)');
      warnings.push(key + ' requests new permissions. Review all breakdowns, filters and joins.');
    }
    return metric;
  });
  stop(errors);
  const definition: Definition = JSON.parse(
    JSON.stringify({
      format_version: 2,
      name: doc.name,
      description: doc.description,
      datasets,
      relationships,
      metrics,
    }),
  );
  const baseline = existing ?? { format_version: 2, name: doc.name, datasets: [], metrics: [] };
  const draft = reviewedDefinition(definition, baseline, datasource, 'ossie-preview');
  return { draft, warnings: [...warnings, ...sampleWarnings(draft)], proposed };
}
