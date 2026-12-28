# Supaflow CLI release notes

## Unreleased

- Export a saved draft or publication with `supaflow models get --datasource <id> --model <name> --section ossie > model.yaml`.
  The command prints the portability warning to stderr. Use `--json` for the YAML, warning and revision together.

- Datasource commands now stop when an env file contains an unknown connector setting.
  Earlier versions warned and continued. If a file contains a typo or a retired setting,
  compare it with a fresh template from `supaflow datasources init` and correct or remove
  the entry before retrying. The error identifies the entry by position and omits both
  its name and value to protect secrets.
