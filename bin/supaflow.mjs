#!/usr/bin/env node
// npm may only warn about an engine mismatch. Check before loading the SDK,
// keeping stdout reserved for JSON-RPC even on an unsupported runtime.
if (Number(process.versions.node.split('.')[0]) < 20) {
  console.error('Supaflow requires Node.js 20 or newer.');
  process.exitCode = 1;
} else {
  await import('../dist/index.js');
}
