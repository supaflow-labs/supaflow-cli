import { Readable } from 'node:stream';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerMetricCommands } from '../src/commands/metrics.js';

// Exercise the command parser, review handler and JSON output with the same
// four table sizes as the Salesforce width trial. Use a synthetic RPC session.
const datasource = '12345678-1234-4123-8123-123456789012';
const counts = { account: 299, case: 65, lead: 175, opportunity: 305 };
const tables=Object.keys(counts);
const offers = Object.entries(counts).flatMap(([dataset, count]) =>
  Array.from({ length: count }, (_, i) => {
    const key = ['metric', 'sales', 'sf_' + dataset];
    return {
      path: [...key, String(i)],
      name:dataset+'_'+i, metric:{scope:dataset,value:dataset,date:null,unit:'count'},
    };
  }),
);
// Decisions are ordered independently. Some use the alternate population path.
const decisions = [
  ...offers
    .map((o, i) => ({
      path:o.path,
      decision: 'accepted',
      name: o.name,
    }))
    .reverse(),
  // The final page contains only decisions. It must still be reachable.
  ...Array.from({ length: 7 }, (_, i) => ({
    path: ['description', 'sales', 'sf_lead', 'field_' + i],
    decision: 'declined',
  })),
];
const definition = {
  name:'sales', format_version:2,binding:{datasource_id:datasource,catalog:'lake',schema:'sales'},source:{timezone:'UTC',currency:'home'},
  entities:Object.fromEntries(tables.map(t=>[t,{table:'sf_'+t,key:['id'],fields:{id:{column:'id',type:'id'}}}])),
  scopes:Object.fromEntries(tables.map(entity=>[entity,{entity,breakdowns:[],filters:[]}])),
  measures:Object.fromEntries(tables.map(entity=>[entity,{entity,op:'count'}])),
  metrics:Object.fromEntries(offers.map(o=>[o.name,o.metric])),
};
const running = '22222222-2222-4222-8222-222222222222';
const checks = offers.map(({name,metric:{scope:dataset}},i) => ({
  id: name, label:name, group:[dataset,[]], kind: 'metric', bytes: 100,
  status: i < 2 ? 'running' : 'missing', job_id: i < 2 ? running : null,
}));
const generation = { metric_offers: offers, declarations: { skipped: ['oversized'] } };
const current_review = { accepted: offers.map((o) => o.path) };
const history = [
  { revision_id: 'draft', status: 'draft', definition, provenance: { decisions } },
  {
    revision_id: 'gen',
    status: 'generated',
    definition,
    provenance: { generation, current_review },
  },
];

async function rpc(method: string, args: { p_checks?: string[]; p_job_id?: string }) {
  switch (method) {
    case 'model_authoring_access':
      return { data: { editor: true, owner: true, validate: true, actor: 'editor' } };
    case 'editable_models':
      return { data: { models: [{ model: 'sales', draft_id: 'draft', generation_id: 'gen' }] } };
    case 'get_semantic_model_revisions':
      return { data: history };
    case 'semantic_validation':
      if (args.p_checks) throw new Error('Unexpected job submission');
      return { data: { checks, revision_id: 'draft', ready: false, review_blocked: false, approval: 'plan' } };
    case 'query_results':
      if (args.p_job_id !== running) throw new Error('Unexpected job lookup');
      return { data: { job_id: running, status: 'running' } };
    default:
      throw new Error('Unexpected RPC: ' + method);
  }
}

vi.mock('../src/lib/middleware.js', () => ({
  withAuth: (handler: (ctx: object) => Promise<void>) => () =>
    handler({ workspaceId: 'workspace', supabase: { rpc } }),
}));

async function stdout(...args: string[]) {
  const program = new Command().exitOverride().option('--json');
  registerMetricCommands(program);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await program.parseAsync(['models', ...args, '--json'], { from: 'user' });
    expect(output).toHaveBeenCalledTimes(1);
    return output.mock.calls[0][0] as string;
  } finally {
    output.mockRestore();
  }
}

async function command(action: string, ...options: string[]) {
  return JSON.parse(await stdout(action, '--model', 'sales', '--datasource', datasource, ...options));
}

function read(page?: number, names?: string[], section = page === undefined ? undefined : 'review') {
  const args: string[] = [];
  if (section) args.push('--section', section);
  if (page !== undefined) args.push('--page', String(page));
  if (names) args.push('--names', JSON.stringify(names));
  return command('get', ...args);
}

async function reviewPages(action: string, ...args: string[]) {
  const pages = [await command(action, ...args)];
  expect(pages[0].next_cursor).toBeTruthy();
  while (pages.at(-1).next_cursor !== null) {
    expect(pages.length).toBeLessThan(10);
    pages.push(await command(action, ...args, '--preview-cursor', pages.at(-1).next_cursor));
  }
  return pages;
}

it('reviews a complete batch of CLI edits before offering approval', async () => {
  const changes = offers.slice(0, 200).map(({ name }) => ({
    section: 'metrics', name, patch: { description: 'Updated '.repeat(40) },
  }));
  const pages = await reviewPages('prepare-draft', '--changes', JSON.stringify(changes));
  const edited: string[] = [];
  for (const page of pages) {
    expect(page).toMatchObject({ editing_revision_id: 'draft', generation_id: 'gen', model: 'sales' });
    if (page.next_cursor !== null) expect(page).not.toHaveProperty('approval');
    for (const { section, value } of page.items) if (section === 'after.metrics') edited.push(value.name);
  }
  expect(edited).toEqual(changes.map(c => c.name));
  expect(pages.at(-1).approval).toMatch(/^[a-f0-9]{64}$/);
});

it('keeps oversized edits intact between ordinary CLI pages', async () => {
  const changes = offers.slice(0, 2).map(({ name }) => ({
    section: 'metrics', name, patch: { description: name + 'é'.repeat(33000) },
  }));
  const pages = await reviewPages('prepare-draft', '--changes', JSON.stringify(changes));
  const large = pages.filter(p => Buffer.byteLength(JSON.stringify(p)) > 65536);
  expect(large).toHaveLength(2);
  for (const page of large) expect(page.items).toHaveLength(1);
  expect(large.map(p => p.items[0].value.description)).toEqual(changes.map(c => c.patch.description));
  for (const page of pages.slice(0, -1)) expect(page).not.toHaveProperty('approval');
  expect(pages.at(-1).approval).toMatch(/^[a-f0-9]{64}$/);
});

it('pages the CLI validation estimate and finds every check sharing an active job', async () => {
  const pages = await reviewPages('validate', '--mode', 'all');
  expect(pages[0].approval).toMatch(/^[a-f0-9]{64}$/);
  expect(pages[0].status_counts).toMatchObject({ running: 2, missing: 842 });
  const ids = pages.flatMap(page => page.checks).map(check => check.id);
  expect(ids.sort()).toEqual(checks.map(c => c.id).sort());
  const poll = await command('validate', '--mode', 'poll', '--job-id', running);
  expect(poll.checks).toEqual(checks.slice(0, 2).map(({ bytes, ...c }) => ({ ...c, sql_bytes: bytes })));
  expect(poll).not.toHaveProperty('approval');
});

it('limits the text sent through stdin-based MCP pages and preserves other CLI formatting', async () => {
  const args = ['--model', 'sales', '--datasource', datasource];
  const text = await stdout('validate', ...args);
  const page = JSON.parse(text);
  expect(text).toBe(JSON.stringify(page, null, 2));
  const stdin = vi.spyOn(process, 'stdin', 'get').mockImplementation(() =>
    Readable.from([JSON.stringify({ model: 'sales', datasource })]) as typeof process.stdin);
  try {
    const compact = await stdout('validate', '--stdin');
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(compact)).toEqual(page);
    expect(await stdout('get', '--stdin')).toBe(await stdout('get', ...args));
  } finally {
    stdin.mockRestore();
  }
});

it.each([
  ['--job-id', running],
  ['--mode', 'all', '--job-id', running],
  ['--mode', 'poll', '--job-id', running, '--confirm'],
  ['--mode', 'poll', '--job-id', running, '--approval', 'a'.repeat(64)],
  ['--mode', 'poll', '--job-id', running, '--preview-cursor', 'cursor'],
  ['--preview-cursor', 'cursor', '--confirm'],
  ['--preview-cursor', 'cursor', '--approval', 'a'.repeat(64)],
].map(options => ({ options })))('rejects conflicting validation options $options', async ({ options }) => {
  await expect(command('validate', ...options)).rejects.toThrow('INVALID_REQUEST');
});

it('defaults to a compact revision summary and requires an explicit section for names', async () => {
  const summary = await read();
  expect(summary).toMatchObject({
    revision_id: 'draft', generation_id: 'gen', datasets_total: 4, relationships_total: 0,
    metrics_total: 844, skipped_total: 1,
  });
  for (const key of ['definition', 'review', 'decisions', 'metrics', 'metric_offers', 'catalog_ids'])
    expect(summary).not.toHaveProperty(key);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(2048);
  await expect(read(undefined, ['case'])).rejects.toThrow('INVALID_REQUEST');
  await expect(read(undefined, [])).rejects.toThrow('INVALID_REQUEST');
});

it('returns all 844 offers and saved decisions exactly once across CLI pages', async () => {
  expect(offers).toHaveLength(844);
  for (let page = 1; page <= 86; page++) {
    const result = await read(page);
    const start = (page - 1) * 10;
    expect(result.page).toBe(page);
    expect(result.next_page).toBe(page === 86 ? null : page + 1);
    expect(result.skipped).toEqual(['oversized']);
    expect(result.metric_offers_total).toBe(844);
    expect(result.decisions_total).toBe(851);
    expect(result.decisions).toHaveLength(Math.min(10, decisions.length - start));
    expect(result.decisions).toEqual(decisions.slice(start, start + 10));
    expect(result.metric_offers).toEqual(offers.slice(start, start + 10));
    expect(result.review.accepted).toEqual(current_review.accepted.slice(start, start + 10));
  }
});

it.each(['case', 'sf_case'])('filters by %s before paginating even the last page', async (name) => {
  const result = await read(7, [name]);
  const expected = offers.filter((o) => o.metric.scope === 'case').slice(60);
  expect(result.metric_offers_total).toBe(65);
  expect(result.decisions_total).toBe(65);
  expect(result.metric_offers).toEqual(expected);
  expect(result.review.accepted).toEqual(expected.map((o) => o.path));
  expect(result.decisions).toEqual(decisions.filter((d) => d.path[2] === 'sf_case').slice(60));
  expect(result.next_page).toBeNull();
});

it('reports all unmatched review names even alongside a valid alias', async () => {
  expect(await read(1, ['oversized'])).toMatchObject({
    skipped: ['oversized'], metric_offers_total: 0, decisions_total: 0, next_page: null,
  });
  await expect(read(1, ['missing'])).rejects.toThrow(/UNKNOWN_REVIEW_TABLE.*missing/);
  await expect(read(1, ['case', 'CASE', 'cas'])).rejects.toThrow(/UNKNOWN_REVIEW_TABLE.*CASE.*cas/);
  await expect(read(2, ['case'], 'datasets')).rejects.toThrow('INVALID_REQUEST');
});

it('filters metrics before paging and omits decision history from ordinary reads', async () => {
  const metrics = offers;
  const byName=(items:typeof offers)=>Object.fromEntries(items.map(o=>[o.name,o.metric]));
  const single = await read(1, [metrics[843].name], 'metrics');
  expect(single).toMatchObject({ metrics: byName([metrics[843]]), metrics_total: 1, page: 1, next_page: null });
  expect(single).not.toHaveProperty('decisions');
  expect(Buffer.byteLength(JSON.stringify(single))).toBeLessThan(2048);
  const names = metrics.slice(-11).map(m => m.name);
  expect(await read(1, names, 'metrics')).toMatchObject({
    metrics: byName(metrics.slice(-11, -1)), metrics_total: 11, next_page: 2,
  });
  expect(await read(2, names, 'metrics')).toMatchObject({
    metrics: byName(metrics.slice(-1)), metrics_total: 11, next_page: null,
  });
  expect(await read(85, undefined, 'metrics')).toMatchObject({
    metrics: byName(metrics.slice(-4)), metrics_total: 844, next_page: null,
  });
});
