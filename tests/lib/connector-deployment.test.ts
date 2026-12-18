import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerConnectorsCommands } from '../../src/commands/connectors.js';
import { deployBuiltConnector } from '../../src/lib/connector-deployment.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/docker.js', async (original) => ({
  ...(await original<typeof import('../../src/lib/docker.js')>()),
  defaultRunner: run,
}));
vi.mock('../../src/lib/middleware.js', () => ({
  withAuthOnly: () => () => {
    throw new Error('Deployment must work offline');
  },
}));
vi.mock('../../src/lib/connector-registration.js', () => ({
  readBuiltConnector: vi.fn(async () => ({ lockSha256: 'a'.repeat(64) })),
}));

describe('local connector deployment', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockImplementation(async (_command, args: string[]) => ({
      stdout:
        args[0] === 'inspect'
          ? 'running agent-image sha256:image'
          : args.includes('mktemp')
            ? '/tmp/connector-deploy.12345678\n'
            : '',
      stderr: '',
    }));
  });

  it.each([true, false])(
    'reports local preparation independently of registration (JSON %s)',
    async (json) => {
      const program = new Command().option('--json');
      registerConnectorsCommands(program);
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected network call'));
      const artifact = await mkdtemp(join(tmpdir(), 'deployment-'));
      try {
        await program.parseAsync([
          'node',
          'test',
          'connectors',
          'dev',
          'deploy',
          '--artifact',
          artifact,
          '--name',
          'my-agent',
          ...(json ? ['--json'] : []),
        ]);
        const result = String(output.mock.calls.at(-1)?.[0]);
        expect(fetch).not.toHaveBeenCalled();
        if (json) {
          expect(JSON.parse(result)).toMatchObject({
            status: 'prepared',
            deployment_status: 'prepared',
            registration_status: 'not_checked',
            container: 'my-agent',
          });
        } else {
          expect(result).toMatch(
            /Prepared local connector on my-agent.*registration was not checked/i,
          );
        }
      } finally {
        fetch.mockRestore();
        output.mockRestore();
        await rm(artifact, { recursive: true });
      }
    },
  );

  it('uses only local Docker transport, the agent installer and exact build identity', async () => {
    const artifact = await mkdtemp(join(tmpdir(), 'deployment-'));
    try {
      const result = await deployBuiltConnector(
        { artifact, name: 'my-agent', runtimeWheels: artifact },
        run,
      );
      expect(result).toEqual({
        status: 'prepared',
        deployment_status: 'prepared',
        registration_status: 'not_checked',
        container: 'my-agent',
        artifact_lock_sha256: 'a'.repeat(64),
      });
      expect(run.mock.calls.every(([command]) => command === 'docker')).toBe(true);
      expect(run.mock.calls.find(([, args]) => args.includes('-c'))?.[1].join(' ')).toContain(
        'install-local-wheel',
      );
      expect(run.mock.calls.filter(([, args]) => args[0] === 'cp')).toHaveLength(2);
      expect(run.mock.calls.at(-1)?.[1]).toEqual([
        'exec',
        'my-agent',
        'rm',
        '-rf',
        '--',
        '/tmp/connector-deploy.12345678',
      ]);
    } finally {
      await rm(artifact, { recursive: true });
    }
  });

  it('keeps a successful preparation result if staging cleanup fails', async () => {
    const artifact = await mkdtemp(join(tmpdir(), 'deployment-'));
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      run.mockImplementation(async (_command, args: string[]) => {
        if (args.includes('rm')) throw new Error('container stopped');
        return {
          stdout:
            args[0] === 'inspect'
              ? 'running image sha256:image'
              : args.includes('mktemp')
                ? '/tmp/connector-deploy.12345678\n'
                : '',
          stderr: '',
        };
      });
      await expect(
        deployBuiltConnector({ artifact, name: 'my-agent' }, run),
      ).resolves.toMatchObject({ status: 'prepared' });
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
      await rm(artifact, { recursive: true });
    }
  });

  it('cleans its staging on preparation failure and never starts or restarts an agent', async () => {
    const artifact = await mkdtemp(join(tmpdir(), 'deployment-'));
    try {
      run.mockImplementation(async (_command, args: string[]) => {
        if (args.includes('-c')) throw new Error('private process output');
        return {
          stdout:
            args[0] === 'inspect'
              ? 'running image sha256:image'
              : args.includes('mktemp')
                ? '/tmp/connector-deploy.12345678\n'
                : '',
          stderr: '',
        };
      });
      await expect(deployBuiltConnector({ artifact, name: 'my-agent' }, run)).rejects.toThrow(
        'Local deployment failed',
      );
      expect(run.mock.calls.at(-1)?.[1]).toContain('rm');
      expect(run.mock.calls.some(([, args]) => ['start', 'restart', 'run'].includes(args[0]))).toBe(
        false,
      );
    } finally {
      await rm(artifact, { recursive: true });
    }
  });
});
