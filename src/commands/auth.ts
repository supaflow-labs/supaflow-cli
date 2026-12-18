import { Command } from 'commander';
import {
  readConfig,
  writeConfig,
  clearConfig,
  resolveApiKey,
  resolveWorkspaceId,
} from '../lib/config.js';
import { createAuthenticatedClient } from '../lib/client.js';
import { handleError, CliError, ErrorCode } from '../lib/errors.js';
import { printOutput, formatGetJson } from '../lib/output.js';
import { appOrigin, browserLogin, resolveCredential } from '../lib/oauth.js';
import type { CliConfig } from '../types/index.js';

async function verifyStatus(
  config: CliConfig,
  globals: { apiKey?: string; supabaseUrl?: string },
  method: 'api_key' | 'oauth',
  workspaceId: string | null,
) {
  const appUrl = appOrigin();
  const credential = await resolveCredential(globals.apiKey, config);
  if (!credential) {
    throw new CliError(
      'Not authenticated. Run "supaflow auth login" or set SUPAFLOW_API_KEY.',
      ErrorCode.NOT_AUTHENTICATED,
    );
  }
  const { client, identity } = await createAuthenticatedClient(
    credential,
    globals.supabaseUrl,
    method,
    { includeIdentity: true },
  );
  // Older servers return the key creator in user_id without identifying the principal.
  const orgKey = identity?.principal_type === 'organization_api_key';
  if (
    !identity ||
    typeof identity.user_id !== 'string' ||
    !identity.user_id.trim() ||
    (identity.org_id !== null &&
      (typeof identity.org_id !== 'string' || !identity.org_id.trim())) ||
    (!orgKey && identity.principal_type !== 'user') ||
    (orgKey && (method !== 'api_key' || !identity.org_id))
  ) {
    throw new CliError(
      'The Supaflow app did not return a verifiable identity.',
      ErrorCode.API_ERROR,
    );
  }
  let workspaceStatus = 'not_selected';
  let workspaceName: string | null = null;
  if (workspaceId) {
    const { data, error } = await client
      .from('workspaces_with_access')
      .select('id, name, api_name')
      .eq('id', workspaceId)
      .neq('state', 'deleted')
      .maybeSingle();
    if (
      error ||
      (data && (typeof data.id !== 'string' || data.id.toLowerCase() !== workspaceId.toLowerCase()))
    ) {
      workspaceStatus = 'unknown';
    } else if (!data) {
      workspaceStatus = 'inaccessible';
    } else {
      workspaceStatus = 'accessible';
      workspaceName = data.name || data.api_name || null;
    }
  }
  return {
    verified: true,
    app_url: appUrl,
    principal_type: identity.principal_type,
    user_id: orgKey ? null : identity.user_id,
    ...(orgKey ? { created_by_user_id: identity.user_id } : {}),
    organization_id: identity.org_id,
    organization_name:
      identity.org_id && typeof identity.organization_name === 'string'
        ? identity.organization_name.trim() || null
        : null,
    workspace_status: workspaceStatus,
    workspace_name: workspaceName,
  };
}

export function registerAuthCommands(program: Command): void {
  const auth = program.command('auth').description('Manage authentication');

  auth
    .command('login')
    .description('Authenticate with Supaflow')
    .option('--key <apiKey>', 'API key (non-interactive, for agents)')
    .action(async (opts, cmd) => {
      const json = cmd.optsWithGlobals().json ?? false;
      try {
        let apiKey =
          opts.key ?? cmd.optsWithGlobals().apiKey ?? (process.env.SUPAFLOW_API_KEY || undefined);
        if (apiKey === undefined) {
          if (!process.stdin.isTTY) {
            throw new CliError(
              'Browser login requires an interactive terminal. Use --key or SUPAFLOW_API_KEY.',
              ErrorCode.INVALID_INPUT,
            );
          }
          await browserLogin(async (credentials, signal) => {
            const { client } = await createAuthenticatedClient(
              credentials.access_token,
              undefined,
              'oauth',
            );
            const { error } = await client
              .from('workspaces_with_access')
              .select('id')
              .limit(1)
              .abortSignal(signal);
            if (error)
              throw new CliError(
                'OAuth login could not access Supaflow workspaces.',
                ErrorCode.NOT_AUTHENTICATED,
              );
            const config = readConfig();
            signal.throwIfAborted();
            delete config.api_key;
            config.oauth = credentials;
            writeConfig(config);
          });
          if (json) printOutput(formatGetJson({ status: 'authenticated', method: 'oauth' }));
          else console.log('Authenticated successfully with OAuth.');
          return;
        }
        apiKey = apiKey.trim();
        if (!apiKey) throw new CliError('API key is required.', ErrorCode.INVALID_INPUT);

        // Validate token with a cheap read query
        const { client } = await createAuthenticatedClient(apiKey);
        const { error } = await client.from('workspaces_with_access').select('id').limit(1);
        if (error) {
          throw new CliError(
            `Authentication failed: ${error.message}`,
            ErrorCode.NOT_AUTHENTICATED,
          );
        }

        const config = readConfig();
        config.api_key = apiKey;
        delete config.oauth;
        writeConfig(config);

        if (json) {
          printOutput(formatGetJson({ status: 'authenticated' }));
        } else {
          console.log('Authenticated successfully.');
        }
      } catch (error) {
        handleError(error, json);
      }
    });

  auth
    .command('logout')
    .description('Clear stored credentials')
    .action(async (_opts, cmd) => {
      const json = cmd.optsWithGlobals().json ?? false;
      try {
        clearConfig();
        if (json) {
          printOutput(formatGetJson({ status: 'logged_out' }));
        } else {
          console.log('Logged out. Credentials cleared.');
        }
      } catch (error) {
        handleError(error, json);
      }
    });

  auth
    .command('status')
    .description('Show configured authentication and workspace (offline by default)')
    .option('--verify', 'Verify the account, organization and selected workspace with Supaflow')
    .action(async (opts, cmd) => {
      const json = cmd.optsWithGlobals().json ?? false;
      try {
        const config = readConfig();
        const globals = cmd.optsWithGlobals();
        const hasKey = !!resolveApiKey(
          globals.apiKey,
          process.env.SUPAFLOW_API_KEY || undefined,
          config,
        );
        const hasOAuth = !!config.oauth && config.oauth.app_origin === appOrigin();
        const authenticated = hasKey || hasOAuth;
        const wsId =
          resolveWorkspaceId(globals.workspace, process.env.SUPAFLOW_WORKSPACE_ID, config) ?? null;
        const wsSource =
          globals.workspace !== undefined
            ? 'flag'
            : process.env.SUPAFLOW_WORKSPACE_ID !== undefined
              ? 'env'
              : config.workspace_id !== undefined
                ? 'config'
                : 'none';
        const verified = opts.verify
          ? await verifyStatus(config, globals, hasKey ? 'api_key' : 'oauth', wsId)
          : undefined;
        const wsName =
          wsSource === 'config'
            ? (config.workspace_name ?? null)
            : wsSource === 'none'
              ? null
              : `(from ${wsSource})`;
        const status = {
          authenticated,
          method: hasKey ? 'api_key' : hasOAuth ? 'oauth' : 'none',
          source: hasKey
            ? globals.apiKey !== undefined
              ? 'flag'
              : process.env.SUPAFLOW_API_KEY
                ? 'env'
                : 'config'
            : hasOAuth
              ? 'config'
              : 'none',
          workspace_id: wsId,
          workspace_name: wsName,
          workspace_source: wsSource,
          ...verified,
        };

        if (json) {
          printOutput(formatGetJson(status));
          return;
        }
        if (!authenticated) {
          console.log('Not authenticated. Run "supaflow auth login" or set SUPAFLOW_API_KEY.');
          return;
        }
        console.log(
          `${verified ? 'Verified' : 'Configured'} (method: ${status.method}, source: ${status.source})`,
        );
        if (verified) {
          console.log(`App: ${verified.app_url}`);
          console.log(
            verified.principal_type === 'organization_api_key'
              ? `Organization API key created by: ${verified.created_by_user_id}`
              : `User: ${verified.user_id}`,
          );
          console.log(
            verified.organization_id
              ? `Organization: ${verified.organization_name ?? '(name unavailable)'} (${verified.organization_id})`
              : 'Account: personal',
          );
        } else {
          console.log('Run "supaflow auth status --verify" to check the account and organization.');
        }
        if (wsId && verified && verified.workspace_status !== 'accessible') {
          const reason =
            verified.workspace_status === 'inaccessible'
              ? 'not found or inaccessible'
              : 'could not verify access';
          console.log(
            `Workspace: ${wsId} [source: ${wsSource}] — ${reason}. Run "supaflow workspaces list".`,
          );
        } else if (wsId) {
          console.log(
            `Workspace: ${status.workspace_name ?? '(name unavailable)'} (${wsId}) [source: ${wsSource}]`,
          );
        } else {
          console.log(
            'No workspace selected. Run "supaflow workspaces select" or set SUPAFLOW_WORKSPACE_ID.',
          );
        }
      } catch (error) {
        handleError(error, json);
      }
    });
}
