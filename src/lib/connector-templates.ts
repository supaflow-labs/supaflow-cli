/**
 * SDK/testkit versions are exact canonical versions from selected wheel metadata,
 * never PEP 508 requirements or marker fragments. Init must validate this
 * selection and the rendered project through Python before publishing staging.
 */
export interface CustomSourceTemplateInput {
  connectorName: string;
  displayName: string;
  groupId: string;
  version: string;
  requiresPython: string;
  sdkVersion: string;
  testkitVersion: string;
}

const projectIgnore =
  '.venv/\n__pycache__/\n.pytest_cache/\nbuild/\ndist/\n*.egg-info/\n.supaflow/state/\n.supaflow-manifest-*/\n.env*\n!.env.example\n';
const TEMPLATE_ID = 'custom-source';
const API_TEMPLATE_ID = 'api-source';
const SQL_TEMPLATE_ID = 'sql-source';

export interface ApiSourceTemplateInput extends CustomSourceTemplateInput {
  /** Exact canonical version of the selected public runtime wheel. */
  runtimeVersion: string;
}

function projectNames(connectorName: string) {
  const localName = connectorName.toLowerCase();
  return {
    localName,
    moduleName: `supaflow_connector_${localName}`,
    distribution: `supaflow-connector-${localName.replaceAll('_', '-')}-python`,
  };
}

function definitionIdentity(input: CustomSourceTemplateInput): string {
  // Source spelling only: the SDK validates the group and canonical type.
  const field =
    input.groupId === 'io.supaflow' || input.groupId.startsWith('io.supaflow.')
      ? 'connector_type'
      : 'connector_name';
  return `${field}=${JSON.stringify(input.connectorName)}`;
}

function projectMetadata(
  input: CustomSourceTemplateInput,
  templateId: string,
  runtimeVersion?: string,
  additionalDependencies: readonly string[] = [],
): string {
  const { localName, moduleName, distribution } = projectNames(input.connectorName);
  const dependencies = [`supaflow-python-sdk==${input.sdkVersion}`];
  if (runtimeVersion !== undefined)
    dependencies.push(`supaflow-connector-runtime==${runtimeVersion}`);
  dependencies.push(...additionalDependencies);
  return `[build-system]
requires = ["setuptools>=77"]
build-backend = "setuptools.build_meta"

[project]
name = ${JSON.stringify(distribution)}
version = ${JSON.stringify(input.version)}
requires-python = ${JSON.stringify(input.requiresPython)}
dependencies = ${JSON.stringify(dependencies)}

[project.entry-points."supaflow.connectors"]
${localName} = ${JSON.stringify(`${moduleName}.connector:Connector`)}

[tool.supaflow.connector]
template = ${JSON.stringify(templateId)}
group_id = ${JSON.stringify(input.groupId)}

[dependency-groups]
dev = ["pytest>=8", ${JSON.stringify(`supaflow-connector-testkit~=${input.testkitVersion}`)}]

[tool.setuptools.packages.find]
where = ["src"]
namespaces = false

[tool.pytest.ini_options]
testpaths = ["tests"]
pythonpath = ["src"]
`;
}

/** Pure project data; init owns staging, locks, canonical manifest and provenance. */
export function renderCustomSourceTemplate(input: CustomSourceTemplateInput): {
  templateId: typeof TEMPLATE_ID;
  templateVersion: 1;
  files: Record<string, string>;
} {
  const fields = [
    'connectorName',
    'displayName',
    'groupId',
    'version',
    'requiresPython',
    'sdkVersion',
    'testkitVersion',
  ] as const;
  if (
    !/^[A-Z_][A-Z0-9_]*$/.test(input.connectorName) ||
    fields.some((key) => typeof input[key] !== 'string' || !input[key].trim())
  ) {
    throw new Error('Provide a canonical local connector name and nonempty template metadata');
  }
  const { moduleName } = projectNames(input.connectorName);
  // Quoting keeps author text inside string syntax. Python owns semantic
  // Unicode/version/range validation before a staged project is published.
  const literal = JSON.stringify;
  return {
    templateId: TEMPLATE_ID,
    templateVersion: 1,
    files: {
      '.gitignore': projectIgnore,
      'README.md': `# Custom source connector

This MVP source has a required recordPrefix connection property and two local
records. Replace source.py with your source access, update schemas.py, and update expected rows in
tests/connector_fixture.py. Keep credentials
out of source files and fixtures. The tests use local sample data and never
connect to a live service.

pyproject.toml owns package identity, dependencies and Python compatibility.
The definition declares only its local connector name; the toolchain derives
the namespaced type from the group. Registration checks group ownership;
local deployment copies and prepares the built artifact.

After initialization, use supaflow connectors check, test and build. Ordinary
checks and builds reject stale locks; use the explicit lock command after a
dependency change. A successful local build is not deployment approval.
`,
      'pyproject.toml': projectMetadata(input, TEMPLATE_ID),
      [`src/${moduleName}/__init__.py`]: '',
      [`src/${moduleName}/source.py`]: `"""Replace this finite example with your source's record iterator."""


def records(prefix):
    yield {"id": f"{prefix}-1", "note": "quoted, text"}
    yield {"id": f"{prefix}-2", "note": None}
`,
      [`src/${moduleName}/schemas.py`]: `from supaflow_python_sdk.models import SchemaFieldInfo, SchemaObjectInfo


def records_object():
    return SchemaObjectInfo(
        name="records", type="TABLE", fully_qualified_name="records", path_segments=("records",),
        incremental_strategy="UNSUPPORTED", identity_strategy="SOURCE_KEY",
        fields=[SchemaFieldInfo(
            "id", "STRING", original_data_type="text", cursor_capable=False,
            primary_key_capable=True, source_primary_key=True,
        ), SchemaFieldInfo("note", "STRING", original_data_type="text",
                           cursor_capable=False, primary_key_capable=False)],
    )
`,
      [`src/${moduleName}/connector.py`]: `from supaflow_python_sdk import BaseConnector, ConnectorDefinition, ConnectorProperty
from supaflow_python_sdk.errors import ErrorType, fail
from supaflow_python_sdk.models import InitResult, ReadResult, ReadStatistics, SchemaResult

from .schemas import records_object
from .source import records


class Connector(BaseConnector):
    DEFINITION = ConnectorDefinition(
        ${literal(input.displayName)}, ${definitionIdentity(input)},
        vendor=${literal(input.displayName)}, description="A custom source connector",
        properties=(ConnectorProperty(
            name="recordPrefix", label="Record prefix", type="STRING", required=True,
            description="Prefix used in the sample record IDs", default_value="example",
        ),),
        icon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>',
    )

    def init(self, request):
        prefix = request.config.get("recordPrefix")
        if not isinstance(prefix, str) or not prefix.strip():
            fail(ErrorType.CONFIGURATION, "recordPrefix must be a nonempty string")
        return InitResult(product_name=${literal(input.displayName)}, product_version="1")

    def schema(self, request):
        return SchemaResult(objects=[records_object()])

    def read(self, request):
        if request.object_metadata is None or request.object_metadata.name != "records":
            fail(ErrorType.CONFIGURATION, "Select the records object")
        if request.record_emitter is None:
            fail(ErrorType.CONFIGURATION, "A record emitter is required")
        for record in records(request.config["recordPrefix"]):
            request.record_emitter.emit({field.name: record[field.name] for field in request.object_metadata.fields})
        emitted = request.record_emitter.complete()
        return ReadResult(status="COMPLETED", statistics=ReadStatistics(records_read=emitted.records_emitted))

    def stage(self, request):
        fail(ErrorType.UNSUPPORTED, "This connector supports source operations only")
`,
      'tests/connector_fixture.py': `from supaflow_python_testkit import ConnectorFixture

CONNECTOR_FIXTURE = ConnectorFixture(
    config={"recordPrefix": "example"},
    sample_records_by_resource={"records": [
        {"id": "example-1", "note": "quoted, text"}, {"id": "example-2", "note": None},
    ]},
)


STAGED_ROWS = CONNECTOR_FIXTURE.sample_records_by_resource


def local_source(work_dir):
    from contextlib import nullcontext
    return nullcontext(CONNECTOR_FIXTURE.config)
`,
      'tests/test_connector.py': `from supaflow_python_sdk.errors import ConnectorException, ErrorType
from ${moduleName}.connector import Connector
from supaflow_python_testkit import ConnectorHarness
from connector_fixture import CONNECTOR_FIXTURE


def test_source_lifecycle(tmp_path):
    harness = ConnectorHarness(Connector, dict(CONNECTOR_FIXTURE.config), work_dir=str(tmp_path))
    try:
        assert harness.run_init().product_name == ${literal(input.displayName)}
        schema = harness.run_schema()
        assert [obj.name for obj in schema.objects] == ["records"]
        obj, = schema.objects
        assert obj.identity_strategy == "SOURCE_KEY"
        assert [(field.name, field.canonical_type, field.source_primary_key) for field in obj.fields] == [
            ("id", "STRING", True), ("note", "STRING", None),
        ]
        # A second schema request is the same operation used for schema refresh.
        assert harness.run_schema() == schema
        result, emitted = harness.run_read("records")
        assert result.status == "COMPLETED"
        assert result.statistics.records_read == len(emitted)
        assert emitted == list(CONNECTOR_FIXTURE.sample_records_by_resource["records"])
    finally:
        harness.close()


def test_connection_properties(tmp_path):
    property_, = Connector.get_definition().properties
    assert (property_.name, property_.type, property_.required) == ("recordPrefix", "STRING", True)
    assert property_.default_value == CONNECTOR_FIXTURE.config["recordPrefix"]
    for invalid in ({}, {"recordPrefix": ""}, {"recordPrefix": " "}, {"recordPrefix": 1}):
        harness = ConnectorHarness(Connector, invalid, work_dir=str(tmp_path))
        try:
            try:
                harness.run_init()
            except ConnectorException as error:
                assert error.error.type == ErrorType.CONFIGURATION
            else:
                raise AssertionError("Connection test must reject an invalid recordPrefix")
        finally:
            harness.close()


def test_read_uses_connection_properties(tmp_path):
    harness = ConnectorHarness(Connector, {"recordPrefix": "another"}, work_dir=str(tmp_path))
    try:
        harness.run_schema()
        result, records = harness.run_read("records")
        assert result.status == "COMPLETED"
        assert records == [{"id": "another-1", "note": "quoted, text"}, {"id": "another-2", "note": None}]
    finally:
        harness.close()
`,
    },
  };
}

/** Runtime-backed source project data; public adapter owns normalization. */
export function renderApiSourceTemplate(input: ApiSourceTemplateInput): {
  templateId: typeof API_TEMPLATE_ID;
  templateVersion: 1;
  files: Record<string, string>;
} {
  if (typeof input.runtimeVersion !== 'string' || !input.runtimeVersion.trim()) {
    throw new Error('Provide the exact selected runtime version');
  }
  const base = renderCustomSourceTemplate(input);
  const { moduleName } = projectNames(input.connectorName);
  return {
    templateId: API_TEMPLATE_ID,
    templateVersion: 1,
    files: {
      ...base.files,
      'pyproject.toml': projectMetadata(input, API_TEMPLATE_ID, input.runtimeVersion),
      'tests/connector_fixture.py': `from contextlib import contextmanager
from copy import deepcopy
from unittest.mock import patch
from supaflow_python_testkit import ConnectorFixture

CONNECTOR_FIXTURE = ConnectorFixture(
    config={}, sample_records_by_resource={"records": [{"id": "example-1", "note": "quoted, text"}]},
)


@contextmanager
def local_source(work_dir):
    from ${moduleName} import source
    rows = CONNECTOR_FIXTURE.sample_records_by_resource["records"]
    with patch.object(source, "records", side_effect=lambda config: iter(deepcopy(rows))):
        yield CONNECTOR_FIXTURE.config
`,
      'README.md': `# API source connector

This template uses the public Supaflow source adapter and one finite example
resource. Replace source.py records(config) with source access, update schemas.py,
and update expected rows in tests/connector_fixture.py. Keep default unit tests
mocked as shown; live source tests must be separate and explicitly enabled.
Never put credentials in source or committed fixtures.

pyproject.toml owns version, group, entry point and dependency pins. The definition
declares its local name, resources and normalization flags. Package binding
derives its full connector type;
registration checks group ownership; local deployment copies and prepares the artifact.

After initialization, use supaflow connectors check, test and build. Refresh
dependencies with the explicit lock command; ordinary checks/builds do not repair
locks or select another runtime. A local build does not grant deployment approval.
`,
      [`src/${moduleName}/schemas.py`]: `from supaflow_connector import ConnectorResource

RESOURCES = (
    ConnectorResource(
        name="records", mode="full_refresh", primary_key="id",
        static_fields=(("id", "text"), ("note", "text")), schema_strategy="static_only",
    ),
)
`,
      [`src/${moduleName}/source.py`]: `"""Keep source acquisition here so unit tests can supply finite sample rows."""
import dlt


def records(config):
    yield {"id": "example-1", "note": "quoted, text"}


def create_source(resource_name, config, selected_fields=None):
    def projected():
        for row in records(config):
            if selected_fields is None:
                yield row
            else:
                yield {name: value for name, value in row.items() if name in selected_fields}

    @dlt.source(name="example_source")
    def source():
        return dlt.resource(projected(), name=resource_name, primary_key="id")
    return source()
`,
      [`src/${moduleName}/connector.py`]: `from supaflow_connector import ConnectorDefinition, SupaflowConnector
from .schemas import RESOURCES
from .source import create_source


class Connector(SupaflowConnector):
    DEFINITION = ConnectorDefinition(
        ${JSON.stringify(input.displayName)}, ${definitionIdentity(input)},
        vendor=${JSON.stringify(input.displayName)}, description="An API source connector",
        icon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>',
        resources=RESOURCES, use_full_normalize=True, jsonl_certified=True,
    )

    def _create_source(self, resource, **kwargs):
        return create_source(resource.name, self._config, kwargs.get("selected_fields"))
`,
      'tests/test_connector.py': `from copy import deepcopy
from pathlib import Path
import tomllib
from unittest.mock import patch

from ${moduleName}.connector import Connector
from ${moduleName} import source
from supaflow_python_sdk import ConnectorPackageMetadata
from supaflow_python_testkit import ConnectorHarness
from connector_fixture import CONNECTOR_FIXTURE


def test_source_lifecycle(tmp_path):
    metadata = tomllib.loads((Path(__file__).resolve().parents[1] / "pyproject.toml").read_text())
    entry, = metadata["project"]["entry-points"]["supaflow.connectors"].values()
    bound = Connector.with_package_metadata(ConnectorPackageMetadata(
        metadata["project"]["version"], metadata["tool"]["supaflow"]["connector"]["group_id"], entry,
    ))
    expected = list(CONNECTOR_FIXTURE.sample_records_by_resource["records"])
    with patch.object(source, "records", side_effect=lambda config: iter(deepcopy(expected))):
        harness = ConnectorHarness(bound, dict(CONNECTOR_FIXTURE.config), work_dir=str(tmp_path))
        try:
            assert harness.run_init().product_name == ${JSON.stringify(input.displayName)}
            schema = harness.run_schema()
            assert [obj.name for obj in schema.objects] == ["records"]
            result, emitted = harness.run_read("records")
            assert result.status == "COMPLETED"
            assert result.statistics.records_read == len(expected)
            actual = [{key: row[key] for key in sample} for row, sample in zip(emitted, expected, strict=True)]
            assert actual == expected
        finally:
            harness.close()
`,
    },
  };
}

/** SQL table source project data using dlt's maintained SQLAlchemy extra. */
export function renderSqlSourceTemplate(input: ApiSourceTemplateInput): {
  templateId: typeof SQL_TEMPLATE_ID;
  templateVersion: 1;
  files: Record<string, string>;
} {
  const base = renderApiSourceTemplate(input);
  const { moduleName } = projectNames(input.connectorName);
  return {
    templateId: SQL_TEMPLATE_ID,
    templateVersion: 1,
    files: {
      ...base.files,
      'pyproject.toml': projectMetadata(input, SQL_TEMPLATE_ID, input.runtimeVersion, [
        'dlt[sql_database]',
      ]),
      'tests/connector_fixture.py': `from contextlib import closing, contextmanager
import sqlite3
from supaflow_python_testkit import ConnectorFixture

CONNECTOR_FIXTURE = ConnectorFixture(
    config={}, sample_records_by_resource={"records": [{"id": "example-1", "note": "quoted, text"}]},
)


@contextmanager
def local_source(work_dir):
    database = work_dir / "source.sqlite"
    with closing(sqlite3.connect(database)) as connection:
        with connection:
            connection.execute("CREATE TABLE records (id TEXT PRIMARY KEY, note TEXT)")
            connection.executemany("INSERT INTO records VALUES (:id, :note)",
                                   CONNECTOR_FIXTURE.sample_records_by_resource["records"])
    yield {"connectionUrl": "sqlite:///" + database.as_posix()}
`,
      'README.md': `# SQL source connector

This template reads one records table through dlt's SQLAlchemy backend. Update
schemas.py, source.py and tests/connector_fixture.py for your source. Add its
database driver to pyproject.toml
and refresh locks explicitly; the SQL extra owns SQLAlchemy compatibility.
Provide connectionUrl at runtime, never in committed source or fixtures. Use a
read-only database account. Init validates that the URL is present; schema/read
perform the actual connection, so successful init alone is not a connectivity test.

The default test creates a disposable SQLite file under pytest's temporary
folder and compares exact fixture values through the real SQL source. It needs
no database service or credentials. Keep live-source tests separate and opt-in.

pyproject.toml owns version, group, entry point and selected public runtime pins.
After initialization, use supaflow connectors check, test and build. Ordinary
checks/builds do not repair locks. Local success is not deployment approval.
`,
      [`src/${moduleName}/source.py`]: `"""SQL source acquisition; test data and database setup belong in tests."""
from dlt.sources.sql_database import sql_database


def create_source(resource_name, config, selected_fields=None):
    def project(query, table):
        if selected_fields is None:
            return query
        columns = [column for column in table.columns if column.name in selected_fields]
        if not columns:
            raise ValueError("Select at least one source column")
        return query.with_only_columns(*columns)

    return sql_database(
        query_adapter_callback=project,
        credentials=config["connectionUrl"], table_names=[resource_name],
        backend="sqlalchemy", reflection_level="full_with_precision",
    )
`,
      [`src/${moduleName}/connector.py`]: `from supaflow_connector import ConnectorDefinition, ConnectorProperty, SupaflowConnector
from supaflow_python_sdk.errors import ErrorType, fail
from .schemas import RESOURCES
from .source import create_source


class Connector(SupaflowConnector):
    DEFINITION = ConnectorDefinition(
        ${JSON.stringify(input.displayName)}, ${definitionIdentity(input)},
        vendor=${JSON.stringify(input.displayName)}, description="A SQL table source connector",
        icon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>',
        properties=(ConnectorProperty(
            name="connectionUrl", label="Connection URL", type="STRING",
            description="SQLAlchemy connection URL; provide credentials at runtime",
            required=True, encrypted=True, sensitive=True,
        ),),
        resources=RESOURCES, use_full_normalize=True, jsonl_certified=True,
    )

    def _bind_config(self, config):
        super()._bind_config(config)
        value = config.get("connectionUrl")
        if not isinstance(value, str) or not value.strip():
            fail(ErrorType.CONFIGURATION, "connectionUrl is required")

    def _create_source(self, resource, **kwargs):
        return create_source(resource.name, self._config, kwargs.get("selected_fields"))
`,
      'tests/test_connector.py': `from contextlib import closing
from pathlib import Path
import sqlite3
import tomllib

from ${moduleName}.connector import Connector
from supaflow_python_sdk import ConnectorPackageMetadata
from supaflow_python_sdk.errors import ConnectorException, ErrorType
from supaflow_python_testkit import ConnectorHarness
from connector_fixture import CONNECTOR_FIXTURE


def bound_connector():
    metadata = tomllib.loads((Path(__file__).resolve().parents[1] / "pyproject.toml").read_text())
    entry, = metadata["project"]["entry-points"]["supaflow.connectors"].values()
    return Connector.with_package_metadata(ConnectorPackageMetadata(
        metadata["project"]["version"], metadata["tool"]["supaflow"]["connector"]["group_id"], entry,
    ))


def test_source_lifecycle(tmp_path):
    expected = list(CONNECTOR_FIXTURE.sample_records_by_resource["records"])
    database = tmp_path / "source.sqlite"
    with closing(sqlite3.connect(database)) as connection:
        with connection:
            connection.execute("CREATE TABLE records (id TEXT PRIMARY KEY, note TEXT)")
            connection.executemany("INSERT INTO records VALUES (:id, :note)", expected)
    harness = ConnectorHarness(
        bound_connector(), {**CONNECTOR_FIXTURE.config, "connectionUrl": "sqlite:///" + database.as_posix()},
        work_dir=str(tmp_path / "job"),
    )
    try:
        assert harness.run_init().product_name == ${JSON.stringify(input.displayName)}
        assert [obj.name for obj in harness.run_schema().objects] == ["records"]
        result, emitted = harness.run_read("records")
        assert result.status == "COMPLETED"
        assert result.statistics.records_read == len(expected)
        actual = [{key: row[key] for key in sample} for row, sample in zip(emitted, expected, strict=True)]
        assert actual == expected
    finally:
        harness.close()


def test_missing_connection_url(tmp_path):
    harness = ConnectorHarness(bound_connector(), {}, work_dir=str(tmp_path))
    try:
        try:
            harness.run_init()
        except ConnectorException as error:
            assert error.error.type == ErrorType.CONFIGURATION
            assert error.error.message == "connectionUrl is required"
        else:
            raise AssertionError("Missing connectionUrl must fail init")
    finally:
        harness.close()
`,
    },
  };
}

/** SDK-only destination. All writes in the example stay in the job scratch directory. */
export function renderCustomDestinationTemplate(input: CustomSourceTemplateInput) {
  const { moduleName } = projectNames(input.connectorName);
  const templateId = 'custom-destination' as const;
  const display = JSON.stringify(input.displayName);
  return {
    templateId,
    templateVersion: 1 as const,
    files: {
      '.gitignore': projectIgnore,
      'pyproject.toml': projectMetadata(input, templateId),
      'README.md': `# Custom destination

Run supaflow connectors check, test and build in this directory. The example
writes append-only JSON lines in temporary job storage. It demonstrates the
write lifecycle with local data. Replace it with durable destination storage
before deployment. The CSV example expects names and types headers and keeps
non-null values as text. Update capabilities, schema discovery and tests for
your destination's actual load modes, types, nulls and schema evolution policy.

Edit DEFINITION and run supaflow connectors manifest generate. After changing
dependencies run supaflow connectors lock. Never edit generated locks or YAML.
Use tests/destination_harness.py to exercise mapping, staging and loading with
your own fixtures. Keep live credentials out of the project.
`,
      [`src/${moduleName}/__init__.py`]: '',
      [`src/${moduleName}/connector.py`]: `"""Local append example. Replace scratch output before deploying."""
import csv
import gzip
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

from supaflow_python_sdk import BaseConnector, ConnectorDefinition
from supaflow_python_sdk.errors import ErrorType, fail
from supaflow_python_sdk.helpers import check_cancelled, discover_csv_files
from supaflow_python_sdk.models import InitResult, LoadResult, StageManifest, StageResult, StageStats


class Connector(BaseConnector):
    DEFINITION = ConnectorDefinition(
        ${display}, ${definitionIdentity(input)}, kind="destination",
        vendor=${display}, description="A custom append destination",
        icon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>',
        capabilities={
            "ingestion_mode": {"values": ["HISTORICAL", "HISTORICAL_PLUS_INCREMENTAL", "INCREMENTAL"],
                               "default": "HISTORICAL_PLUS_INCREMENTAL", "enabled": True},
            "load_mode": {"values": ["APPEND"], "default": "APPEND", "enabled": True},
            "destination_table_handling": {"values": ["FAIL"], "default": "FAIL", "enabled": True},
            "schema_evolution_mode": {"values": ["COLUMN_LEVEL_ONLY", "BLOCK_ALL"],
                                      "default": "COLUMN_LEVEL_ONLY", "enabled": True},
            "supports_staging": {"supported": True, "default": True},
            "requires_staging": {"supported": True, "default": True},
            "requires_explicit_load_step": {"supported": True, "default": True},
            "supports_target_mapping": {"supported": True, "default": True},
            "supports_catalogs": {"supported": False, "default": False},
            "supports_schemas": {"supported": False, "default": False},
            "identifier_case_sensitive": {"supported": True, "default": True},
            "perform_hard_deletes": {"supported": False, "default": False},
            "has_inferred_schema_types": False,
        },
    )

    def init(self, request):
        return InitResult(product_name=${display}, product_version="1")

    def map_target_object(self, request):
        target = super().map_target_object(request)
        names = {f.original_name: f.mapped_name for f in target.fields}
        if (not target.object_name.strip() or len(names) != len(target.fields)
                or len(set(names.values())) != len(target.fields)
                or any(not name.strip() for name in names.values())):
            fail(ErrorType.VALIDATION, "Expected distinct nonempty target names")
        previous = request.existing_target
        if previous and (previous.schema_name != target.schema_name or previous.object_name != target.object_name
                         or any(names.get(f.original_name) != f.mapped_name for f in previous.fields)):
            fail(ErrorType.UNSUPPORTED, "Only additive field changes are supported")
        return target

    def stage(self, request):
        check_cancelled(request.cancel_path)
        if request.reset_target or request.perform_hard_deletes or request.load_mode not in (None, "APPEND"):
            fail(ErrorType.UNSUPPORTED, "This example supports append only")
        context = request.metadata_context
        if context and context.last_applied_fields:
            previous = {f.name: f.canonical_type for f in context.last_applied_fields}
            if any(f.name in previous and previous[f.name] != f.canonical_type for f in request.metadata_fields):
                fail(ErrorType.UNSUPPORTED, "Only additive field changes are supported")
        files = discover_csv_files(request.local_data_path)
        if not files and not request.zero_rows:
            fail(ErrorType.VALIDATION, "Expected staged CSV data")
        count = 0
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=request.work_dir,
                                suffix=".stage", delete=False) as output:
            for path in files:
                opener = gzip.open if path.endswith(".gz") else open
                with opener(path, "rt", encoding="utf-8", newline="") as stream:
                    rows = csv.reader(stream, strict=True)
                    names = next(rows, [])
                    types = next(rows, [])
                    if (not names or len(set(names)) != len(names) or len(types) != len(names)
                            or names != [f.name for f in request.metadata_fields]):
                        fail(ErrorType.VALIDATION, "Unexpected CSV schema")
                    for row in rows:
                        check_cancelled(request.cancel_path)
                        if len(row) != len(names):
                            fail(ErrorType.VALIDATION, "Unexpected CSV row width")
                        record = {k: None if v == request.csv_null_marker else v for k, v in zip(names, row)}
                        output.write(json.dumps(record) + "\\n")
                        count += 1
        return StageResult(manifest=StageManifest(
            manifest_version=1, job_details_id=request.job_details_id, sync_time=request.sync_time,
            target_schema=request.schema_name, target_object=request.object_name,
            target_fully_qualified_name=request.fully_qualified_name,
            stage_location=request.work_dir, base_location=request.work_dir,
            output_files=[Path(output.name).name], table_format="JSONL",
            partition_strategy="NONE", partition_values=None, fields=request.metadata_fields,
            stats=StageStats(row_count=count, file_count=1, duration_ms=0),
        ))

    def load(self, request):
        manifest = request.manifest
        if request.reset_target or request.perform_hard_deletes or request.load_mode not in (None, "APPEND"):
            fail(ErrorType.UNSUPPORTED, "This example supports append only")
        if manifest is None:
            ctx = request.metadata_context
            if (request.zero_rows and request.is_ddl_only and request.load_mode == "APPEND"
                    and request.target_load_mode in (None, "APPEND")
                    and request.destination_table_handling in (None, "FAIL")
                    and ctx and ctx.object_name and ctx.object_name.strip() and ctx.mapped_merged_fields):
                return LoadResult(success_count=0, inserted_count=0, error_count=0)
            fail(ErrorType.VALIDATION, "Missing stage manifest or mapped empty target")
        if len(manifest.output_files) != 1:
            fail(ErrorType.VALIDATION, "Unexpected stage manifest")
        name, = manifest.output_files
        if (manifest.job_details_id != request.job_details_id or Path(name).name != name
                or not name.endswith(".stage")):
            fail(ErrorType.VALIDATION, "Unexpected stage manifest")
        staged = Path(request.work_dir) / name
        staged.rename(staged.with_suffix(".jsonl"))
        count = manifest.stats.row_count
        return LoadResult(success_count=count, inserted_count=count, error_count=0)
`,
      'tests/connector_fixture.py': `from contextlib import contextmanager
import json

RESET_TARGET = "reject"
TYPE_CHANGE = "reject"


@contextmanager
def local_destination(work_dir):
    def readback(target):
        for path in work_dir.glob("*.jsonl"):
            for line in path.read_text(encoding="utf-8").splitlines():
                row = json.loads(line)
                yield {field.mapped_name: row.get(field.mapped_name) for field in target.fields}
    yield {}, readback
`,
      'tests/destination_harness.py': `"""Exercise SDK requests against the connector class supplied by a test."""
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

from supaflow_python_sdk.csv_record_emitter import CsvRecordEmitter
from supaflow_python_sdk.models import (
    LoadRequest, MapTargetObjectRequest, ProposedField, StageRequest,
)
from supaflow_python_testkit import ConnectorHarness


class DestinationHarness(ConnectorHarness):
    def map_target(self, name, fields, existing=None):
        proposed = [ProposedField(f.name, f.name, f.canonical_type) for f in fields]
        return self.connector.map_target_object(MapTargetObjectRequest(
            "map", self.config, None, None, name, fields, None, "raw_" + name, proposed, existing,
        ))

    def stage_rows(self, target, fields, rows, **options):
        directory = Path(self.work_dir) / str(uuid4())
        directory.mkdir()
        mapped = [replace(f, name=m.mapped_name, original_name=f.original_name or f.name)
                  for f, m in zip(fields, target.fields, strict=True) if f.selected is not False]
        writer = CsvRecordEmitter(str(directory), mapped)
        try:
            for row in rows:
                writer.emit({f.name: value for f, value in zip(mapped, row, strict=True)})
            count = writer.complete().records_emitted
        finally:
            writer.close()
        options.setdefault("zero_rows", count == 0)
        request = StageRequest(
            "stage", self.config, str(directory), str(uuid4()), str(uuid4()),
            "2026-01-01T00:00:00Z", target.object_name, target.schema_name,
            target.fully_qualified_name, mapped, self.work_dir, csv_null_marker=r"\\N", **options,
        )
        return self.connector.stage(request).manifest

    def load_stage(self, manifest, **options):
        return self.connector.load(LoadRequest(
            "load", self.config, manifest.job_details_id, manifest, self.work_dir, **options,
        ))
`,
      'tests/test_connector.py': `import json
from dataclasses import replace

import pytest
from supaflow_python_sdk.errors import ConnectorException
from supaflow_python_sdk.models import ExistingTarget, LoadRequest, MetadataContext, MetadataField
from ${moduleName}.connector import Connector
from destination_harness import DestinationHarness


@pytest.fixture
def destination(tmp_path):
    harness = DestinationHarness(Connector, {}, work_dir=str(tmp_path))
    try:
        assert harness.run_init().product_name == ${display}
        yield harness
    finally:
        harness.close()


def test_append_and_evolution(destination, tmp_path):
    fields = [MetadataField("id", "STRING", original_data_type="text")]
    target = destination.map_target("orders", fields)
    assert target.object_name == "raw_orders"
    first = destination.stage_rows(target, fields, [["1"]], load_mode="APPEND")
    assert first.target_object == target.object_name
    assert first.stats.row_count == 1
    assert not list(tmp_path.glob("*.jsonl"))
    assert destination.load_stage(first).success_count == 1

    previous = ExistingTarget(target.schema_name, target.object_name, target.fully_qualified_name, target.fields)
    fields.append(MetadataField("note", "STRING", original_data_type="text"))
    evolved = destination.map_target("orders", fields, previous)
    assert [f.mapped_name for f in evolved.fields] == ["id", "note"]
    second = destination.stage_rows(evolved, fields, [["2", "a,b"], ["3", None]])
    assert destination.load_stage(second).inserted_count == 2
    rows = [json.loads(line) for path in tmp_path.glob("*.jsonl") for line in path.read_text().splitlines()]
    assert sorted(rows, key=lambda row: row["id"]) == [
        {"id": "1"}, {"id": "2", "note": "a,b"}, {"id": "3", "note": None},
    ]
    with pytest.raises(ConnectorException, match="additive"):
        destination.map_target("orders", fields[1:], previous)


def test_empty_append_without_stage(destination, tmp_path):
    fields = [MetadataField("id", "STRING", original_data_type="text")]
    target = destination.map_target("orders", fields)
    staged = destination.stage_rows(target, fields, [["keep"]], load_mode="APPEND")
    destination.load_stage(staged, load_mode="APPEND")
    before = {path: path.read_bytes() for path in tmp_path.glob("*.jsonl")}
    assert before
    ctx = MetadataContext(object_name=target.object_name, mapped_merged_fields=fields,
                          destination_applied=True, last_applied_fields=fields)
    request = LoadRequest("load", {}, "empty", None, str(tmp_path), load_mode="APPEND",
                          zero_rows=True, is_ddl_only=True, metadata_context=ctx)
    result = destination.connector.load(request)
    assert (result.success_count, result.inserted_count, result.error_count) == (0, 0, 0)
    for invalid in (replace(request, zero_rows=False), replace(request, is_ddl_only=False),
                    replace(request, metadata_context=None), replace(request, load_mode="MERGE"),
                    replace(request, reset_target=True), replace(request, perform_hard_deletes=True)):
        with pytest.raises(ConnectorException):
            destination.connector.load(invalid)
    assert {path: path.read_bytes() for path in tmp_path.glob("*.jsonl")} == before


def test_reject_unsupported_load(destination):
    fields = [MetadataField("id", "STRING", original_data_type="text")]
    target = destination.map_target("orders", fields)
    with pytest.raises(ConnectorException, match="append"):
        destination.stage_rows(target, fields, [["1"]], load_mode="MERGE")
    with pytest.raises(ConnectorException, match="append"):
        destination.stage_rows(target, fields, [["1"]], reset_target=True)
    empty = destination.stage_rows(target, fields, [], zero_rows=True)
    with pytest.raises(ConnectorException, match="append"):
        destination.load_stage(empty, load_mode="OVERWRITE")
    assert destination.load_stage(empty).success_count == 0
`,
    },
  };
}
