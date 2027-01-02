// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.
import type { Definition, Field } from './modelValidation.js';

type Metadata = { label?: string; description?: string };
type Column = Metadata & { column: string; type: 'id'|'decimal'|'text'|'timestamp'|'date'|'boolean'; exclude_samples?: boolean };
type Role = { target: string; from: string[]; to: string[]; cardinality: 'many_to_one'; conversion?: string[] };
type Entity = Metadata & { table: string; catalog?: string; schema?: string; fields: Record<string,Column>; key?: string[];
  unique?: string[][]; roles?: Record<string,Role>; active?: unknown };
type Calculation = string | { add: Calculation[] } | { divide: Calculation[] };
type Measure = { entity: string; op: string; sql?: string; fields?: string[]; field?: string; when?: unknown };
type Metric = Metadata & { scope: string; value: Calculation; date: string|null; dates?: string[]; extra_filters?: string[]; unit: string };
export type Model = {
  format_version: 2; name: string;
  binding: { datasource_id: string; catalog: string; schema: string; account?: string };
  source: { timezone: string; currency: string; connector?: string; template?: string; version?: number };
  entities: Record<string,Entity>;
  scopes: Record<string,{entity:string; breakdowns:string[]; filters:string[]}>;
  measures: Record<string,Measure>; metrics: Record<string,Metric>;
};

export function requireModel(value: unknown): Model {
  const doc = value as Model;
  if (doc?.format_version !== 2 || !doc.binding?.datasource_id || !doc.source?.timezone || !doc.source.currency ||
      [doc.entities, doc.scopes, doc.metrics, doc.measures].some(v => !v || Array.isArray(v) || typeof v !== 'object') ||
      Object.keys(doc).some(k => !['format_version','binding','source','name','entities','scopes','metrics','measures'].includes(k)))
    throw new Error('Use a Format 2 model with a destination, source, entities, scopes, measures and metrics.');
  for (const e of Object.values(doc.entities)) {
    if (Object.keys(e).some(k=>!['table','fields','key','unique','roles','active','catalog','schema','label','description'].includes(k)))
      throw new Error('Unknown entity property.');
    for (const role of Object.values(e.roles ?? {})) if (role.cardinality!=='many_to_one')
      throw new Error('Use a many_to_one relationship.');
  }
  return doc;
}

export function fieldAt(doc: Model, root: string, path: string) {
  const parts = path.split('.');
  const field = parts.pop()!;
  for (const role of parts) root = doc.entities[root]?.roles?.[role]?.target ?? '';
  return doc.entities[root]?.fields[field];
}

const canonical = {id:'STRING', text:'STRING', decimal:'BIGDECIMAL', date:'LOCALDATE', timestamp:'INSTANT', boolean:'BOOLEAN'};
export function metricView(doc: Model, name: string, metric: Metric) {
  const scope = doc.scopes[metric.scope];
  if (!scope) throw new Error('Unknown scope for ' + name);
  const dates = metric.date ? [metric.date, ...metric.dates ?? []] : [];
  const fields = Array.from(new Set([...scope.breakdowns, ...dates]));
  const filters = Array.from(new Set([...scope.filters, ...metric.extra_filters ?? [], ...dates]));
  const missing = new Set<string>();
  const references = new Set<string>();
  function visit(value: Calculation) {
    if (typeof value !== 'string') return ('add' in value ? value.add : value.divide).forEach(visit);
    const measure = doc.measures[value];
    if (!measure) throw new Error('Unknown measure for ' + name);
    if (['avg','avg_elapsed'].includes(measure.op)) missing.add(value + '_missing_count');
    for (const f of measure.fields ?? (measure.field ? [measure.field] : [])) references.add(f);
  }
  visit(metric.value);
  const bound = typeof metric.value==='string' ? doc.measures[metric.value] : undefined;
  const sql = bound?.op==='count' && !bound.when ? 'COUNT(*)' : bound?.sql;
  const joins = new Set<string>();
  for (const path of [...fields,...filters,...Array.from(references)]) {
    let entity = scope.entity;
    for (const role of path.split('.').slice(0,-1)) {
      joins.add(entity + '.' + role);
      entity = doc.entities[entity]?.roles?.[role]?.target ?? '';
    }
  }
  return {name, description:metric.description, dataset:scope.entity, allowed_dimensions:fields, allowed_filters:filters,
    allowed_joins:Array.from(joins), dates, missing:Array.from(missing), ...(sql ? {expression:{sql}} : {})};
}

// The editor indexes rows by display order. Keep the complete calculation graph
// alongside those rows, including measures shared by more than one metric.
export function editorView(value: unknown): Definition {
  const doc = requireModel(value);
  const datasets = Object.entries(doc.entities).map(([name,e]) => ({
    name, source:{datasource_id:doc.binding.datasource_id,catalog:e.catalog ?? doc.binding.catalog,
      schema:e.schema ?? doc.binding.schema,table:e.table}, description:e.description, primary_key:e.key, unique_keys:e.unique,
    fields:Object.entries(e.fields).map(([name,f]) => ({ name, canonical_type: canonical[f.type], description:f.description,
      exclude_samples:f.exclude_samples, ...(name !== f.column ? {expression:{sql:f.column}} : {}) }))
  }));
  const relationships = Object.entries(doc.entities).flatMap(([from,e]) => Object.entries(e.roles ?? {}).map(([role,r]) =>
    ({name:from+'.'+role,from,to:r.target,from_columns:r.from,to_columns:r.to,cardinality:'ManyToOne'})));
  return {name:doc.name, format_version:2, graph:doc, datasets, relationships,
    metrics:Object.entries(doc.metrics).map(([name,m]) => metricView(doc,name,m))};
}

// Keep in sync with the physical types accepted by the Format 2 SQL binder.
export function compatibleColumn(logical: Column['type'] | undefined, physical?: string | null) {
  if (!logical || !physical) return false;
  if (logical === 'id') return ['STRING','LONG','INT','SHORT','BIGDECIMAL','DOUBLE'].includes(physical);
  if (logical === 'decimal') return ['SHORT','INT','LONG','FLOAT','DOUBLE','BIGDECIMAL'].includes(physical);
  if (logical === 'timestamp') return physical === 'INSTANT' || physical === 'LOCALDATETIME';
  return canonical[logical] === physical;
}

function columnType(f: Field): Column['type'] {
  switch (f.canonical_type) {
    case 'BOOLEAN': return 'boolean';
    case 'LOCALDATE': return 'date';
    case 'INSTANT': case 'LOCALDATETIME': return 'timestamp';
    case 'SHORT': case 'INT': case 'LONG': case 'BIGDECIMAL': case 'FLOAT': case 'DOUBLE': return 'decimal';
    default: return 'text';
  }
}
export function modelDocument(view: Definition): Model {
  const original = view.graph;
  const source = view.datasets[0]?.source;
  const doc: Model = {format_version:2, name:view.name, source:original?.source ?? {timezone:'UTC',currency:'home'},
    binding:original?.binding ?? {datasource_id:source?.datasource_id,catalog:source?.catalog,schema:source?.schema},
    entities:{}, scopes:{...original?.scopes}, measures:{...original?.measures}, metrics:{}};
  doc.entities = Object.fromEntries(view.datasets.map(d => {
    const prior = original?.entities[d.name];
    const identifiers=new Set([...d.primary_key ?? [],...view.relationships?.filter(l=>l.from===d.name).flatMap(l=>l.from_columns) ?? []]);
    const e: Entity = {...prior, table:d.source.table, key:d.primary_key, unique:d.unique_keys, description:d.description,
      fields:Object.fromEntries(d.fields.map(f => {
        const old = prior?.fields[f.name];
        return [f.name,{...old,column:f.expression?.sql.replace(/^"|"$/g,'') ?? f.name,
          type:old?.type ?? (identifiers.has(f.name) ? 'id' : columnType(f)),
          description:f.description,exclude_samples:f.exclude_samples}];
      }))};
    if (prior?.schema || d.source.schema !== doc.binding.schema) e.schema=d.source.schema;
    if (prior?.catalog || d.source.catalog !== doc.binding.catalog) e.catalog=d.source.catalog;
    const links = view.relationships?.filter(l => l.from===d.name) ?? [];
    if (links.length || prior?.roles) e.roles=Object.fromEntries(links.map(l => {
      const role=l.name?.replace(d.name+'.','') ?? l.to;
      return [role,{...prior?.roles?.[role],target:l.to,from:l.from_columns,to:l.to_columns,cardinality:'many_to_one'}];
    }));
    return [d.name,e];
  }));
  doc.metrics=Object.fromEntries(view.metrics.map(m => {
    const old=original?.metrics[m.name];
    if (old && (!m.expression || typeof old.value==='string' && m.expression.sql===metricView(original!,m.name,old).expression?.sql))
      return [m.name,{...old,description:m.description}];
    if (!m.expression?.sql || !m.dataset) throw new Error('Supply a formula for '+m.name);
    let key=m.name;
    while (Object.hasOwn(doc.measures,key) || Object.hasOwn(doc.scopes,key)) key+='_custom';
    const entity=m.dataset;
    const relative=(path:string)=>{
      const [table,column]=path.split('.');
      if (!column) return path;
      if (table===entity) return column;
      const roles=Object.entries(doc.entities[entity].roles ?? {}).filter(([,r])=>r.target===table);
      if (roles.length!==1) throw new Error('Ambiguous relationship for '+m.name+' on '+table);
      return roles[0][0]+'.'+column;
    };
    const sql=m.expression.sql.replace(/'(?:[^']|'')*'|"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+"|(?:"([A-Za-z_]\w*)"|([A-Za-z_]\w*))\.(?:"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/g,
      (token,a,b,c,d)=>a===undefined && b===undefined ? token : '"'+relative((a??b)+'.'+(c??d))+'"');
    const fields=new Set<string>();
    for (const token of Array.from(sql.matchAll(/'(?:[^']|'')*'|"([^"]+)"|([A-Za-z_]\w*)/g))) {
      const path=token[1] ?? token[2];
      if (path && fieldAt(doc,entity,path)) fields.add(path);
    }
    const count=/^count\s*\(\s*\*\s*\)$/i.test(sql);
    doc.measures[key]=count ? {entity,op:'count'} : {entity,op:'expression',sql,fields:Array.from(fields)};
    if (!old) doc.scopes[key]={entity,breakdowns:(m.allowed_dimensions ?? []).map(relative),
      filters:(m.allowed_filters ?? m.allowed_dimensions ?? []).map(relative)};
    return [m.name,{date:null,scope:key,...old,value:key,description:m.description,unit:count?'count':'decimal'}];
  }));
  return JSON.parse(JSON.stringify(doc));
}
