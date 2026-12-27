# @getsupaflow/cli

Manage your data pipelines, build custom Python connectors, and connect AI
assistants to [Supaflow Data](https://www.supa-flow.io) from one CLI.

- [Manage pipelines](#pipelines): connect sources and destinations, run syncs, and inspect jobs.
- [Build a Python connector](#build-a-python-connector): create, test, and package your own source integration.
- [Connect an AI assistant](#ai-assistants-mcp): use the same capabilities through the bundled MCP server.

## Command Map

| Group | Commands | What it does |
|-------|----------|-------------|
| `auth` | login, logout, status | Authenticate with browser OAuth or API key |
| `workspaces` | list, select | Choose active workspace |
| `connectors` | list, init, lock, check, test, doctor, manifest generate/check, build | Browse connectors and build Python sources or structured destinations |
| `connectors group` | register | Reserve your organization connector group |
| `connectors dev` | register, status, deploy | Register built artifacts and deploy to a local Docker agent |
| `datasources` | list, get, init, create, catalog, test, edit, delete, disable, enable, refresh | Full datasource lifecycle |
| `projects` | list, create | Manage pipeline projects |
| `pipelines` | list, get, create, edit, delete, disable, enable, sync, schema (list, add, select) | Full pipeline lifecycle |
| `schedules` | list, create, edit, delete, enable, disable, run, history | Cron-based scheduling |
| `jobs` | list, get, status, cancel, logs | Monitor and cancel async job execution |
| `agent` | start, upgrade, stop, status, logs, remove | Local Docker agent lifecycle |
| `encrypt` | (value or --file) | Encrypt sensitive values |
| `docs` | (topic), --list | Read connector and platform documentation |
| `mcp` | (stdio server) | Connect an MCP-compatible AI assistant |

## Prerequisites

| Task | Requirements |
|------|--------------|
| Run the CLI or MCP server | Node.js 20 or later. We recommend Node.js 22 or newer. Install it from [nodejs.org](https://nodejs.org/). |
| Build and test connectors locally | Python 3.14 installed, plus network access for the initial package setup. No Supaflow account, login, workspace, or running agent is needed. The CLI prepares its Python tools and project dependencies. |
| Manage Supaflow resources or register connectors | A [Supaflow account](https://app.supa-flow.io/sign-up), permitted CLI authentication, and access to the intended organization. Group reservation and connector registration require organization-admin or personal-account-owner access. |
| Deploy a connector locally | Docker and a running compatible private agent. Local deployment itself does not require CLI login. Follow the existing [Docker agent deployment guide](https://www.supa-flow.io/docs/settings/agents#deploying-a-self-hosted-docker-agent). |

## Install

```bash
npm install -g @getsupaflow/cli
```

Verify the installation:

```bash
supaflow --version
```

## Authentication

### Enable access in Supaflow first

Access is off by default. An organization administrator or personal-account owner must select the intended account, open [Settings > Admin > API Access](https://app.supa-flow.io/settings/api-access), and check **Enable API access**. Administrator status alone does not bypass the setting.

- For browser login, select **Supaflow CLI** under **OAuth applications**. API keys are not required.
- For key-based login, select **Allow API keys**. Existing keys require this setting too.

Click **Save API Access Changes**, review the permissions, then click **Save access settings**. For key-based login, you can now [create an API key](#api-keys-for-automation).

Local `supaflow mcp` uses the same CLI credentials and permissions; the hosted ChatGPT/Claude selections do not grant local CLI access. A key can be used by the CLI even when CLI OAuth is unchecked. See the [API access guide](https://www.supa-flow.io/docs/settings/api-keys#enable-api-access-first) for the permission matrix and revocation limits.

Existing system agents and OTP enrollment/recovery remain independent. The dashboard agent-deployment path can be used without enabling API access; CLI-managed operations still require permitted CLI authentication.

### Browser login

```bash
supaflow auth login
supaflow auth status
supaflow auth status --verify --json
```

Plain status reads local configuration offline. Use `--verify` or local MCP
`auth_status` with `verify: true` to check the effective credentials with the
app. The response includes `app_url`, `principal_type`, `organization_id` and
`organization_name`. A null organization ID means a personal account. An
organization API key reports its creator in `created_by_user_id` and leaves
`user_id` null. The server must support identity verification.

`verified: true` identifies the account. Check `workspace_status` separately.
Only `accessible` confirms the effective workspace ID and returns its current
name. Other outcomes are `not_selected`, `inaccessible` and `unknown`.

Login opens your browser to sign in and review the requested Supaflow permissions.
The CLI uses Authorization Code with S256 PKCE and a temporary callback bound to
`127.0.0.1`. After credentials are validated and saved, the browser confirms that
you can return to your terminal. The CLI refreshes access tokens automatically on
subsequent commands. No client secret is embedded in the CLI.

### API keys for automation

For CI, remote terminals, or other environments without a browser, create an API
key in [Settings > API Keys](https://app.supa-flow.io/settings/api-keys).
Keys are scoped to the organization active when you create them.

```bash
supaflow auth login --key <your-api-key>
# Or supply SUPAFLOW_API_KEY through your secret manager/environment.
```

Explicit `--api-key` and `SUPAFLOW_API_KEY` values override stored credentials.
Login with an API key replaces the stored OAuth login; browser login replaces a
stored API key. Credentials are stored in `~/.supaflow/config.json` with user-only
permissions (0600). OAuth refresh tokens are sensitive: protect this file like an
API key. `supaflow auth logout` removes the local credentials; it does not clear
an API key supplied through your environment or revoke the browser's Clerk session.

After authenticating, select a workspace:

```bash
supaflow workspaces list
supaflow workspaces select
```

Commands for workspace resources use the selected workspace. Local connector
authoring and deployment do not require a workspace; group reservation and
connector registration use your authenticated organization.

## AI assistants (MCP)

Use the CLI from Claude, Codex, or another MCP-compatible assistant by configuring
a local **stdio** server with command `supaflow` and argument `mcp`. Clients using
`mcpServers` JSON configuration can use:

```json
{
  "mcpServers": {
    "supaflow": {
      "command": "supaflow",
      "args": ["mcp"]
    }
  }
}
```

For other clients, use their equivalent stdio-server settings. The client must
be able to find the installed `supaflow` executable. Remote operations use your
existing CLI authentication and permissions; local connector authoring does not
require login. An AI assistant is optional: the same operations are available
as ordinary CLI commands.

CLI 0.13.0 uses MCP SDK v2. The same stdio command serves clients using
`initialize` or `server/discover`. New agent enrollment requires a client
that can show an interactive form. Review the workspace, image, API host and
job routing, then type the exact container name. Confirmation expires after
ten minutes and works once. A declined form or changed target stops enrollment.
Resuming an existing identity does not require a new enrollment form.

`supaflow mcp` automatically offers local workflow guides to clients that
support [Skills over MCP](https://skills.extensions.modelcontextprotocol.io/).
Clients can use the same tools without loading any guides. Reading a skill
grants no permissions and never counts as confirmation.

Maintainers can [regenerate the local catalog from the shared Markdown](https://github.com/supaflow-labs/supaflow-ai-plugins#check-the-mcp-skill-catalogs).

To connect ChatGPT or Claude without running a local MCP server, see the
[hosted AI integrations](https://www.supa-flow.io/agentic-data-pipelines).

## Global Flags

Every command supports these flags:

| Flag | Description |
|------|-------------|
| `--json` | Machine-readable JSON output (for agents and scripts) |
| `--workspace <id>` | Override the active workspace for this command |
| `--api-key <key>` | Override the stored API key for this command |
| `--supabase-url <url>` | Override Supabase project URL (dev/testing; requires `SUPAFLOW_SUPABASE_ANON_KEY` env var) |
| `--verbose` | Enable debug output |
| `--no-color` | Suppress ANSI colors (auto-detected when stdout is not a TTY) |

## JSON Output Contract

When `--json` is used:

- **List commands** return `{ "data": [...], "total": N, "limit": N, "offset": N }`
- **Get/create/edit commands** return the raw object
- **Errors** return `{ "error": { "code": "ERROR_CODE", "message": "..." } }` with non-zero exit code

Error codes: `NOT_AUTHENTICATED` (exit 2), `NO_WORKSPACE` (exit 2), `NOT_FOUND`, `INVALID_INPUT`, `FORBIDDEN`, `API_ERROR`, `NETWORK_ERROR`, `RATE_LIMITED` (all exit 1).

**Example: list with --json**
```json
{
  "data": [
    { "id": "8a3f1b2c-...", "name": "My Pipeline", "state": "active" }
  ],
  "total": 1,
  "limit": 25,
  "offset": 0
}
```

**Example: error with --json**
```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Pipeline \"nonexistent\" not found."
  }
}
```

---

## Connectors

List available connector types before creating datasources:

```bash
supaflow connectors list
```

### Build a Python connector

The [custom connector tutorial](https://www.supa-flow.io/docs/custom-connectors)
walks through building a source, testing it locally, and running it on a private agent.

Create a working example source, then check, test, and build it locally:

```bash
supaflow connectors init ./my-connector --template custom-source --name MY_RECORDS --group com.example
cd my-connector
supaflow connectors check
supaflow connectors test
supaflow connectors build
```

The starter discovers a `records` table and reads two example rows. Replace its
source logic and fixtures with your own API or database integration. The default
build writes `dist/supaflow-connector-my-records-python/0.1.0.dev1/`.
The group passed to local `init` does not reserve anything in your organization.

Other templates are `api-source` for a dlt-backed API source and `sql-source`
for a SQLAlchemy-backed table source. They use the same check/test/build flow.

For the structured destination preview, use CLI 0.12.0 or later and start in a separate directory.
Check that `supaflow connectors init --help` lists `custom-destination`.
Use the [local preview instructions](RELEASING.md#local-authoring-preview)
to test unpublished authoring wheels.

```bash
supaflow connectors init ./orders --template custom-destination --name ORDERS --group com.example
supaflow connectors check --project ./orders
supaflow connectors test --project ./orders
supaflow connectors build --project ./orders
```

The local MCP tool `connectors_init` accepts the same template. The generated
`DestinationHarness` maps names, stages compressed CSV, loads rows and checks
additive schema changes. The example writes JSON lines in temporary job storage.
Replace the writer and empty discovery result before deployment. Declare the
actual capabilities in `ConnectorDefinition`, regenerate the manifest, and test
the installed wheel against the target. Managed credentials belong to the agent.

### Local connector checks

Before scaffolding a project, run `supaflow connectors doctor --prerequisites --json`
or call local MCP `connectors_doctor` with `prerequisites: true`. This checks
installed uv and Python against the default template and CLI requirements,
offline and without a project, downloads or login. Require exit code zero and
`ready: true`. A template can appear in help even when its prerequisites are
missing. For custom Python requirements the interpreter must also satisfy
the requested range.

With toolchain and testkit 0.1.1, `supaflow connector test --offline` checks
the project and its locks, builds and installs the wheel in a temporary directory,
runs SDK fixture checks there, then runs project pytest from source.
The installed package uses the checked authoring environment for dependencies.
A clean runtime-only install and a real agent job remain separate checks.
CLI 0.12.0 pins toolchain and testkit 0.1.1. The older 0.1.0 bundle runs
project pytest only. Check for `--suite`
in `supaflow connectors test --help` and verify the Python packages with
`supaflow connectors doctor --project ./orders` using your project path. See [local preview instructions](RELEASING.md#local-authoring-preview)
when developing against unpublished wheels.

Use `--suite metadata`, `--suite projection`, `--suite incremental`,
`--suite destination` or `--suite schema-evolution` to iterate on one
contract from source. Use `--suite wheel` to build, import, instantiate and
exercise the available fixtures against the installed wheel. A focused run
does not run project pytest. Local MCP accepts the same names in
`connectors_test.suite`. The CLI's `--json` output includes `checks` on
success and `error.checks` for failed test runs.

Each row reports what ran. A full run fails for a failed check or no passing
pytest bodies. Review skipped counts and any `untested` rows before E2E.
A focused run also fails when its requested suite is untested or inapplicable.
Use `--live` without a suite to opt into pytest tests marked `live`.
Offline mode controls dependency access. Project code, plugins and fixture
hooks still execute locally. Use disposable data and mock external access.

Define local hooks in `tests/connector_fixture.py`. The CLI only runs
automatic connector operations when the corresponding hook is present.

- `local_source(work_dir)` is a context manager yielding a test configuration.
  `CONNECTOR_FIXTURE.sample_records_by_resource` supplies expected rows by
  resource in order. Include a sampled field that is neither a key nor a cursor for a subset read.
  `QUERY_CASES` maps resource names to lists of `(ReadRequest options, rows)`
  pairs for filters, offsets or limits. `STAGED_ROWS` maps names to expected
  CSV strings and nulls, useful for checking binary, temporal and decimal values.
- `INCREMENTAL_CASES` maps each incremental resource to ordered
  `(SyncStateRequest, expected_rows, SyncStateResponse)` triples. Include at
  least the initial and resumed windows with the prior checkpoint. Supply
  examples at both boundaries and an empty follow-up.
- `local_destination(work_dir)` yields `(config, readback)`. The callable
  `readback(target)` returns dictionaries keyed by mapped names from an
  isolated target. Set `RESET_TARGET` and, for evolution, `TYPE_CHANGE` to
  `"accept"` or `"reject"` to test a forced overwrite and a STRING to LONG
  change. The testkit exercises advertised modes and checks actual contents
  after repeated writes, rejections, additions and reselected columns.

| Command | Purpose |
|---------|---------|
| `connectors doctor` | Inspect a project, or use `--prerequisites` without `--project` to check the host before scaffolding. |
| `connectors lock` | Create or refresh dependency locks after intentional dependency changes. |
| `connectors lock --upgrade-runtime` | Explicitly upgrade the selected SDK/runtime. |
| `connectors manifest generate` | Generate canonical `connector.yaml` from the connector definition. |
| `connectors manifest check` | Check that the manifest matches the definition. |

These commands use the current directory by default; use `--project <directory>`
to select another project. Check, test, and build validate the existing locks;
they do not silently upgrade your runtime.

### Register with your organization

After building and testing, tenant administrators can reserve a connector group
and register the artifact. Personal-account owners use the same tenant
permissions. Choose your organization's group before registration: an
organization has one reserved group, which cannot be changed. The examples below
continue from the `my-connector` directory. Use your chosen group instead of
`com.example` when creating a connector you intend to register.

```bash
supaflow connectors group register com.example
supaflow connectors dev register --artifact ./dist/supaflow-connector-my-records-python/0.1.0.dev1 --json
supaflow connectors dev status <version-id> --artifact ./dist/supaflow-connector-my-records-python/0.1.0.dev1 --json
```

Registration checks the local artifact against its lock and sends the manifest
and lock to the server. The server verifies tenant ownership and canonical
metadata, then makes the version available to that tenant. Repeating registration
with the same lock returns the same version. A changed lock requires a new
development version. The response includes the version ID used by `dev status`.
Status reports `registered`, `different_artifact`, or `unavailable` through
the existing version-access RPC. Registration requires no enrolled agent.

### Deploy to a private Docker agent

Deploy the built connector to a running compatible local Docker agent:

```bash
supaflow connectors dev deploy --artifact ./dist/supaflow-connector-my-records-python/0.1.0.dev1 --name supaflow-agent
```

Deployment uses local Docker access, with no CLI login or database lookup.
JSON reports `deployment_status: prepared`, `registration_status: not_checked`
and the original `status: prepared`. Use `dev status` to verify registration.
Deployment copies the artifact into the existing connector checkout and prepares its locked
Python environment. Register before or after deployment. Registration does not
inspect an agent. Datasource and pipeline jobs find the local wheel without a
connector-libs download. A missing local connector fails the job normally.

If the exact locked SDK/runtime wheels are not already on the agent, supply
`--runtime-wheels <directory>` with those wheel files. Existing compatibility,
hash and security-policy checks still apply. Repeating an identical deployment
reuses the prepared environment; changing an artifact requires a new version.
Deployment does not start, restart or change the agent's provisioning mode.
A checkout recovery can remove locally copied artifacts; deploy them again.

### Connector catalog output

`connectors list` shows connector type (used in the `--connector` flag), display
name, and version:

```
TYPE         NAME           VERSION    CAPABILITIES
POSTGRES     PostgreSQL     1.0.46     REPLICATION_SOURCE, REPLICATION_DESTINATION
SNOWFLAKE    Snowflake      1.0.46     REPLICATION_DESTINATION, DBT_DATASOURCE, REVERSE_ETL_SOURCE
S3           S3             1.0.46     REPLICATION_DESTINATION
HUBSPOT      HubSpot        1.0.46     REPLICATION_SOURCE
...
```

---

## Datasources

Datasources are connections to external systems (databases, APIs, cloud storage). Each datasource stores encrypted connection credentials.

### Creating a Datasource

Datasource creation is a two-step process: scaffold an env file, then create from it.

**Step 1: Scaffold the env file**

```bash
supaflow datasources init --connector postgres --name "My Postgres"
# Creates: my_postgres.env

# Or specify an output file path
supaflow datasources init --connector postgres --name "My Postgres" --output my_source.env
```

The generated file contains all connector properties with annotations:

```env
# Supaflow Datasource: My Postgres
# Connector: POSTGRES
# API Name: my_postgres
# Description: PostgreSQL datasource

# === Authentication ===

# Database Host (required)
host=
# Database Port (required, default: 5432)
port=5432
# Database Name (required)
database=
# Username (required)
username=
# Password (required, sensitive)
# Single-line values only. For PEM keys or multiline JSON, use ${VAR}.
# To encrypt a single-line value here, run: supaflow encrypt --file <this-file>
password=
```

**Step 2: Fill in values and create**

> **Each value must fit on one line.** Do not paste a PEM key or formatted JSON into
> this file. Quotes do not make a value multiline. The CLI keeps them as part of the value.

For a multiline secret, load it into an environment variable in your shell.

```bash
export PRIVATE_KEY="$(cat key.pem)"
```

Reference the variable in the generated env file.

```env
privateKey=${PRIVATE_KEY}
```

The CLI rejects malformed lines before changing the file or submitting datasource
credentials. It cannot detect a continuation line that itself looks like `KEY=value`,
so check that each value is on one line. Keys can contain ASCII letters, digits,
underscores, dots and hyphens. The CLI ignores blank lines and lines starting with `#`.

For the PostgreSQL example above, use shell variables for the username and password.

```env
host=db.example.com
port=5432
database=mydb
username=${DB_USER}
password=${DB_PASSWORD}
```

Then create the datasource. This validates the file, saves a draft, and tests its saved connection. If testing fails, retry the same ID with `datasources test` or correct its settings with `datasources edit`:

```bash
supaflow datasources create --from my_postgres.env
# Testing connection... (this may take up to a minute)
# Connection successful.
# Datasource "My Postgres" created. ID: 8a3f1b2c-...
```

Before submission, the CLI replaces single-line plaintext values in sensitive fields with
`enc:` values in the file. Environment variable references stay in place.

### Browsing Discovered Objects

After a datasource is created, the platform discovers its schema (tables, objects). View and export them:

```bash
# List discovered objects
supaflow datasources catalog my_postgres

# Export as JSON for pipeline creation
supaflow datasources catalog my_postgres --output objects.json

# Trigger a fresh discovery first
supaflow datasources catalog my_postgres --refresh --output objects.json
```

The exported `objects.json` can be edited (toggle `"selected": false` for objects to exclude) and passed to `pipelines create --objects`.

### Other Datasource Commands

```bash
supaflow datasources list                          # List all datasources
supaflow datasources get <identifier>              # View details + config (by UUID or api_name)
supaflow datasources get <identifier> --output <file>  # Export config as env file (for editing)
supaflow datasources test <identifier>             # Re-test connection
supaflow datasources edit <identifier> --from <file>  # Update settings (disabled datasources save without testing)
supaflow datasources disable <identifier>          # Set state to inactive
supaflow datasources enable <identifier>           # Set state to active
supaflow datasources refresh <identifier>          # Trigger schema refresh
supaflow datasources delete <identifier>           # Soft delete
```

### Encrypting Sensitive Values

Encrypt a single value or sensitive fields in an env file.

```bash
# Encrypt one value
supaflow encrypt "my-secret"
# Output: enc:eyJ2IjoxLC...

# Encrypt single-line plaintext values in sensitive fields
supaflow encrypt --file my_postgres.env
# Encrypted 1 sensitive field in my_postgres.env (password)
```

`encrypt --file` encrypts single-line plaintext values in sensitive fields. It does not
encrypt `${VAR}` references, comments or fields that are not marked sensitive. Check the
file before sharing or committing it.

The `enc:` prefix is recognized by `datasources create` and `datasources edit` -- encrypted values are passed through to the server without re-encryption.

Connector FILE properties (such as a service-account JSON key) are Base64-encoded before
submission or encryption by `datasources create`, `datasources edit`, and `encrypt --file`,
matching the web app. You can supply raw file content through an environment variable;
existing canonical Base64 values are preserved without double encoding. Use `raw:` before
literal content that could itself be mistaken for Base64 (for example, `raw:test`). FILE
values contain file content, not a filesystem path.

Existing `enc:` values are opaque to the CLI and remain unchanged. To correct an older
encrypted FILE value containing raw content, replace it with the original content and
run `encrypt --file` or `datasources edit` again. The generic `encrypt <value>` command has
no connector schema, so FILE content must already be Base64 when using that command.

---

## Projects

Pipelines belong to projects. A project defines the destination warehouse (Snowflake, S3, etc.) that all its pipelines write to.

```bash
# List projects
supaflow projects list

# Create a project (destination is the warehouse datasource)
supaflow projects create --name "My Project" --destination snowflake_prod
```

The `--destination` flag accepts a datasource UUID or api_name. Optional: `--type <type>` (values: `pipeline`, `transformation`; default: `pipeline`).

---

## Pipelines

Pipelines move data from a source datasource to a destination (defined by the project). Each pipeline selects which objects (tables) to sync and how.

### Creating a Pipeline

```bash
# Minimal: create with all available discovered objects selected
supaflow pipelines create \
  --name "Postgres to Snowflake" \
  --source my_postgres \
  --project my_project

# With specific object selection
supaflow pipelines create \
  --name "Postgres to Snowflake" \
  --source my_postgres \
  --project my_project \
  --objects objects.json

# With custom pipeline config
supaflow pipelines create \
  --name "Postgres to Snowflake" \
  --source my_postgres \
  --project my_project \
  --objects objects.json \
  --config pipeline-config.json
```

The `--source` and `--project` flags accept UUID or api_name. The destination is resolved from the project's warehouse datasource.

**What happens during create:**
1. Resolves source, destination, and project
2. Fetches the active pipeline version
3. Merges config defaults with any overrides from `--config`
4. Inserts the pipeline in draft state
5. Triggers schema discovery on the source
6. Saves object selections (all available objects if `--objects` not provided)
7. Activates the pipeline

### Object Selection File

Generate with `datasources catalog --output`:

```json
[
  { "fully_qualified_name": "public.accounts", "selected": true, "fields": null },
  { "fully_qualified_name": "public.contacts", "selected": true, "fields": null },
  { "fully_qualified_name": "public.internal_logs", "selected": false, "fields": null }
]
```

- `selected: true` includes the object in the pipeline
- `selected: false` excludes it
- `fields: null` syncs all fields (recommended). To preserve or edit field-level selections, use `pipelines schema list --with-fields --json` or provide an array of `{ "name": "field_name", "selected": true/false, "primary_key": false, "cursor_field": false }`.

### Pipeline Config File

Override pipeline defaults with a JSON file:

```json
{
  "ingestion_mode": "HISTORICAL",
  "load_mode": "TRUNCATE_AND_LOAD",
  "schema_evolution_mode": "BLOCK_ALL",
  "perform_hard_deletes": true
}
```

Only include fields you want to override. Unspecified fields use defaults:

| Setting | Default | Options |
|---------|---------|---------|
| `pipeline_type` | `REPLICATION` | `REPLICATION`, `ACTIVATION` |
| `ingestion_mode` | `HISTORICAL_PLUS_INCREMENTAL` | `HISTORICAL`, `INCREMENTAL`, `HISTORICAL_PLUS_INCREMENTAL` |
| `load_mode` | `MERGE` | `MERGE`, `APPEND`, `TRUNCATE_AND_LOAD`, `OVERWRITE` |
| `error_handling` | `MODERATE` | `STRICT`, `MODERATE` |
| `schema_evolution_mode` | `ALLOW_ALL` | `ALLOW_ALL`, `BLOCK_ALL`, `COLUMN_LEVEL_ONLY` |
| `destination_table_handling` | `MERGE` | `MERGE`, `FAIL`, `DROP` |
| `perform_hard_deletes` | `false` | `true`, `false` |
| `full_sync_frequency` | `WEEKLY` | `NEVER`, `DAILY`, `WEEKLY`, `MONTHLY`, `EVERY_RUN` |
| `full_resync_frequency` | `NEVER` | `NEVER`, `DAILY`, `WEEKLY`, `MONTHLY` |

Note: `ACTIVATION` pipelines always use `BLOCK_ALL` schema evolution (enforced by the CLI).

### Running a Pipeline

```bash
# Incremental sync (default)
supaflow pipelines sync <identifier>

# Full resync (reset cursors, re-sync all data)
supaflow pipelines sync <identifier> --full-resync

# Full resync + drop and recreate destination tables
supaflow pipelines sync <identifier> --full-resync --reset-target
```

The sync command returns a job ID. Monitor it with lightweight polling, then get full details:

```bash
# Poll job.id, job.status, job.statusMessage, and job.updatedAt
supaflow jobs status <job-id> --summary --json

# Full details with per-object metrics (after job completes)
supaflow jobs get <job-id>
```

### Managing Schemas

View and update which objects a pipeline syncs:

```bash
# List selected objects
supaflow pipelines schema list <identifier>

# List all objects only when you need currently deselected objects
supaflow pipelines schema list <identifier> --all

# Include field-level selections for currently selected objects
supaflow pipelines schema list <identifier> --with-fields --json > objects.json

# Include deselected objects only when you need to add them in bulk
supaflow pipelines schema list <identifier> --all --json > objects.json

# Add a single object by name (no file needed)
supaflow pipelines schema add <identifier> <object-name>

# Update selections from a JSON file
supaflow pipelines schema select <identifier> --from objects.json

# Roundtrip selected objects: export, edit, re-import
supaflow pipelines schema list <identifier> --with-fields --json > objects.json
# Edit objects.json (for example, set selected: false or adjust field flags)
supaflow pipelines schema select <identifier> --from objects.json
```

Schema list JSON omits `fields` by default. With `--with-fields`, `null` means
field data was unavailable and `[]` means the returned field list was empty.
Use `--with-fields` to inspect exclusions before editing a selection.

Field exports preserve `deleted` when the source metadata supplies it. A field
can retain `selected: true` as saved intent while `deleted: true` means it is no
longer active. The deletion flag is source metadata; editing it does not restore
a deleted source field.

### Other Pipeline Commands

```bash
supaflow pipelines list                            # List all pipelines
supaflow pipelines list --state active             # Filter by state
supaflow pipelines get <identifier>                # View details
supaflow pipelines edit <identifier> --config <file>  # Update config
supaflow pipelines edit <identifier> --name "New Name"  # Update name
supaflow pipelines edit <identifier> --description "..."  # Update description
supaflow pipelines list --sort last_sync_at --order desc  # Sort by last sync
supaflow pipelines list --limit 10 --offset 0     # Paginate results
supaflow pipelines disable <identifier>            # Set state to inactive
supaflow pipelines enable <identifier>             # Set state to active
supaflow pipelines delete <identifier>             # Soft delete (prompts for confirmation)
supaflow pipelines delete <identifier> --yes       # Soft delete (skip confirmation)
```

---

## Schedules

Schedules trigger pipelines (or tasks/orchestrations) on a cron schedule.

### Creating a Schedule

```bash
supaflow schedules create \
  --name "Hourly Sales Sync" \
  --pipeline sales_to_snowflake \
  --cron "0 * * * *" \
  --timezone "America/New_York" \
  --description "Sync sales data every hour"
```

The `--cron` flag takes a standard 5-field cron expression (minute, hour, day-of-month, month, day-of-week). All schedules execute in UTC. The `--timezone` is for display purposes.

Common cron patterns:

| Pattern | Cron | Description |
|---------|------|-------------|
| Every hour | `0 * * * *` | At minute 0 of every hour |
| Every 6 hours | `0 */6 * * *` | At minute 0 every 6 hours |
| Daily at midnight | `0 0 * * *` | At 00:00 UTC |
| Daily at noon | `0 12 * * *` | At 12:00 UTC |
| Weekdays at 9am | `0 9 * * 1-5` | Mon-Fri at 09:00 UTC |
| Weekly on Sunday | `0 0 * * 0` | Sunday at 00:00 UTC |

### Other Schedule Commands

```bash
supaflow schedules list                            # List all schedules
supaflow schedules list --state active             # Filter by state
supaflow schedules edit <identifier> --cron "0 2 * * *"  # Update cron
supaflow schedules edit <identifier> --name "New Name" --description "Updated"  # Update metadata
supaflow schedules edit <identifier> --timezone "UTC"  # Change display timezone
supaflow schedules edit <identifier> --pipeline other_pipeline  # Change target
supaflow schedules disable <identifier>            # Pause the schedule
supaflow schedules enable <identifier>             # Resume the schedule
supaflow schedules run <identifier>                # Trigger immediate execution
supaflow schedules history <identifier>            # View execution history
supaflow schedules history <identifier> --limit 20 # More history entries
supaflow schedules delete <identifier>             # Soft delete
```

---

## Jobs

Jobs are async execution records for pipeline syncs, datasource tests, and schema refreshes. Every `pipelines sync`, `datasources create`, `datasources test`, and `datasources refresh` command creates a job.

```bash
# List recent jobs
supaflow jobs list

# Filter by status, type, or pipeline
supaflow jobs list --filter status=running
supaflow jobs list --filter status=failed
supaflow jobs list --filter type=pipeline_run
supaflow jobs list --filter pipeline=<pipeline-uuid>

# Lightweight status check (for polling)
supaflow jobs status <job-id> --summary

# Cancel a queued, picked, or running job
supaflow jobs cancel <job-id>

# Full details with per-object metrics (after terminal state)
supaflow jobs get <job-id>
```

Job details show the three-stage pipeline execution:

```
Job:      13cfe303-c67e-...
Type:     pipeline_run
Status:   completed
Duration: 58s

Object Details:
OBJECT                    INGESTION   STAGING     LOADING     ROWS
public.accounts           completed   completed   completed   14
public.contacts           completed   completed   completed   16
public.tasks              completed   completed   completed   3
```

Each object goes through ingestion (read from source), staging (write to temp), and loading (merge into destination).

```bash
# View job response/logs
supaflow jobs logs <job-id>
```

`jobs cancel` makes one atomic cancellation RPC call. On success, JSON output is
`{ "id": "<job-id>", "job_status": "cancelled" }`. The command returns an error
when the job is already terminal, inaccessible, or missing.

---

## Agents (Local Docker)

Run a private Supaflow agent on your own machine or server. For a new identity, check the target first. In your own interactive terminal, run the second command and type the exact name when prompted.

```bash
supaflow agent status --name warehouse --json
supaflow agent start --name warehouse --enroll --no-approve
```

`start` checks dependencies first (docker binary, daemon, ~5 GB free disk, image availability), then does the right thing for the current state:

- For an unused name, review the workspace, image, API host, persistent volume and routing choice before confirming enrollment. This requires organization-admin access. A changed name or plan needs a new review and confirmation.
- To resume, omit `--enroll` and run `supaflow agent start --name warehouse --no-approve --json`. Verify the agent ID and registration in the start result. A resume cannot create a new identity, and enrollment refuses an existing container or volume.
- For a stopped container, the CLI restarts it with its existing identity and approval state.
- If only the identity volume remains, the CLI recreates the container using that identity.

When resuming, both `agent start` and local MCP `agent_start` wait for a new registration or a newer heartbeat from the same agent before reporting success or approving jobs. A pending agent can reconnect while still awaiting approval. If the container exits, restarts during verification, or the wait times out, preserve the volume. Check `agent status` and `agent logs` before taking further action. A pending identity can expire while its registration is still visible. Check Settings > Agents before attempting a new enrollment.

| Command | What it does |
|---------|-------------|
| `agent start` | Resume or request interactive enrollment with `--enroll`. Options include `--name`, `--image`, `--api-url`, `--approve` / `--no-approve` and `--timeout`. |
| `agent upgrade` | CLI 0.5.0+: pull and replace the container while preserving its identity/keystore volume; verify startup and attempt to restore the previous immutable image on failure (`--no-pull` installs an already-built local image) |
| `agent stop` | Stop the container; identity preserved |
| `agent status` | Selected workspace, container, identity volume and tenant registration. Add `--check-purge` to preview retirement safety. |
| `agent logs` | Container logs (`-f/--follow`, `--tail <n>`) |
| `agent remove` | Force-remove the container and retain the identity volume by default |

Notes:

- `--name` runs multiple agents side by side; the identity volume is named `<name>-data`.
- `start` explicitly creates and labels the named data volume before enrollment. It refuses to replace an existing container that uses a different image; use `upgrade` for image changes.
- `upgrade` is available in CLI 0.5.0+. It preserves the container's saved `SUPAFLOW_API_URL`, validates the persisted identity before replacement, and verifies the replacement starts. A legacy container without that environment value requires `--api-url` explicitly. If startup fails, the CLI automatically attempts to restore the exact previous image while keeping the identity volume intact.
- `agent status` reports `workspace_id`, `identity_volume_exists`, `identity_state` and `agent_registration_status`. A missing container can still have a retained identity. The read-only volume probe uses the locally cached `supaflow/supaflow-agent:latest` image without pulling it. An unavailable probe leaves identity unknown. A missing identity file can coexist with a keystore. A hidden registration never proves deactivation.
- Both start and status report the current **agent registration status**. The raw lifecycle values `approved` and `active` both map to `approved`. The values `registered` and `pending_approval` map to `pending_approval`. Check connectivity separately. A status of `not_checked`, `unknown` or `not_visible` cannot establish whether an agent is registered.
- A successful `agent start` or `agent_start` includes the verified status after registration and any requested approval. Use that result directly. A parallel status request can observe the agent before recovery completes.
- On start and status, `can_receive_jobs` describes eligibility for new jobs at the time of the check. Only a running, active agent with a connected or idle session and a recent heartbeat for the current container run is eligible. Delivery still depends on workload and capacity. When eligibility is false or unknown (`null`), `reason` explains why. An agent can lose connectivity while work is still running.
- For CLI JSON and local MCP consumers, replace the old start result's `approved` boolean with `approval_granted_by_request` to tell whether this call granted approval. Use `agent_registration_status` for the current state. An agent that was already approved can return `"agent_registration_status": "approved"` and `"approval_granted_by_request": false` together.
- Unattended CLI calls, piped answers and `--json` cannot authorize fresh enrollment. Scripts can still resume existing agents. Preserve an unreadable volume for recovery and choose another name for a new identity. JSON removal requires `--yes`.
- For local MCP, first review `agent_status` with the user. After approval, request `agent_start` with the exact `name`, `enroll: true` and `approve: false` to leave the new identity pending. The client asks the operator to type the container name. If the client lacks form support, the operator can enroll interactively in their own terminal. Stop on cancellation or refusal. Omit `enroll` to resume an existing identity, which retains its approval.

### Retire a Docker agent

For ordinary removal the volume survives. To enroll another agent independently, use an unused name. Before permanently deleting an identity, review the key dependencies in **Settings > Agents**. Keep the existing agent online through any required migration and deactivate it separately.

Run `supaflow agent status --name NAME --check-purge --json` as an organization administrator. Require `purge_ready: true` and review the agent ID. A blocked check returns `purge_blocker`. Once the user confirms identity loss for that ID, use `supaflow agent remove --name NAME --purge --confirm-agent-id AGENT_ID`. The CLI repeats the checks before deleting anything. It blocks on unverifiable identity, dependencies without a replacement, or a current private key without an eligible agent.

Local MCP accepts `check_purge: true` on `agent_status`. After explicit user confirmation, `agent_remove` requires matching `name` and `confirm_name`. Purge also requires `purge: true` and `confirm_agent_id`.

## End-to-End Example

Set up a complete data pipeline from scratch:

```bash
# 1. Authenticate and select workspace
supaflow auth login
supaflow workspaces select

# 2. See available connectors
supaflow connectors list

# 3. Create source datasource
supaflow datasources init --connector postgres --name "Production DB"
# Edit production_db.env with connection details
supaflow datasources create --from production_db.env

# 4. Create destination datasource
supaflow datasources init --connector snowflake --name "Data Warehouse"
# Edit data_warehouse.env with connection details
supaflow datasources create --from data_warehouse.env

# 5. Create a project (ties pipelines to a destination)
supaflow projects create --name "Analytics" --destination data_warehouse

# 6. Browse source objects and select what to sync
supaflow datasources catalog production_db --output objects.json
# Edit objects.json to select/deselect tables

# 7. Create the pipeline
supaflow pipelines create \
  --name "Production to Warehouse" \
  --source production_db \
  --project analytics \
  --objects objects.json

# 8. Run the first sync
supaflow pipelines sync production_to_warehouse

# 9. Monitor the job
supaflow jobs get <job-id>

# 10. Schedule recurring syncs
supaflow schedules create \
  --name "Hourly Sync" \
  --pipeline production_to_warehouse \
  --cron "0 * * * *"
```

---

## Identifiers

Most commands accept either a **UUID** or an **api_name** as the identifier:

```bash
# These are equivalent
supaflow pipelines get 8a3f1b2c-4d5e-6f7a-8b9c-0d1e2f3a4b5c
supaflow pipelines get production_to_warehouse
```

Schedules resolve by **name** or **UUID** (not api_name), since schedule names are unique per workspace. All other resources resolve by `api_name` or UUID.

## Troubleshooting

**Access denied after sign-in or with an existing key** -- Verify the intended account, administrator role, and saved [API access settings](#enable-access-in-supaflow-first). Both **Enable API access** and the relevant method (**Supaflow CLI** OAuth or **Allow API keys**) must be enabled. A connected browser session or locally configured credential is not proof that remote access is allowed. Disabling blocks new exchanges; previously issued general-purpose tokens may remain valid for up to one hour.

**"Not authenticated"** -- Run `supaflow auth login` or set `SUPAFLOW_API_KEY`. If using an API key, verify it hasn't been revoked in the web app.

**"No workspace selected"** -- Run `supaflow workspaces select`. For scripts, set `SUPAFLOW_WORKSPACE_ID`.

**"Invalid, revoked, or expired API key"** -- The API key was revoked or the Clerk organization changed. Create a new key in **Settings > API Keys**.

**"Bootstrap endpoint unavailable"** -- The CLI can't reach `app.supa-flow.io` to exchange your API key for a session token. Check your network. For local development, you can bypass the bootstrap endpoint by setting `SUPAFLOW_SUPABASE_URL` and `SUPAFLOW_SUPABASE_ANON_KEY` -- but note that `SUPAFLOW_API_KEY` must then be a valid Supabase JWT (not an `ak_` API key), since the bootstrap token-exchange step is skipped. This path is intended for development and testing against local or custom Supabase instances, not as a general fallback.

**"configs cannot be NULL or empty"** -- The datasource test command reads stored configs. If the datasource was created with empty configs, edit it first with valid connection details.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `SUPAFLOW_API_KEY` | API key (alternative to `supaflow auth login`) |
| `SUPAFLOW_WORKSPACE_ID` | Workspace ID (alternative to `supaflow workspaces select`) |
| `SUPAFLOW_APP_URL` | Override app URL (default: `https://app.supa-flow.io`) |
| `SUPAFLOW_SUPABASE_URL` | Override Supabase URL (dev/testing) |
| `SUPAFLOW_SUPABASE_ANON_KEY` | Override Supabase anon key (dev/testing) |

## Documentation and support

- [CLI documentation](https://www.supa-flow.io/docs/cli)
- [Building custom connectors](https://www.supa-flow.io/docs/custom-connectors)
- [AI integrations](https://www.supa-flow.io/agentic-data-pipelines)
- [Private Docker agent deployment](https://www.supa-flow.io/docs/settings/agents#deploying-a-self-hosted-docker-agent)
- [Security and architecture](https://www.supa-flow.io/security)
- [Python connector SDK](https://pypi.org/project/supaflow-python-sdk/)

For help, contact [support@supa-flow.io](mailto:support@supa-flow.io).

## Maintainer Documentation

See [RELEASING.md](RELEASING.md) for the npm release process, browser-based CLI authentication, failure recovery, and post-release verification.

## License

MIT
