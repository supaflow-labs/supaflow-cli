import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, it } from 'vitest';
import files from '../src/mcp/mcpSkills.generated.json';
import { listToolDefinitions } from '../src/mcp/server.js';

it('covers every stdio tool in the local workflows and their setup and agent guides', () => {
  const workflows = Object.entries(files)
    .filter(
      ([path]) =>
        path.endsWith('/SKILL.md') ||
        path === 'using-supaflow-code/setup.md' ||
        path === 'manage-supaflow-agent/local-mcp.md',
    )
    .map(([, text]) => text.replace(/^---\n[\s\S]*?\n---\n/, ''))
    .join('\n');
  const documented = new Set(
    Array.from(workflows.matchAll(/`([a-z][a-z0-9_]*)(?=`|\()/g), (m) => m[1]),
  );
  const names = listToolDefinitions().map(({ name }) => name);
  expect(names.filter((name) => !documented.has(name))).toEqual([]);
});

it.each(['2025-11-25', '2026-07-28'] as const)(
  'serves skills by default without requiring clients to use them (%s)',
  async (revision) => {
    const client = new Client(
      { name: 'skill-test', version: '1' },
      { versionNegotiation: { mode: revision === '2026-07-28' ? { pin: revision } : 'legacy' } },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../bin/supaflow.mjs', import.meta.url)), 'mcp'],
      env: {
        SUPAFLOW_CLI_ENTRY: fileURLToPath(new URL('./fixtures/stub-cli.mjs', import.meta.url)),
      },
    });
    try {
      await client.connect(transport);
      expect(client.getNegotiatedProtocolVersion()).toBe(revision);
      expect((await client.listTools()).tools).toEqual(
        JSON.parse(JSON.stringify(listToolDefinitions())),
      );
      const status = await client.callTool({ name: 'auth_status', arguments: {} });
      expect(status.content).toMatchObject([{ text: expect.stringContaining('ws_test') }]);

      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);
      const { skills: entries } = await skills.list();
      expect(entries.map(({ frontmatter }) => frontmatter.name).sort()).toEqual([
        'build-supaflow-connector',
        'manage-supaflow-agent',
        'supaflow-code-datasources',
        'supaflow-code-jobs',
        'supaflow-code-pipelines',
        'supaflow-code-schedules',
        'using-supaflow-code',
      ]);
      const served: Record<string, string | undefined> = {};
      for (const entry of entries) {
        const { skill } = await skills.get(entry.uri);
        expect(skill).toEqual(entry);
        if (skill.resources === 'dynamic') throw new Error('Expected pinned resources');
        for (const { uri } of skill.resources) {
          const file = await skills.read(skill, uri);
          expect(file.verified, uri).toBe(true);
          served[uri.slice('skill://'.length)] = file.text;
        }
      }
      expect(served).toEqual(files);
      await expect(skills.get('skill://absent/SKILL.md')).rejects.toMatchObject({ code: -32602 });
      for (const uri of ['skill://using-supaflow-code/missing.md', 'file:///unlisted.md']) {
        await expect(client.readResource({ uri })).rejects.toMatchObject({ code: -32602 });
      }

      // Reading skills never grants the interactive confirmation required for enrollment.
      const result = await client.callTool({
        name: 'agent_start',
        arguments: { name: 'west', enroll: true },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([
        { text: expect.stringContaining('interactive confirmation') },
      ]);
    } finally {
      await client.close();
    }
  },
);
