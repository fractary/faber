# Configuration Guide

Complete reference for configuring FABER via `.fractary/config.yaml`.

## Directory Structure

```
.fractary/
├── config.yaml                  # Unified configuration
└── faber/
    ├── workflows/               # Workflow definitions
    │   ├── workflows.yaml       # Workflow manifest
    │   └── default.yaml         # Default workflow config
    └── runs/                    # Run artifacts (per-run state and plans)
        └── {run_id}/
            ├── plan.json
            └── state.json
```

## Creating Configuration

### CLI (Recommended)

```bash
# Initialize FABER section
fractary-faber config init

# With options
fractary-faber config init --autonomy guarded --default-workflow default

# Set up GitHub App authentication
fractary-faber auth setup

# Force reinitialize
fractary-faber config init --force
```

### Manual

Create `.fractary/config.yaml` in your project root:

```yaml
version: "2.0"
github:
  organization: your-org
  project: your-repo
  app:
    id: "12345"
    installation_id: "67890"
    private_key_path: ~/.github/faber-your-org.pem
anthropic:
  api_key: ${ANTHROPIC_API_KEY}
  model: claude-sonnet-5
faber:
  workflows:
    path: .fractary/faber/workflows
    default: default
    autonomy: guarded
  runs:
    path: .fractary/faber/runs
```

---

## Configuration Schema

### Top-Level Structure

| Field | Type | Description |
|-------|------|-------------|
| `version` | string | Config version (currently `"2.0"`) |
| `github` | object | GitHub authentication and project settings |
| `anthropic` | object | Anthropic API settings |
| `faber` | object | FABER workflow settings |
| `work` | object | Work plugin pass-through |
| `repo` | object | Repo plugin pass-through |
| `logs` | object | Logs plugin pass-through |
| `file` | object | File plugin pass-through |
| `spec` | object | Spec plugin pass-through |
| `docs` | object | Docs plugin pass-through |

### `github`

GitHub authentication. Supports both GitHub App (recommended) and personal access tokens.

```yaml
github:
  organization: your-org       # GitHub organization name
  project: your-repo           # Repository name
  repo: your-org/your-repo     # Full repo name (alternative to org+project)
  token: ${GITHUB_TOKEN}       # Personal access token (legacy)
  app:                         # GitHub App authentication (recommended)
    id: "12345"
    installation_id: "67890"
    private_key_path: ~/.github/faber-your-org.pem
    private_key_env_var: GITHUB_APP_PRIVATE_KEY  # Alternative: base64-encoded key in env var
    created_via: manifest-flow  # How the app was created (manifest-flow or manual)
    created_at: "2025-01-15T00:00:00Z"
```

**GitHub App** is the recommended authentication method. Set it up with:
```bash
fractary-faber auth setup
```

### `anthropic`

Anthropic API configuration for AI-powered features (workflow planning, code analysis).

```yaml
anthropic:
  api_key: ${ANTHROPIC_API_KEY}        # API key (use env var)
  model: claude-sonnet-5               # Model to use
  max_tokens: 4096                     # Max tokens per request
```

### `faber`

FABER workflow engine settings.

```yaml
faber:
  workflows:
    path: .fractary/faber/workflows    # Directory for workflow definitions
    default: default                    # Default workflow ID
    autonomy: guarded                   # Default autonomy level
  runs:
    path: .fractary/faber/runs         # Directory for run artifacts
    approver_name: true                # Name who approved a step in the run's committed record
    detail_archive: run-detail         # Optional: the file handler that runs send their local detail to
    save: push                         # Optional: local, push or required. Whether the record of a run is pushed
```

`runs.approver_name` is `true` by default: `workflow-execute --approve` then writes the name of the operating-system user who ran it to the run's state file and event log. Both files are meant to be committed. The name is a label, not proof. Set it to `false` to write no name. For a plan in a linked git worktree, a `false` in the config of the main checkout counts too. The time of the approval is recorded either way.

#### Saves of a run's record

At the end of every step attempt and each time a run stops, `workflow-execute` saves the run's plan, state file and event log to a git ref of the run's own, `refs/faber/runs/{run_id}`. It changes no branch, no index and no file of the working tree. `runs.save` says whether that ref leaves the machine:

| Value | What happens |
|-------|--------------|
| Not set | The ref stays on this machine, and the command says so at the start of every run |
| `local` | The same, without that line |
| `push` | The ref is pushed to the remote `origin` after each save. When that fails, the command warns, the run goes on, and the next save pushes everything |
| `required` | As `push`, but no step starts until the last save is on the code host. When it cannot be pushed, the run stops as `failed`, and can be resumed. Use it on a machine that is deleted after the run |

`FABER_RUNS_SAVE` in the environment takes the config's place, so a machine can set it without a config file. Any other value is refused before the run starts. The config is read in the root that the plan belongs to, and, when that is in a linked worktree and has none, in the same project's root in the main checkout. The config of another folder, such as the repository's root for a project in a subfolder, does not count. When it is there and cannot be read, the run goes on, its record stays on this machine, and both the command and the run's log say so. A machine that must not lose a record should use the variable.

- **A pushed record is as public as the repository.** It holds costs, models, the work item's title, the prompts of the steps and, unless `approver_name` is `false`, who approved a step. It holds no step output: see [Archive of run detail](#archive-of-run-detail) for that.
- The push also carries the commits of the work that the code host does not have yet, without a branch for them. Changes that are not committed are counted in the record, and are not saved.
- It is an ordinary `git push` with the sign-in that git has on the machine. It is never forced, and the project's own `pre-push` hook runs each time.
- The runner does not ask for a password on the terminal. The sign-in comes from what git has: an SSH key, a credential helper, or an askpass program that is set with `GIT_ASKPASS`, `SSH_ASKPASS` or `core.askPass`. Such a program may show a prompt. One that nobody answers ends at the time limit, as any other slow push does.
- A push may take 120 seconds. With a code host that never answers, a run can take up to 4 minutes to stop after its last step, and up to 6 with `required` when pushes fail slowly.

**One runner at a time.** A run does not start while another runner has it: one that is alive on this machine, or one that saved the run where this copy of its record lacks it. With `push` and `required`, `origin` is asked for that first. The command then exits with code 1, runs no step and leaves the record as it is. Resume the run where it ran last. A runner that finds out later that another one continued the run stops, and leaves the other's saves as they are. Its copy of the run is then not resumed without `--restore`.

**A record that is gone or older.** `workflow-execute --resume {run_id}` needs no plan path. When the run's record is not in the working tree, or is older than its last save, for example after `git stash -u` or `git checkout -- .`, the command writes what is missing or older from that save, says so in one line, and goes on. It does that to an older record only when git holds what it overwrites, in one of the last 1,000 saves of the run or in the commit that is checked out, and when no step that is finished here, by the runner or by a session, would run again. When the record changes while the command looks at it, nothing is written. A state file counts as older when its `updated_at` is earlier and it lacks a step that is completed in the save. So when the clocks of two machines differ, a newer state can look older only if it also lacks such a step. In every other case where the record here does not go on from the last save, the command refuses and names `--restore`. That replaces the state file and the log with the last save, always keeps what it replaces in the run's `detail/replaced/` folder, and names the steps that only the record here had as completed: they run again when the run gets to them. When it cannot keep the files, it is refused and writes nothing. It never replaces a record that goes on from its last save, nor a complete one with a save that is not complete. A state file that is a link is refused with and without `--restore`: put a plain file there, or remove the link. When a record goes on and only its event log has a step as completed, a warning names that step before the run starts: the state file decides, so the step runs again. A plan path that is given decides where the record is. Nothing need be there when it is the place for this run in a project's runs folder, inside a work tree of this repository. The steps then run in that project. At any other path, the command is refused when neither a plan nor the run's record is there. Without a path, nothing is restored while another worktree of the repository has a record of the run, also when an old copy is here, as in a project that commits its runs folder: the command names the plan's path in each of them and here, and you give it the one where the run ran last.

Other line breaks in the log, or a missing one at its end, do not keep a run from starting.

**Another machine.** An ordinary fetch does not bring these refs. On a clone of the repository, this brings a run and goes on with it:

```bash
fractary-faber runs fetch --list          # the runs that the code host has, without a download
fractary-faber runs fetch {run_id}        # without an ID: all of them
git checkout {branch of the work}         # must contain the commit that the save names
fractary-faber workflow-execute --resume {run_id}
```

- `runs fetch` never replaces a save that is here. It says which refs it kept and why. A run that cannot be downloaded is `not_fetched`. The others are then tried one by one, until three in a row have failed: the remote is not asked any more after that. To get a run that comes after them, name it. All of it may take 120 seconds. On a slow link, give more with `--timeout <seconds>`, or name one run, which then has the whole limit.
- Run the commands where the project's `.fractary` folder is, or is to be. A project in a subfolder whose `.fractary` folder is not in the clone is otherwise taken to be at the top of the repository. The line about the restored record names the folder it was written into.
- A resume does not fetch by itself. When the run is not here, it names the command that does.
- The checkout must contain the commit that the work stood on at the last save. That commit comes with the run's ref, also when no branch on the code host has it, and the command names it when it is missing. Changes that were not committed on the other machine are not here, and the command says how many there were.
- The detail of the earlier steps stays on the machine that ran them, or in the [archive](#archive-of-run-detail).
- A clone that another runner overtook can have saves of its own, which `runs fetch` keeps. To give them up and take the other's, run `git update-ref --no-deref -d refs/faber/runs/{run_id}`, fetch the run again, and resume it with `--restore`. When the other runner completed the run, that only brings the record here up to date: no step runs, and the exit code is 0.

[records/README.md](../../records/README.md#saves) has the form of a save and the reasons why one can be missing.

#### Archive of run detail

A run's transcripts, command output and step notes stay on the machine, in a `detail/` folder that git ignores. `runs.detail_archive` names an entry under `file.handlers`, and `workflow-execute` then sends the detail there each time a run stops. It has no default: without it, no detail leaves the machine. A storage that is configured for logs is not used instead.

The transcript in `detail/` is the one copy of a step's session. The runner tells the harness to keep none of its own, so such a session cannot be opened again with the harness's own resume. The session gets no connector of the account that is signed in on the machine. The servers that the step and the project name stay.

```yaml
faber:
  runs:
    detail_archive: run-detail

file:
  schema_version: "2.0"
  handlers:
    run-detail:
      type: local
      local:
        base_path: ../run-detail       # Relative to the project's root
```

- The name may hold lower-case letters, digits, hyphens and underscores, and is at most 64 characters long. It is committed in the run's record. The address behind it is not.
- `type` can be `local`, `s3`, `r2` or `gcs`. A cloud storage needs the package that `@fractary/core` uses for it, which FABER does not install. `gdrive` cannot be used: it keeps only a file's name, so one step's transcript would replace another's.
- An S3-compatible server cannot be used: an entry with an `endpoint` is refused, because core's file module would send the files to AWS. So are `endpoint_url`, `api_endpoint`, `host`, `hostname`, `url`, `base_url` and the `jurisdiction` of an R2 bucket, and a `prefix` of a `local` entry: put it in `base_path`.
- A `local` folder inside a git work tree must be ignored by git. Otherwise a commit could carry the detail, and the command refuses to archive. It also refuses a folder, wherever it is, in which a link is in the way of a file.
- Transcripts can hold secrets, and FABER does not look for them before it sends a file. Choose a storage that only the right people can read.
- FABER deletes nothing there. Set how long files are kept in the storage itself.
- The command reads the setting in the root that the plan belongs to. Eval trials never archive.

When detail cannot be archived, the run goes on and the command warns. [records/README.md](../../records/README.md#detail) lists the reasons, and what the run's record says.

#### Autonomy Levels

| Level | Description |
|-------|-------------|
| `dry-run` | Plan only, no execution |
| `assisted` | Execute with confirmation at each step |
| `guarded` | Execute with confirmation at phase boundaries |
| `autonomous` | Execute without confirmation |

Note: The CLI `workflow-run` command uses different autonomy levels (`supervised`, `assisted`, `autonomous`) than the plugin/config (`dry-run`, `assisted`, `guarded`, `autonomous`).

### `faber` (Legacy Format)

The legacy format is still supported but deprecated. Use `config migrate` to update:

```yaml
# Legacy (deprecated)
faber:
  worktree:
    location: ~/.claude-worktrees
    inherit_from_claude: true
  workflow:
    default: default
    config_path: .fractary/faber/workflows
  backlog_management:
    default_limit: 10
    default_order_by: priority
    priority_config:
      label_prefix: priority
```

Migrate with:
```bash
fractary-faber config migrate --dry-run  # Preview changes
fractary-faber config migrate            # Apply migration
```

---

## Environment Variable Substitution

Config values can reference environment variables:

```yaml
# Direct substitution
anthropic:
  api_key: ${ANTHROPIC_API_KEY}

# With default value
github:
  token: ${GITHUB_TOKEN:-ghp_default_token}
```

**Syntax:**
- `${VAR_NAME}` - Replace with environment variable value
- `${VAR_NAME:-default}` - Use default if variable is not set

Variable names must match pattern: `[A-Z_][A-Z0-9_]*`

---

## Config Search Order

The CLI looks for `.fractary/config.yaml` in:

1. Current directory
2. Parent directories (walks up until `.fractary/` or `.git/` is found)
3. Falls back to current working directory if nothing found

---

## CLI Config Commands

### Read configuration

```bash
# Full config as JSON
fractary-faber config get --json

# Specific value
fractary-faber config get faber.workflows.autonomy

# Raw value (for shell scripts)
ORG=$(fractary-faber config get github.organization --raw)
```

### Modify configuration

```bash
# Set a single value
fractary-faber config set faber.workflows.autonomy autonomous

# Update multiple values with backup
fractary-faber config update faber.workflows.autonomy=autonomous faber.workflows.default=custom

# Preview changes without applying
fractary-faber config update faber.workflows.autonomy=autonomous --dry-run
```

### Validate configuration

```bash
fractary-faber config validate
fractary-faber config validate --json
```

### Check status

```bash
# Show config file path
fractary-faber config path

# Check if config exists (exit code 0=yes, 1=no)
fractary-faber config exists && echo "Config found"
```

---

## Complete Example

```yaml
version: "2.0"

# Shared GitHub authentication
github:
  organization: acme-corp
  project: web-platform
  app:
    id: "123456"
    installation_id: "789012"
    private_key_path: ~/.github/faber-acme-corp.pem

# Shared Anthropic API
anthropic:
  api_key: ${ANTHROPIC_API_KEY}
  model: claude-sonnet-5

# FABER workflow settings
faber:
  workflows:
    path: .fractary/faber/workflows
    default: default
    autonomy: guarded
  runs:
    path: .fractary/faber/runs

# Plugin pass-through sections (managed by fractary-core)
work:
  platform: github
repo:
  default_branch: main
logs:
  retention_days: 90
```

---

## See Also

- [CLI Reference](../public/cli.md) - All CLI commands and options
- [Getting Started](../public/getting-started.md) - Installation and initial setup
- [Concepts](../public/concepts.md) - Core concepts
