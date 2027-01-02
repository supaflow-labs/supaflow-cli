// Keep the standalone bundle independent of a sibling checkout at runtime.
import { readFileSync, writeFileSync } from 'node:fs';
const app = file => readFileSync(new URL('../../supaflow-app/src/' + file, import.meta.url), 'utf8');
// Use the Java export verbatim. The CLI also uses its own runtime schemas.
const backendTypes = new URL('../src/types/backendTypes.ts', import.meta.url);
const exportedTypes = app('types/backend/backendTypes.ts');
if (process.argv.includes('--check')) {
  if (readFileSync(backendTypes, 'utf8') !== exportedTypes) throw new Error('backendTypes.ts differs from the Java export');
} else writeFileSync(backendTypes, exportedTypes);
const review = app('components/catalog/review.ts');
const types = review.slice(review.indexOf('export type Field ='), review.indexOf('type Group =')).replace('"./format2"', '"./format2.js"');
const artifact = app('lib/transformationArtifactApi.ts');
const guard = artifact.slice(artifact.indexOf('const isSafeArtifactPath'), artifact.indexOf('const decodeArtifact'));
const download = artifact.slice(artifact.indexOf('export function downloadArtifact'), artifact.indexOf('export const artifactsWithClient'));
const format2 = app('components/catalog/format2.ts').replace("from './review'", "from './modelValidation.js'");
const operations = app('lib/api/publishedMetrics.ts').replace(/^import type .* from '@.*$/gm, '')
  .replaceAll("@/components/catalog/format2", "./format2.js")
  .replace("from './query.api'", "from './query.api.js'")
  .replace('const live: Revision =', 'const live: { is_current: boolean; status: string; model: string; version: number; revision_id: string; revision: string; definition: Definition; bindings_current: boolean | null } =');
const modelValidation = types + app('components/catalog/modelValidation.ts').replace(/^import type .*$/gm,'');
const modelAuthoring = app('lib/api/modelAuthoring.ts')
  .replace("import('../../components/catalog/fieldBinding')", "import('../ossie/fieldBinding.js')")
  .replace("import('../ossie/draft')", "import('../ossie/draft.js')")
  .replace("@/components/catalog/sampleWarnings", "../ossie/sampleWarnings.js")
  .replace("import('../ossie/interchange')", "import('../ossie/interchange.js')")
  .replace("from '../../components/catalog/modelValidation'", "from './modelValidation.js'")
  .replace("from '../../components/catalog/review'", "from './modelValidation.js'").replace(/^import type .* from '@.*$/gm, '')
  .replaceAll("@/components/catalog/format2", "./format2.js")
  .replace("from './query.api'", "from './query.api.js'");
const reader = app('lib/api/query.api.ts').slice(app('lib/api/query.api.ts').indexOf('export type QueryCommand'));
const pipelineInputs = {
  pipelineConfigInput: app('lib/api/pipelineConfigInput.ts'),
  pipelineFieldsInput: app('lib/api/pipelineFieldsInput.ts'),
};
for (const [name, body] of Object.entries({ ...pipelineInputs, format2, modelValidation, modelAuthoring, publishedMetrics: types + operations, 'query.api': guard + download.replace('export function', 'function') + reader })) {
  const target = new URL('../src/lib/' + name + '.ts', import.meta.url);
  const source = "// Generated from supaflow-app. Run node scripts/sync-metrics.mjs to refresh.\n" +
    (name === 'modelValidation' || name === 'format2' || name in pipelineInputs ? '' : "import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js';\n") + body;
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8') !== source) throw new Error(name + ' differs from the app');
  } else writeFileSync(target, source);
}

// Package the pinned adapter, schema and upstream notices together.
const ossie = {
  ...Object.fromEntries(['draft', 'catalog', 'interchange'].map(name => [name + '.ts', app('lib/ossie/' + name + '.ts')
    .replace("import type { DynamicSupabaseClient } from '@/lib/supabaseTypes'", "import type { SupabaseClient as DynamicSupabaseClient } from '@supabase/supabase-js'")
    .replace('@/components/catalog/format2', '../lib/format2.js')
    .replace('@/components/catalog/sampleWarnings', './sampleWarnings.js')
    .replace('@/components/catalog/fieldBinding', './fieldBinding.js')
    .replace('@/components/catalog/review', '../lib/modelValidation.js')
    .replace('@/components/catalog/modelValidation', '../lib/modelValidation.js')
    .replace('../api/modelAuthoring', '../lib/modelAuthoring.js')
    .replaceAll("from './interchange'", "from './interchange.js'")
    .replace("from './catalog'", "from './catalog.js'")])),
  'sampleWarnings.ts': app('components/catalog/sampleWarnings.ts').replace('./review', '../lib/modelValidation.js'),
  'fieldBinding.ts': app('components/catalog/fieldBinding.ts').replace('./review', '../lib/modelValidation.js').replace('@/types/backend/backendTypes', '../types/backendTypes.js'),
  'ossie-schema.json': app('lib/ossie/ossie-schema.json'),
  LICENSE: app('lib/ossie/LICENSE'),
  NOTICE: app('lib/ossie/NOTICE'),
};
for (const [name, body] of Object.entries(ossie)) {
  const target = new URL('../src/ossie/' + name, import.meta.url);
  const source = name.endsWith('.ts') ? '// Generated from supaflow-app by sync-metrics.mjs.\n' + body : body;
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8') !== source) throw new Error(name + ' differs from the app');
  } else writeFileSync(target, source);
}
