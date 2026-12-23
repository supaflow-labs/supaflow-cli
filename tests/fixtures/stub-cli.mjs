import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';

const args = process.argv.slice(2);
// Detect the subcommand by content, not position: forwarded global flags
// (e.g. --supabase-url) may be prepended ahead of the `auth status` tokens.
if (args.includes('models') && args.includes('--capabilities')) {
  const role = process.env.SUPAFLOW_TEST_MODEL_ROLE ?? 'owner';
  console.log(JSON.stringify({ editor: role !== 'viewer', owner: role === 'owner', validate: role === 'owner' }));
  process.exit(0);
}
if ((args.includes('metric') && args.includes('query')) || (args.includes('models') && args.includes('--stdin'))) {
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const input = JSON.parse(body);
  if (args.includes('models') && args.includes('validate') && input.model === 'interrupted') {
    console.log(JSON.stringify({ interrupted: true, ready: false, error: 'VALIDATION_CHANGED', submitted: ['first'] }));
  } else {
    console.log(JSON.stringify({ input, argv: args }));
  }
  process.exit(0);
}
if (args.includes('auth') && args.includes('status')) {
  // Echo the forwarded context so the override-forwarding test can assert it.
  process.stdout.write(JSON.stringify({
    authenticated: true,
    method: process.env.SUPAFLOW_TEST_AUTH_METHOD ?? 'api_key',
    workspace_id: process.env.SUPAFLOW_WORKSPACE_ID ?? 'ws_test',
    workspace_name: 'Test',
    api_key_seen: process.env.SUPAFLOW_API_KEY ?? null,
    argv: args,
  }));
  process.exit(0);
}
if (args.includes('datasources') && (args.includes('list') || args.includes('get'))) {
  const rows = [null, 0, 13].map((count) => ({
    id: `source-${count}`,
    supported_source_object_count: count,
    total_source_object_count: count,
  }));
  process.stdout.write(JSON.stringify(args.includes('list')
    ? { data: rows, total: 3, limit: 25, offset: 0 }
    : rows[0]));
  process.exit(0);
}
if (args.includes('projects') && args.includes('list')) {
  console.log(JSON.stringify({ data: [{ id: 'project-1', warehouse_datasource_id: 'warehouse' }] }));
  process.exit(0);
}
if (args.includes('pipelines') && args.includes('init')) {
  console.log(JSON.stringify({ config: {} }));
  process.exit(0);
}
if (args.includes('datasources') && args.includes('catalog') && args.includes('--output')) {
  const rows = [
    { fully_qualified_name: 'public.gone', deleted: true },
    { fully_qualified_name: 'public.blocked', skipped_reason: 'UNSUPPORTED_TYPE' },
    { fully_qualified_name: 'public.fixable', skipped_reason: 'MISSING_CURSOR' },
    { fully_qualified_name: 'public.orders' },
  ];
  writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify(rows));
  console.log(JSON.stringify({ objects: rows.length }));
  process.exit(0);
}
if ((args[0] === 'docs' || args.includes('agent')) && process.env.SUPAFLOW_TEST_AGENT_LOG) {
  appendFileSync(process.env.SUPAFLOW_TEST_AGENT_LOG, JSON.stringify(args) + '\n');
  const container = args[args.indexOf('--name') + 1];
  if (args[0] === 'docs' || args.includes('upgrade')) {
    // Leave time for the test to cancel during a file write or container replacement.
    await new Promise((resolve) => setTimeout(resolve, 300));
    appendFileSync(process.env.SUPAFLOW_TEST_AGENT_LOG, '"finished"\n');
  }
  const running = {
    workspace_id: 'ws_test',
    container,
    container_status: 'running',
    volume: `${container}-data`,
    identity_volume_exists: true,
    identity_state: 'retained',
  };
  if (args.includes('status')) {
    if (container === 'disconnected') {
      process.stdout.write(JSON.stringify({
        ...running,
        agent_id: 'original',
        agent_registration_status: 'approved',
        connectivity_status: 'disconnected',
        last_heartbeat_at: '2026-12-01T00:00:00Z',
        can_receive_jobs: false,
        reason: 'Agent is disconnected.',
      }));
      process.exit(0);
    }
    const unused = ['west', 'east', 'raced'].includes(container);
    process.stdout.write(JSON.stringify({
      workspace_id: existsSync(process.env.SUPAFLOW_TEST_AGENT_LOG + '.switch') ? 'ws_other' : 'ws_test',
      container,
      container_status: 'missing',
      identity_volume_exists: !unused,
      identity_state: unused ? 'absent' : 'retained',
      agent_registration_status: unused ? 'not_checked' : 'approved',
    }));
    process.exit(0);
  }
  if (args.includes('start') && container === 'expired') {
    process.stdout.write(JSON.stringify({
      error: { code: 'API_ERROR', message: 'Agent recovery could not be verified' },
    }));
    process.exit(1);
  }
  if (args.includes('start') && container === 'retained') {
    process.stdout.write(JSON.stringify({
      ...running,
      mode: 'resumed_from_volume',
      agent_id: 'original',
      agent_registration_status: 'approved',
      approval_granted_by_request: false,
      connectivity_status: 'connected',
      last_heartbeat_at: '2026-12-17T00:00:00Z',
      can_receive_jobs: true,
      reason: null,
    }));
    process.exit(0);
  }
  if (args.includes('start') && args.includes('--enroll')) {
    if (!process.connected) throw new Error('Missing enrollment channel');
    const [decision] = await once(process, 'message');
    process.disconnect();
    appendFileSync(process.env.SUPAFLOW_TEST_AGENT_LOG, JSON.stringify(decision) + '\n');
    if (container === 'raced') {
      process.stdout.write(JSON.stringify({
        error: { code: 'CONFLICT', message: 'Enrollment target changed.' },
      }));
      process.exit(1);
    }
    const approved = args.includes('--approve');
    process.stdout.write(JSON.stringify({
      ...running,
      mode: 'enrolled',
      agent_id: 'new',
      agent_registration_status: approved ? 'approved' : 'pending_approval',
      approval_granted_by_request: approved,
      connectivity_status: 'connecting',
      last_heartbeat_at: null,
      can_receive_jobs: false,
      reason: approved ? 'Agent is connecting.' : 'Agent is awaiting approval.',
    }));
    process.exit(0);
  }
}
if (args.includes('agent') && args.includes('logs')) {
  // Raw-text tool: emit on BOTH streams so the stdio test can assert the
  // MCP wrapper does not drop stderr for json:false tools.
  process.stdout.write('stub-agent-stdout-line\n');
  process.stderr.write('stub-agent-stderr-line\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, argv: args }));
process.exit(0);
