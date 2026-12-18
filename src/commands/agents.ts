import { Command } from 'commander';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { SupabaseClient } from '@supabase/supabase-js';
import { withAuth } from '../lib/middleware.js';
import { checkKeyDependencies } from '../lib/agent-purge.js';
import { formatGetJson, formatTable, printOutput, relativeTime } from '../lib/output.js';
import { CliError, ErrorCode, handleError } from '../lib/errors.js';
import {
  buildPreflight,
  clearStoppedAgentSyncLock,
  containerEnvValue,
  containerIdentifier,
  createAgentDataVolume,
  defaultRunner,
  getContainerStatus,
  isNotFound,
  readVolumeIdentity,
  volumeExists,
  waitForContainerStartup,
  type ContainerDetails,
  type ExecRunner,
  type PreflightCheck,
  type VolumeIdentity,
} from '../lib/docker.js';

const DEFAULT_CONTAINER = 'supaflow-agent';
const DEFAULT_IMAGE = 'supaflow/supaflow-agent:latest';
const PRODUCTION_AGENT_API_URL = 'https://app.supa-flow.io';
const REGISTRATION_POLL_MS = 5000;

// Registration approval is independent of connectivity and of this command's actions.
function agentRegistrationStatus(lifecycle: string) {
  switch (lifecycle) {
    case 'active':
    case 'approved':
      return 'approved';
    case 'registered':
    case 'pending_approval':
      return 'pending_approval';
    case 'suspended':
    case 'terminated':
    case 'deactivated':
      return lifecycle;
    default:
      return 'unknown';
  }
}

type StartMode = 'already_running' | 'resumed' | 'resumed_from_volume' | 'enrolled';

interface AgentRow {
  agent_id: string;
  agent_identifier: string;
  tenant_id: string;
  lifecycle_status: string;
  connectivity_status: string | null;
  last_heartbeat_at: string | null;
  seconds_since_heartbeat: number | null;
}

// Local eligibility at the time of observation. Job assignment also depends
// on tenant policy and capacity. Use the server clock for heartbeat age.
function jobEligibility(container: ContainerDetails, row?: AgentRow) {
  const blocked = (reason: string) => ({ can_receive_jobs: false, reason });
  const unknown = { can_receive_jobs: null, reason: 'Job eligibility could not be verified.' };
  if (container.status !== 'running') return blocked('Agent container is not running.');
  if (!row) return unknown;
  switch (agentRegistrationStatus(row.lifecycle_status)) {
    case 'pending_approval':
      return blocked('Agent is awaiting approval.');
    case 'suspended':
    case 'terminated':
    case 'deactivated':
      return blocked(`Agent is ${row.lifecycle_status}.`);
    case 'approved':
      break;
    default:
      return unknown;
  }
  switch (row.connectivity_status) {
    case 'disconnected':
    case 'connecting':
    case 'lost':
    case 'stale':
      return blocked(`Agent is ${row.connectivity_status}.`);
    case 'connected':
    case 'idle':
      break;
    default:
      return unknown;
  }
  if (row.lifecycle_status !== 'active') return blocked('Agent is approved but not yet active.');
  const age = row.seconds_since_heartbeat;
  const heartbeat = Date.parse(row.last_heartbeat_at ?? '');
  const started = Date.parse(container.startedAt ?? '');
  if (age == null || !Number.isFinite(age) || age < 0 || !Number.isFinite(heartbeat) || !Number.isFinite(started)) {
    return unknown;
  }
  if (age >= 90 || heartbeat <= started) return blocked('No recent heartbeat for this container run.');
  return { can_receive_jobs: true, reason: null };
}

function printEligibility(result: ReturnType<typeof jobEligibility>) {
  const eligible = result.can_receive_jobs;
  console.log(`Can receive jobs: ${eligible === null ? 'unknown' : eligible ? 'yes' : 'no'}${result.reason ? '. ' + result.reason : ''}`);
}

function volumeNameFor(container: string): string {
  return `${container}-data`;
}

function validateContainerName(name: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw new CliError('Invalid agent container name.', ErrorCode.INVALID_INPUT);
  }
}

/**
 * Stable, unique identifier for a CLI-enrolled agent. Set explicitly as
 * RESOURCE_INSTANCE_ID so it survives container re-creation (the image's
 * hostname-derived fallback changes on every `docker run`, which would
 * register a brand-new agent instead of resuming the enrolled one). The
 * random tail keeps two hosts using the same --name from colliding.
 */
function newInstanceIdentifier(container: string): string {
  return `${container}-${randomBytes(3).toString('hex')}`;
}

function printChecks(checks: PreflightCheck[]): void {
  const symbol = { ok: 'ok', warn: 'WARN', fail: 'FAIL' } as const;
  const rows = checks.map((c) => [symbol[c.status], c.name, c.detail]);
  printOutput(formatTable(['', 'CHECK', 'DETAIL'], rows));
}

async function fetchAgentRow(supabase: SupabaseClient, identifier: string): Promise<AgentRow | null> {
  const { data, error } = await supabase
    .from('agent_monitoring')
    .select('agent_id, agent_identifier, tenant_id, lifecycle_status, connectivity_status, last_heartbeat_at, seconds_since_heartbeat')
    .eq('agent_identifier', identifier)
    .maybeSingle();
  if (error) throw error;
  return (data as AgentRow | null) ?? null;
}

type Registration = {
  status: 'not_checked' | 'not_visible' | 'unknown' | 'registered' | 'deactivated';
  row?: AgentRow;
};

type RetainedIdentity = Extract<VolumeIdentity, { kind: 'identity' }>;

function matchesIdentity(row: AgentRow, identifier: string, identity: RetainedIdentity | null) {
  if (!row.agent_id || row.agent_identifier !== identifier) return false;
  if (!identity) return true;
  return row.tenant_id === identity.tenantId && (!identity.agentId || row.agent_id === identity.agentId);
}

async function readRegistration(
  supabase: SupabaseClient,
  containerId: string | null,
  identity: VolumeIdentity | null,
): Promise<Registration> {
  const persisted = identity?.kind === 'identity' ? identity : null;
  if (containerId && persisted && containerId !== persisted.instanceIdentifier) {
    return { status: 'unknown' };
  }
  const identifier = persisted?.instanceIdentifier ?? containerId;
  if (!identifier) return { status: 'not_checked' };

  // The monitoring view is tenant-scoped, not workspace-scoped. An identifier
  // reused in another tenant or for a replacement agent must not match.
  const row = await fetchAgentRow(supabase, identifier);
  if (row) {
    if (!matchesIdentity(row, identifier, persisted)) return { status: 'unknown' };
    return { status: row.lifecycle_status === 'deactivated' ? 'deactivated' : 'registered', row };
  }

  // An invisible row may belong to another tenant. Check the saved tenant
  // even for pending identities that do not yet have an agent UUID.
  if (!persisted) return { status: 'not_visible' };
  const tenant = await supabase.rpc('get_tenant_id');
  if (tenant.error || tenant.data !== persisted.tenantId) return { status: 'unknown' };
  if (!persisted.agentId) return { status: 'not_visible' };
  const { data, error } = await supabase.rpc('get_agent_status', { p_agent_id: persisted.agentId });
  if (error) return { status: 'unknown' };
  if (!data) return { status: 'not_visible' };
  if (data.tenant_id !== persisted.tenantId || data.lifecycle_status !== 'deactivated') {
    return { status: 'unknown' };
  }
  return {
    status: 'deactivated',
    row: {
      agent_id: persisted.agentId,
      agent_identifier: identifier,
      tenant_id: persisted.tenantId,
      lifecycle_status: data.lifecycle_status,
      connectivity_status: null,
      last_heartbeat_at: null,
      seconds_since_heartbeat: null,
    },
  };
}

async function readAgentStatus(
  run: ExecRunner,
  supabase: SupabaseClient,
  containerName: string,
  workspaceId: string,
) {
  validateContainerName(containerName);
  const container = await getContainerStatus(run, containerName);
  const volume = volumeNameFor(containerName);
  const exists = await volumeExists(run, volume).catch(() => null);
  // A status check must never pull an image or run an arbitrary container's
  // image. If the local probe cannot run, preserve that uncertainty.
  const identity = exists
    ? await readVolumeIdentity(run, volume, DEFAULT_IMAGE, 'never').catch(() => null)
    : null;
  const states = { identity: 'retained', missing: 'missing', corrupt: 'corrupt' } as const;
  const identityState = identity ? states[identity.kind] : exists === false ? 'absent' : 'unknown';
  let registration: Registration = { status: 'unknown' };
  try {
    const identifier = container.status === 'missing' ? null : await containerIdentifier(run, containerName);
    if (container.status === 'missing' || identifier) {
      registration = await readRegistration(supabase, identifier, identity);
    }
  } catch {
    // Never surface Docker's raw inspection output or infer deregistration.
  }
  const result = {
    container: containerName,
    container_status: container.status,
    workspace_id: workspaceId,
    image: container.image,
    volume,
    identity_volume_exists: exists,
    identity_state: identityState,
    agent_registration_status: registration.row
      ? agentRegistrationStatus(registration.row.lifecycle_status)
      : registration.status,
    agent_id: registration.row?.agent_id ?? null,
    lifecycle_status: registration.row?.lifecycle_status ?? null,
    connectivity_status: registration.row?.connectivity_status ?? null,
    last_heartbeat_at: registration.row?.last_heartbeat_at ?? null,
    ...jobEligibility(container, registration.row),
  };
  return { result, identity, row: registration.row, startedAt: container.startedAt };
}

// Run the same read-only check for previews and immediately before removal.
// Never trust an earlier preview, a user-supplied lifecycle or an empty list
// of visible agents as evidence that the identity is safe to destroy.
async function reviewPurge(
  run: ExecRunner,
  supabase: SupabaseClient,
  { result, identity }: Awaited<ReturnType<typeof readAgentStatus>>,
) {
  if (identity?.kind !== 'identity' || !identity.agentId?.trim()) {
    return { blocker: `Cannot verify a registered identity. Preserve the volume and check that ${DEFAULT_IMAGE} is cached locally.` };
  }
  if (result.agent_registration_status !== 'deactivated' || result.agent_id !== identity.agentId) {
    const availability = result.container_status === 'running'
      ? 'Keep this agent online until migration finishes.'
      : 'Leave the agent offline and review recovery with the operator.';
    return {
      blocker: `Deactivation is unverified. ${availability} Only another active agent sharing the exact private key can decrypt dependent datasources and linked accounts. Otherwise migrate them to system encryption before deactivation in Settings > Agents.`,
    };
  }
  let containerId: string | undefined;
  if (result.container_status !== 'missing') {
    const { stdout } = await run('docker', [
      'inspect', '--type=container', '--format',
      '{{.Id}}|{{.Name}}|{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}',
      result.container,
    ]);
    const [id, name, volume] = stdout.trim().split('|');
    if (!id || name !== '/' + result.container || volume !== volumeNameFor(result.container)) {
      return { blocker: 'The container does not match the named identity volume.' };
    }
    containerId = id;
  }
  const blocker = await checkKeyDependencies(supabase, identity.tenantId);
  return { blocker, containerId };
}

type Recovery = {
  identity: RetainedIdentity | null;
  previous?: AgentRow;
  alreadyRunning: boolean;
};

function recoveryError(container: string, reason: string) {
  return new CliError(
    `Agent recovery could not be verified for "${container}": ${reason}. ` +
      'Preserve the identity volume. Check the container logs and review the agent in Settings > Agents. ' +
      'A pending identity may have expired.',
    ErrorCode.API_ERROR,
  );
}

function registrationIsFresh(row: AgentRow, recovery: Recovery, startedAt: string): boolean {
  // A new registration can have a null first heartbeat. Re-registration
  // updates the previous row even when the agent is still awaiting approval.
  if (row.last_heartbeat_at === null) return !recovery.previous;
  const heartbeat = Date.parse(row.last_heartbeat_at);
  // A late write from the old process can advance the prelaunch snapshot.
  // For an already-running agent its current Docker start is the boundary.
  const before = recovery.previous?.last_heartbeat_at;
  return heartbeat > Date.parse(startedAt) &&
    (recovery.alreadyRunning || before == null || heartbeat > Date.parse(before));
}

async function pollForAgentRow(
  run: ExecRunner,
  supabase: SupabaseClient,
  identifier: string,
  container: string,
  timeoutMs: number,
  recovery: Recovery | undefined,
  onTick?: () => void,
): Promise<{ row: AgentRow; startedAt: string }> {
  const deadline = Date.now() + timeoutMs;
  let startedAt: string | undefined;
  for (;;) {
    const row = await fetchAgentRow(supabase, identifier);
    if (recovery || row) {
      const current = await getContainerStatus(run, container);
      if (
        current.status !== 'running' ||
        !current.startedAt ||
        !Number.isFinite(Date.parse(current.startedAt)) ||
        (startedAt && startedAt !== current.startedAt)
      ) {
        throw recoveryError(container, 'the container stopped, restarted or could not be identified');
      }
      startedAt = current.startedAt;
      if (row) {
        const previous = recovery?.previous;
        if (
          !matchesIdentity(row, identifier, recovery?.identity ?? null) ||
          row.lifecycle_status === 'deactivated' ||
          (previous && (previous.agent_id !== row.agent_id || previous.tenant_id !== row.tenant_id))
        ) {
          throw recoveryError(container, 'the registration no longer matches the selected agent');
        }
        if (!recovery || registrationIsFresh(row, recovery, startedAt)) return { row, startedAt };
      }
    }
    if (Date.now() >= deadline) {
      if (recovery) throw recoveryError(container, 'no fresh registration or heartbeat before timeout');
      throw new CliError(
        `Agent "${identifier}" did not register within ${Math.round(timeoutMs / 1000)}s. ` +
          `Check the container logs: docker logs ${container}`,
        ErrorCode.API_ERROR,
      );
    }
    onTick?.();
    await new Promise((r) => setTimeout(r, REGISTRATION_POLL_MS));
  }
}

async function promptOperator(prompt: string): Promise<string> {
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

async function promptYesNo(question: string): Promise<boolean> {
  const answer = await promptOperator(`${question} (y/N): `);
  return ['y', 'yes'].includes(answer.trim().toLowerCase());
}

async function confirmNewIdentity(container: string, question: string, json: boolean) {
  if (!json && process.stdin.isTTY) {
    const name = await promptOperator(`${question} Type the container name to confirm: `);
    if (name !== container) {
      throw new CliError('Enrollment cancelled. No agent was created.', ErrorCode.INVALID_INPUT);
    }
    return;
  }

  // Only the local MCP child receives the client's typed answer. A shell argument,
  // environment variable or piped stdin cannot substitute for the operator.
  if (json && process.connected && process.send) {
    const [answer] = await once(process, 'message', { signal: AbortSignal.timeout(5000) }).catch(() => []);
    if (process.connected) process.disconnect();
    if (answer?.type === 'confirm-enrollment' && answer.container === container && answer.question === question) return;
  }
  throw new CliError(
    'Enrollment confirmation requires the operator to type the exact name in their terminal or MCP client. Stop without retrying.',
    ErrorCode.INVALID_INPUT,
  );
}

/**
 * Bootstrap URL for the agent container's OTP mode. The published image
 * carries a production default, but the CLI still passes one so its command
 * is self-contained and works with older or custom images: the explicit
 * --api-url override verbatim when given, otherwise the app URL this CLI
 * session talks to. In the derived case a localhost host is rewritten to
 * host.docker.internal -- inside the container, localhost is the container
 * itself, not the machine running the local app.
 */
export function resolveAgentApiUrl(override?: string): string {
  if (override) return override;
  const appUrl = process.env.SUPAFLOW_APP_URL || PRODUCTION_AGENT_API_URL;
  return appUrl.replace(
    /^(https?:\/\/)(localhost|127\.0\.0\.1)(?=[:/]|$)/i,
    '$1host.docker.internal',
  );
}

/** Both the terminal and the MCP client show the operator the same enrollment scope. */
export function enrollmentQuestion(
  name: string, workspaceId: string, image?: string, apiUrl?: string, approve?: boolean,
): string {
  validateContainerName(name);
  let origin: string;
  try {
    const url = new URL(resolveAgentApiUrl(apiUrl));
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    origin = url.origin;
  } catch {
    throw new CliError('Invalid agent API URL.', ErrorCode.INVALID_INPUT);
  }
  const routing = approve ? 'approve it to run jobs immediately' : 'leave it pending for approval';
  return `Enroll "${name}" for workspace ${workspaceId} with image ${JSON.stringify(image || DEFAULT_IMAGE)} and API host ${origin}? This will create the persistent identity volume "${volumeNameFor(name)}" and ${routing}.`;
}

/** docker run arguments mirroring the deployment wizard's generated command. */
export function buildRunArgs(opts: {
  container: string;
  volume: string;
  image: string;
  instanceId?: string;
  token?: string;
  apiUrl?: string;
  pull?: 'always' | 'missing' | 'never';
}): string[] {
  const args = [
    'run',
    '-d',
  ];
  if (opts.pull) args.push(`--pull=${opts.pull}`);
  args.push(
    '--name',
    opts.container,
    '--restart',
    'unless-stopped',
    '-v',
    `${opts.volume}:/data`,
  );
  if (opts.instanceId) args.push('-e', `RESOURCE_INSTANCE_ID=${opts.instanceId}`);
  if (opts.token) args.push('-e', `AGENT_REGISTRATION_TOKEN=${opts.token}`);
  if (opts.apiUrl) {
    args.push('-e', `SUPAFLOW_API_URL=${opts.apiUrl}`);
    if (opts.apiUrl.includes('host.docker.internal')) {
      // Docker Desktop resolves host.docker.internal natively; native
      // Docker Engine on Linux only gets it via an explicit host-gateway
      // mapping (harmless on Desktop, where it maps to the same gateway).
      args.push('--add-host', 'host.docker.internal:host-gateway');
    }
  }
  args.push(opts.image);
  return args;
}

export interface UpgradeAgentResult {
  container: string;
  volume: string;
  previous_image: string | null;
  image: string;
  agent_identifier: string;
  pulled: boolean;
}

/**
 * Replace an existing CLI/wizard Docker container while preserving its named
 * data volume and persisted identity. Pull happens before the running
 * container is touched, so registry failures leave the current agent online.
 */
export async function upgradeAgentContainer(
  run: ExecRunner,
  opts: {
    container: string;
    volume: string;
    image: string;
    apiUrl?: string;
    pull: boolean;
  },
): Promise<UpgradeAgentResult> {
  const current = await getContainerStatus(run, opts.container);
  if (current.status === 'missing') {
    throw new CliError(
      `No container named "${opts.container}" found. Run "supaflow agent status --name ${opts.container}" to check for a retained identity.`,
      ErrorCode.NOT_FOUND,
    );
  }
  if (!(await volumeExists(run, opts.volume))) {
    throw new CliError(
      `Container "${opts.container}" has no persistent volume named "${opts.volume}". ` +
        'Refusing to upgrade because its identity and keystore cannot be preserved.',
      ErrorCode.INVALID_INPUT,
    );
  }

  const existingApiUrl = await containerEnvValue(run, opts.container, 'SUPAFLOW_API_URL');
  const effectiveApiUrl = opts.apiUrl ?? existingApiUrl;
  if (!effectiveApiUrl) {
    throw new CliError(
      `Container "${opts.container}" has no SUPAFLOW_API_URL. ` +
        'Pass --api-url explicitly; the upgrade will not infer it from the CLI shell.',
      ErrorCode.INVALID_INPUT,
    );
  }
  if (opts.pull) await run('docker', ['pull', opts.image]);

  const identity = await readVolumeIdentity(run, opts.volume, opts.image, 'never');
  if (identity.kind === 'missing') {
    throw new CliError(
      `Volume "${opts.volume}" has no agent identity. Refusing to replace the existing container.`,
      ErrorCode.INVALID_INPUT,
    );
  }
  if (identity.kind === 'corrupt') {
    throw new CliError(
      `Volume "${opts.volume}" holds an unreadable agent identity (${identity.reason}). ` +
        'Refusing to replace the existing container.',
      ErrorCode.INVALID_INPUT,
    );
  }

  if (current.status === 'running') await run('docker', ['stop', opts.container]);
  try {
    await clearStoppedAgentSyncLock(run, opts.volume, opts.image);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (current.status === 'running') {
      try {
        await run('docker', ['start', opts.container]);
        throw new CliError(
          `Image upgrade preparation failed while clearing the stopped agent's connector sync lock: ${message}. ` +
            'The existing container was restarted and left unchanged.',
          ErrorCode.API_ERROR,
        );
      } catch (restartError) {
        if (restartError instanceof CliError) throw restartError;
        const restartMessage = restartError instanceof Error ? restartError.message : String(restartError);
        throw new CliError(
          `Image upgrade preparation failed while clearing the stopped agent's connector sync lock: ${message}. ` +
            `Restarting the existing container also failed: ${restartMessage}. ` +
            `The container was not removed; run "docker start ${opts.container}" to recover.`,
          ErrorCode.API_ERROR,
        );
      }
    }
    throw new CliError(
      `Image upgrade preparation failed while clearing the stopped agent's connector sync lock: ${message}. ` +
        'The existing stopped container was left unchanged.',
      ErrorCode.API_ERROR,
    );
  }
  await run('docker', ['rm', opts.container]);
  try {
    await run(
      'docker',
      buildRunArgs({
        container: opts.container,
        volume: opts.volume,
        image: opts.image,
        instanceId: identity.instanceIdentifier,
        apiUrl: effectiveApiUrl,
        pull: 'never',
      }),
    );
    await waitForContainerStartup(run, opts.container);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await run('docker', ['rm', '-f', opts.container]);
    } catch (cleanupError) {
      if (!isNotFound(cleanupError)) {
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new CliError(
          `Image upgrade failed: ${message}. Removing the failed replacement also failed: ${cleanupMessage}. ` +
            `The persistent volume "${opts.volume}" is intact.`,
          ErrorCode.API_ERROR,
        );
      }
    }
    if (current.imageId) {
      try {
        await run(
          'docker',
          buildRunArgs({
            container: opts.container,
            volume: opts.volume,
            image: current.imageId,
            instanceId: identity.instanceIdentifier,
            apiUrl: effectiveApiUrl,
            pull: 'never',
          }),
        );
        await waitForContainerStartup(run, opts.container);
        throw new CliError(
          `Image upgrade failed: ${message}. The previous image "${current.imageId}" was restored, ` +
            `and the persistent volume "${opts.volume}" was preserved.`,
          ErrorCode.API_ERROR,
        );
      } catch (rollbackError) {
        if (rollbackError instanceof CliError) throw rollbackError;
        const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new CliError(
          `Image upgrade failed: ${message}. Restoring the previous image also failed: ${rollbackMessage}. ` +
            `The persistent volume "${opts.volume}" is intact; run "supaflow agent start --name ${opts.container} ` +
            `--image ${current.imageId}" to recover.`,
          ErrorCode.API_ERROR,
        );
      }
    }
    throw new CliError(
      `Image upgrade failed after removing the old container: ${message}. ` +
        `The persistent volume "${opts.volume}" is intact; run "supaflow agent start --name ${opts.container} ` +
        `--image ${opts.image}" to recover.`,
      ErrorCode.API_ERROR,
    );
  }

  return {
    container: opts.container,
    volume: opts.volume,
    previous_image: current.image,
    image: opts.image,
    agent_identifier: identity.instanceIdentifier,
    pulled: opts.pull,
  };
}

export function registerAgentsCommands(program: Command, run: ExecRunner = defaultRunner): void {
  const agent = program.command('agent').description('Run and manage a local Docker agent');

  agent
    .command('start')
    .description('Resume a local Docker agent or confirm enrollment of a new identity')
    .option('--name <container>', 'Container name (volume becomes <name>-data)', DEFAULT_CONTAINER)
    .option('--image <image>', 'Agent image', DEFAULT_IMAGE)
    .option(
      '--api-url <url>',
      'Bootstrap URL the agent uses to reach Supaflow (default: the app URL this CLI targets, localhost rewritten to host.docker.internal)',
    )
    .option('--enroll', 'Create a new identity only on an unused name. Requires interactive confirmation by the operator.')
    .option('--approve', 'Approve the agent to run jobs after registration (separate from enrollment)')
    .option('--no-approve', 'Do not grant job routing approval. Preserve any existing approval.')
    .option('--timeout <seconds>', 'Seconds to wait for registration or a fresh recovery heartbeat', '180')
    .action(
      withAuth(async (ctx, options) => {
        const opts = options as {
          name: string;
          image: string;
          apiUrl?: string;
          approve?: boolean;
          enroll?: boolean;
          timeout: string;
        };
        const { supabase, outputOptions } = ctx;
        const container = opts.name;
        validateContainerName(container);
        const volume = volumeNameFor(container);
        const timeoutMs = Math.max(30, parseInt(opts.timeout, 10) || 180) * 1000;

        // Doctor-style dependency preflight: docker binary, daemon, disk
        // headroom, image availability, container/volume state.
        const preflight = await buildPreflight(run, { container, volume, image: opts.image });
        if (!outputOptions.json) printChecks(preflight.checks);
        if (!preflight.ok) {
          throw new CliError('Preflight failed. Fix the checks marked FAIL and retry.', ErrorCode.INVALID_INPUT);
        }

        if (
          preflight.state.containerStatus !== 'missing' &&
          preflight.state.containerImage &&
          preflight.state.containerImage !== opts.image
        ) {
          throw new CliError(
            `Container "${container}" uses image "${preflight.state.containerImage}", ` +
              `but this start requested "${opts.image}". Run "supaflow agent upgrade --name ${container} ` +
              `--image ${opts.image}" to replace it while preserving its identity.`,
            ErrorCode.INVALID_INPUT,
          );
        }

        if (opts.enroll && (preflight.state.containerStatus !== 'missing' || preflight.state.volumeExists)) {
          throw new CliError('Enrollment target already exists. Check agent status and review the identity before resuming.', ErrorCode.CONFLICT);
        }

        // Resolve how to bring the container up. Every path converges on
        // the registration lookup + approval block below, so `--approve`
        // works for an already-running pending agent too.
        let mode: StartMode | null = null;
        let identifier: string | null = null;

        let recovery: Recovery | undefined;
        const { containerStatus, volumeExists: hasVolume } = preflight.state;
        if (containerStatus !== 'missing' || hasVolume) {
          const identity = hasVolume
            ? await readVolumeIdentity(run, volume, opts.image, containerStatus === 'missing' ? undefined : 'never')
            : null;
          if (identity?.kind === 'corrupt') {
            throw new CliError(
              `Volume "${volume}" holds an unreadable agent identity (${identity.reason}). ` +
                'Preserve the volume and review recovery and key dependencies in Settings > Agents.',
              ErrorCode.CONFLICT,
            );
          }
          if (identity?.kind === 'missing') {
            throw new CliError(
              `Volume "${volume}" exists without an identity file. Preserve it for recovery and choose an unused name for fresh enrollment.`,
              ErrorCode.CONFLICT,
            );
          }

          identifier = containerStatus === 'missing'
            ? identity?.instanceIdentifier ?? null
            : await containerIdentifier(run, container);
          if (!identifier) throw recoveryError(container, 'missing instance identifier');

          // Capture the old server state before Docker can update it. A pending
          // identity may have an instance identifier but no persisted agent UUID.
          const registration = await readRegistration(supabase, identifier, identity);
          if (registration.status === 'unknown' || registration.status === 'deactivated') {
            throw recoveryError(container, 'the saved identity could not be matched to an eligible registration');
          }
          recovery = { identity, previous: registration.row, alreadyRunning: containerStatus === 'running' };

          if (containerStatus === 'running') {
            mode = 'already_running';
          } else if (containerStatus === 'exited') {
            await run('docker', ['start', container]);
            mode = 'resumed';
          } else {
            if (!outputOptions.json) {
              console.log(`Existing agent identity found in "${volume}" (${identifier}); resuming it.`);
              console.log('To enroll a separate agent, choose a new container name with no existing identity volume.');
            }
            await run(
              'docker',
              buildRunArgs({
                container,
                volume,
                image: opts.image,
                instanceId: identifier,
                apiUrl: resolveAgentApiUrl(opts.apiUrl),
              }),
            );
            mode = 'resumed_from_volume';
          }
        }

        if (!mode) {
          // A request to resume must never silently turn into enrollment.
          // --approve/--no-approve only control subsequent job routing.
          const checkUnusedTarget = async () => {
            if ((await getContainerStatus(run, container)).status !== 'missing' || await volumeExists(run, volume)) {
              throw new CliError('Enrollment target changed. Check agent status before continuing.', ErrorCode.CONFLICT);
            }
          };
          if (!opts.enroll) {
            throw new CliError(
              `No identity to resume for "${container}". A new identity requires --enroll and separate enrollment confirmation by the operator.`,
              ErrorCode.INVALID_INPUT,
            );
          }
          await confirmNewIdentity(
            container,
            enrollmentQuestion(container, ctx.workspaceId, opts.image, opts.apiUrl, opts.approve),
            outputOptions.json,
          );
          await checkUnusedTarget();
          // Fresh enrollment: mint a single-use registration token
          // (requires organization-admin access) and run the same command the
          // deployment wizard generates, plus a CLI-owned stable
          // RESOURCE_INSTANCE_ID.
          const { data: enrollment, error: rpcError } = await supabase.rpc('generate_agent_enrollment_token');
          if (rpcError) {
            const msg = /admin/i.test(rpcError.message)
              ? 'Enrolling an agent requires organization-admin access. ' +
                'Ask an admin to enroll the agent, or authenticate as an admin in the intended organization using OAuth or an API key.'
              : `Could not generate a registration token: ${rpcError.message}`;
            throw new CliError(msg, ErrorCode.FORBIDDEN);
          }
          const token = enrollment?.token as string | undefined;
          if (!token) {
            throw new CliError('Enrollment token response was malformed (no token).', ErrorCode.API_ERROR);
          }

          // Docker volume create otherwise silently reuses a same-named volume.
          await checkUnusedTarget();
          identifier = newInstanceIdentifier(container);
          await createAgentDataVolume(run, volume, container);
          if (!outputOptions.json) console.log(`Created persistent agent data volume "${volume}".`);
          if (!outputOptions.json) {
            console.log(`Registration token issued (region: ${enrollment.region}). Starting the agent container...`);
          }
          await run(
            'docker',
            buildRunArgs({
              container,
              volume,
              image: opts.image,
              instanceId: identifier,
              token,
              apiUrl: resolveAgentApiUrl(opts.apiUrl),
            }),
          );
          mode = 'enrolled';
          if (!outputOptions.json) {
            console.log(`Container started. Waiting for agent "${identifier}" to register...`);
            console.log('(first start generates encryption keys locally -- this typically takes about a minute)');
          }
        }

        if (!identifier) {
          throw new CliError(
            `Could not determine the agent identifier for container "${container}".`,
            ErrorCode.API_ERROR,
          );
        }

        // Converged tail: wait for the registration record, then decide
        // on approval regardless of which path brought the agent up.
        const { row, startedAt } = await pollForAgentRow(run, supabase, identifier, container, timeoutMs, recovery, () => {
          if (!outputOptions.json) process.stderr.write('.');
        });
        if (!outputOptions.json) process.stderr.write('\n');

        let approvalGranted = false;
        if (row.lifecycle_status === 'registered') {
          let shouldApprove = opts.approve;
          if (shouldApprove === undefined && !outputOptions.json && process.stdin.isTTY) {
            shouldApprove = await promptYesNo(`Agent "${identifier}" is ${row.lifecycle_status}. Approve it to run jobs now?`);
          }
          if (shouldApprove) {
            const { data, error: approveError } = await supabase.rpc('approve_agent', { p_agent_id: row.agent_id });
            if (approveError) {
              throw new CliError(`Agent registered but approval failed: ${approveError.message}`, ErrorCode.FORBIDDEN);
            }
            if (data?.success !== true || data.agent_id !== row.agent_id || data.status !== 'approved') {
              throw new CliError('Approval could not be verified. Check agent status before taking any further action.', ErrorCode.API_ERROR);
            }
            approvalGranted = true;
          }
        }

        // Finish verification here, after registration and any approval. A
        // separate client status request can race Docker or select another workspace.
        const final = await readAgentStatus(run, supabase, container, ctx.workspaceId).catch(() => null);
        if (
          !final || final.result.container_status !== 'running' || final.startedAt !== startedAt ||
          ((hasVolume || mode === 'enrolled') && final.result.identity_volume_exists !== true) ||
          final.identity?.kind === 'corrupt' || final.identity?.kind === 'missing' ||
          !final.row || final.row.agent_identifier !== identifier ||
          final.row.tenant_id !== row.tenant_id || final.row.agent_id !== row.agent_id ||
          final.row.lifecycle_status === 'deactivated' ||
          (recovery && !registrationIsFresh(final.row, recovery, startedAt)) ||
          (approvalGranted && final.result.agent_registration_status !== 'approved')
        ) {
          const approval = approvalGranted
            ? 'This request granted job routing approval.'
            : 'This request did not grant job routing approval.';
          throw new CliError(
            `Could not verify the final status of "${container}". ${approval} ` +
              'Preserve the volume. Check agent status and Settings > Agents before any further action.',
            ErrorCode.API_ERROR,
          );
        }
        const result = {
          ...final.result,
          mode,
          agent_identifier: row.agent_identifier,
          approval_granted_by_request: approvalGranted,
        };
        if (outputOptions.json) {
          printOutput(formatGetJson(result));
          return;
        }

        const modeLine: Record<StartMode, string> = {
          already_running: `Agent container "${container}" was already running.`,
          resumed: `Restarted "${container}"; the agent resumes its existing identity.`,
          resumed_from_volume: `Recreated "${container}" from the existing identity volume.`,
          enrolled: `Agent enrolled.`,
        };
        console.log(modeLine[mode]);
        console.log(`Selected workspace: ${result.workspace_id}`);
        console.log(`Agent ID: ${result.agent_id}`);
        console.log(`Agent registration status: ${result.agent_registration_status}`);
        console.log(approvalGranted ? 'This request granted job routing approval.' : 'This request did not grant job routing approval.');
        console.log(`Connectivity: ${result.connectivity_status ?? 'unknown'}`);
        printEligibility(result);
        if (result.agent_registration_status === 'pending_approval') {
          console.log('Review the agent in Settings > Agents before it can run jobs.');
        }
      }),
    );

  agent
    .command('upgrade')
    .description('Pull and install a newer agent image while preserving the agent identity volume')
    .option('--name <container>', 'Container name (volume is <name>-data)', DEFAULT_CONTAINER)
    .option('--image <image>', 'Agent image', DEFAULT_IMAGE)
    .option('--api-url <url>', 'Override the existing container bootstrap URL')
    .option('--no-pull', 'Use the requested image already present locally')
    .action(async (...args) => {
      const cmd = args[args.length - 1] as Command;
      const opts = cmd.optsWithGlobals() as {
        name: string;
        image: string;
        apiUrl?: string;
        pull: boolean;
        json?: boolean;
      };
      const json = opts.json ?? false;
      try {
        const result = await upgradeAgentContainer(run, {
          container: opts.name,
          volume: volumeNameFor(opts.name),
          image: opts.image,
          apiUrl: opts.apiUrl,
          pull: opts.pull,
        });
        if (json) {
          printOutput(formatGetJson({ status: 'upgraded', ...result }));
        } else {
          const pullText = result.pulled ? 'pulled and installed' : 'installed from the local image cache';
          console.log(`Agent "${result.container}" ${pullText}: ${result.image}`);
          console.log(`Identity preserved in "${result.volume}" (${result.agent_identifier}).`);
        }
      } catch (error) {
        handleError(error, json);
      }
    });

  agent
    .command('stop')
    .description('Stop the local Docker agent container')
    .option('--name <container>', 'Container name', DEFAULT_CONTAINER)
    .action(async (...args) => {
      const cmd = args[args.length - 1] as Command;
      const opts = cmd.optsWithGlobals();
      const json = opts.json ?? false;
      try {
        const { status } = await getContainerStatus(run, opts.name);
        if (status === 'missing') {
          throw new CliError(`No container named "${opts.name}" found.`, ErrorCode.NOT_FOUND);
        }
        if (status === 'exited') {
          if (json) printOutput(formatGetJson({ container: opts.name, status: 'already_stopped' }));
          else console.log(`Container "${opts.name}" is already stopped.`);
          return;
        }
        await run('docker', ['stop', opts.name]);
        if (json) printOutput(formatGetJson({ container: opts.name, status: 'stopped' }));
        else console.log(`Stopped "${opts.name}". Restart it any time with "supaflow agent start" -- the identity is preserved.`);
      } catch (error) {
        handleError(error, json);
      }
    });

  agent
    .command('status')
    .description('Show local container, identity volume and tenant registration status')
    .option('--name <container>', 'Container name', DEFAULT_CONTAINER)
    .option('--check-purge', 'Check deactivation and key dependencies without removing anything')
    .action(
      withAuth(async (ctx, options) => {
        const opts = options as { name: string; checkPurge?: boolean };
        const { supabase, outputOptions } = ctx;

        const status = await readAgentStatus(run, supabase, opts.name, ctx.workspaceId);
        const { result } = status;
        const review = opts.checkPurge ? await reviewPurge(run, supabase, status) : null;

        if (outputOptions.json) {
          printOutput(formatGetJson(review ? {
            ...result, purge_ready: !review.blocker, purge_blocker: review.blocker,
          } : result));
        } else {
          console.log(`Selected workspace: ${result.workspace_id}`);
          const volume = result.identity_volume_exists === null ? 'unknown' : result.identity_volume_exists ? 'present' : 'absent';
          console.log(`Volume ${result.volume}: ${volume}. Identity: ${result.identity_state}.`);
          if (result.agent_id) console.log(`Agent ID: ${result.agent_id}`);
          console.log(`Agent registration status: ${result.agent_registration_status}`);
          printEligibility(result);
          if (review) console.log(review.blocker ? `Purge blocked: ${review.blocker}` : 'Purge checks passed. Nothing was removed.');
          printOutput(
            formatTable(
              ['CONTAINER', 'STATE', 'LIFECYCLE', 'CONNECTIVITY', 'LAST HEARTBEAT'],
              [
                [
                  opts.name,
                  result.container_status,
                  result.lifecycle_status ?? '-',
                  result.connectivity_status ?? '-',
                  result.last_heartbeat_at ? relativeTime(result.last_heartbeat_at) : '-',
                ],
              ],
            ),
          );
        }
      }),
    );

  agent
    .command('logs')
    .description('Show local agent container logs')
    .option('--name <container>', 'Container name', DEFAULT_CONTAINER)
    .option('-f, --follow', 'Follow log output')
    .option('--tail <lines>', 'Number of trailing lines', '200')
    .action(async (...args) => {
      const cmd = args[args.length - 1] as Command;
      const opts = cmd.optsWithGlobals();
      const json = opts.json ?? false;
      try {
        const { status } = await getContainerStatus(run, opts.name);
        if (status === 'missing') {
          throw new CliError(`No container named "${opts.name}" found.`, ErrorCode.NOT_FOUND);
        }
        const dockerArgs = ['logs', '--tail', String(opts.tail)];
        if (opts.follow) dockerArgs.push('--follow');
        dockerArgs.push(opts.name);
        await new Promise<void>((resolve, reject) => {
          const child = spawn('docker', dockerArgs, { stdio: 'inherit' });
          child.on('error', reject);
          child.on('exit', (code, signal) => {
            // Interactive interrupts of --follow are a normal way to leave.
            if (code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') resolve();
            else reject(new CliError(`docker logs exited with code ${code ?? `signal ${signal}`}`, ErrorCode.API_ERROR));
          });
        });
      } catch (error) {
        handleError(error, json);
      }
    });

  agent
    .command('remove')
    .description('Remove the local agent container (and, with --purge, its identity volume)')
    .option('--name <container>', 'Container name', DEFAULT_CONTAINER)
    .option('--purge', 'Delete the identity volume after verified deactivation and key checks')
    .option('--confirm-agent-id <uuid>', 'For purge only, confirm the agent ID from status --check-purge')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (...args) => {
      const cmd = args[args.length - 1] as Command;
      const opts = cmd.optsWithGlobals();
      const json = opts.json ?? false;
      try {
        const container = opts.name as string;
        validateContainerName(container);
        if (opts.purge && !opts.confirmAgentId) {
          throw new CliError('Purge requires --confirm-agent-id from agent status --check-purge.', ErrorCode.INVALID_INPUT);
        }
        if (!opts.purge && opts.confirmAgentId !== undefined) {
          throw new CliError('--confirm-agent-id is only valid with --purge.', ErrorCode.INVALID_INPUT);
        }
        const volume = volumeNameFor(container);
        const report = (removedContainer: boolean, removedVolume: boolean) => {
          if (json) {
            printOutput(formatGetJson({ container, volume, removed_container: removedContainer, removed_volume: removedVolume }));
          } else {
            console.log(removedContainer ? `Removed "${container}".` : `No container named "${container}".`);
            console.log(removedVolume ? `Deleted identity volume "${volume}".` : 'Identity volume left untouched.');
          }
        };
        if (!opts.purge && (await getContainerStatus(run, container)).status === 'missing') {
          report(false, false);
          return;
        }

        if (!opts.yes && (json || !process.stdin.isTTY)) {
          throw new CliError('Refusing to remove without --yes in non-interactive mode.', ErrorCode.INVALID_INPUT);
        }

        if (!opts.purge) {
          if (!opts.yes && !(await promptYesNo(`Force-remove "${container}" and keep its identity volume?`))) {
            console.log('Aborted.');
            return;
          }
          await run('docker', ['rm', '-f', container]);
          report(true, false);
          return;
        }
        await withAuth(async ({ supabase, workspaceId }) => {
          const verify = async () => {
            const status = await readAgentStatus(run, supabase, container, workspaceId);
            if (status.result.agent_id !== opts.confirmAgentId) {
              throw new CliError('Cannot match the confirmed agent ID. Recheck agent status --check-purge.', ErrorCode.CONFLICT);
            }
            const { blocker, containerId } = await reviewPurge(run, supabase, status);
            if (blocker) throw new CliError(blocker, ErrorCode.FORBIDDEN);
            return containerId;
          };
          const containerId = await verify();
          if (!opts.yes) {
            const target = containerId ? `force-remove "${container}" and ` : '';
            const confirmed = await promptYesNo(
              `For agent ${opts.confirmAgentId}, ${target}permanently delete identity volume "${volume}"?`,
            );
            if (!confirmed) {
              console.log('Aborted.');
              return;
            }
            if ((await verify()) !== containerId) {
              throw new CliError('The target changed during confirmation. Review it again.', ErrorCode.CONFLICT);
            }
          }
          if (containerId) await run('docker', ['rm', '-f', containerId]);
          await run('docker', ['volume', 'rm', volume]);
          report(!!containerId, true);
        })(...args);
      } catch (error) {
        handleError(error, json);
      }
    });
}
