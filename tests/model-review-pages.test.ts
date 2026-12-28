import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerMetricCommands } from '../src/commands/metrics.js';

// Exercise the command parser, review handler and JSON output with the same
// four table sizes as the Salesforce width trial. Use a synthetic RPC session.
const datasource = '12345678-1234-4123-8123-123456789012';
const counts = { account: 299, case: 65, lead: 175, opportunity: 305 };
const datasets = Object.keys(counts).map((name) => ({
  name,
  source: { datasource_id: datasource, catalog: 'lake', schema: 'sales', table: 'sf_' + name },
}));
const offers = Object.entries(counts).flatMap(([dataset, count]) =>
  Array.from({ length: count }, (_, i) => {
    const key = ['metric', 'sales', 'sf_' + dataset];
    return {
      path: [...key, String(i)],
      metric: { dataset, name: dataset + '_' + i },
      alternative: { path: [...key, 'all_' + i] },
    };
  }),
);
// Decisions are ordered independently. Some use the alternate population path.
const decisions = [
  ...offers
    .map((o, i) => ({
      path: i % 2 ? o.alternative.path : o.path,
      decision: 'accepted',
      name: o.metric.name,
    }))
    .reverse(),
  // The final page contains only decisions. It must still be reachable.
  ...Array.from({ length: 7 }, (_, i) => ({
    path: ['description', 'sales', 'sf_lead', 'field_' + i],
    decision: 'declined',
  })),
];
const definition = { name: 'sales', datasets, metrics: offers.map((o) => o.metric) };
const generation = { metric_offers: offers, declarations: { metric_limit: ['oversized'] } };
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

async function rpc(method: string) {
  switch (method) {
    case 'model_authoring_access':
      return { data: { editor: true, owner: true, actor: 'editor' } };
    case 'editable_models':
      return { data: { models: [{ model: 'sales', draft_id: 'draft', generation_id: 'gen' }] } };
    case 'get_semantic_model_revisions':
      return { data: history };
    default:
      throw new Error('Unexpected RPC: ' + method);
  }
}

vi.mock('../src/lib/middleware.js', () => ({
  withAuth: (handler: (ctx: object) => Promise<void>) => () =>
    handler({ workspaceId: 'workspace', supabase: { rpc } }),
}));

async function read(page: number, names?: string[], section = 'review') {
  const program = new Command().exitOverride().option('--json');
  registerMetricCommands(program);
  const args = ['models', 'get', '--model', 'sales', '--datasource', datasource, '--json'];
  args.push('--section', section, '--page', String(page));
  if (names) args.push('--names', JSON.stringify(names));
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await program.parseAsync(args, { from: 'user' });
    expect(output).toHaveBeenCalledTimes(1);
    return JSON.parse(output.mock.calls[0][0]);
  } finally {
    output.mockRestore();
  }
}

it('returns all 844 offers and saved decisions exactly once across CLI pages', async () => {
  expect(offers).toHaveLength(844);
  for (let page = 1; page <= 86; page++) {
    const result = await read(page);
    const start = (page - 1) * 10;
    expect(result.page).toBe(page);
    expect(result.next_page).toBe(page === 86 ? null : page + 1);
    expect(result.metric_limit).toEqual(['oversized']);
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
  const expected = offers.filter((o) => o.metric.dataset === 'case').slice(60);
  expect(result.metric_offers_total).toBe(65);
  expect(result.decisions_total).toBe(65);
  expect(result.metric_offers).toEqual(expected);
  expect(result.review.accepted).toEqual(expected.map((o) => o.path));
  expect(result.decisions).toEqual(decisions.filter((d) => d.path[2] === 'sf_case').slice(60));
  expect(result.next_page).toBeNull();
});

it('never broadens a missing table to every table or accepts a page on other sections', async () => {
  const result = await read(1, ['missing']);
  expect(result.metric_offers_total).toBe(0);
  expect(result.decisions_total).toBe(0);
  expect(result.metric_offers).toEqual([]);
  expect(result.decisions).toEqual([]);
  expect(result.review.accepted).toEqual([]);
  expect(result.next_page).toBeNull();
  await expect(read(2, ['case'], 'datasets')).rejects.toThrow('INVALID_REQUEST');
});
