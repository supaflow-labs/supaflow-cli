/** Exercise unreleased public authoring wheels without modifying the npm bundle. */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
if (!process.argv[2])
  throw Error('Provide the directory containing the two local authoring wheels');
const wheels = resolve(process.argv[2]);
const output = join(root, 'node_modules/.cache/supaflow-preview');
mkdirSync(output, { recursive: true });
for (const part of ['bin', 'dist', 'package.json'])
  cpSync(join(root, part), join(output, part), { recursive: true });
const directory = join(output, 'dist/connectors');
const manifest = join(directory, 'toolchain.json');
const file = join(directory, 'requirements.txt');
const bundle = JSON.parse(readFileSync(manifest, 'utf8'));
const lines = readFileSync(file, 'utf8').split('\n');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
for (const name of ['testkit', 'toolchain']) {
  const prefix = 'supaflow_connector_' + name + '-';
  const candidates = readdirSync(wheels).filter(
    (entry) => entry.startsWith(prefix) && entry.endsWith('-py3-none-any.whl'),
  );
  if (candidates.length !== 1) throw Error('Provide one freshly built wheel for ' + name);
  const wheel = candidates[0];
  const version = wheel.slice(prefix.length).split('-')[0];
  const pin = 'supaflow-connector-' + name + '==';
  const index = lines.findIndex((line) => line.startsWith(pin));
  if (index < 0 || !/^    --hash=sha256:[a-f0-9]{64}$/.test(lines[index + 1]))
    throw Error('Expected a single reviewed wheel hash for ' + name);
  lines[index] = pin + version + ' \\';
  lines[index + 1] = '    --hash=sha256:' + hash(readFileSync(join(wheels, wheel)));
  bundle[name + 'Version'] = version;
}
const requirements = lines.join('\n');
bundle.requirementsSha256 = hash(requirements);
writeFileSync(file, requirements);
writeFileSync(manifest, JSON.stringify(bundle));
const result = spawnSync(
  process.execPath,
  [join(output, 'bin/supaflow.mjs'), ...process.argv.slice(3)],
  {
    stdio: 'inherit',
    env: { ...process.env, UV_FIND_LINKS: wheels },
  },
);
process.exitCode = result.status ?? 1;
