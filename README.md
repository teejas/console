# console

A persistent engineering assistant built around an Orchestrator: a conversational agent you stay in sync with through a shared priority queue, which delegates work to Executor agents running in your real development environment or cloud environments. The Orchestrator can be deployed to a cloud environment itself and supports Slack, chat, and voice interfaces.

## Quick start

Requirements: Rust 1.100, Claude Code (logged in), Toad, and the worker adapters:

```sh
npm install -g @agentclientprotocol/claude-agent-acp@0.109.1 @agentclientprotocol/codex-acp@2.9.0
cargo install --path crates/console
```

`cargo install` puts `console` in `~/.cargo/bin`. Toad starts the agent with `/bin/sh -c`, so `console` must be on the PATH Toad sees; otherwise Toad only reports "Agent returned a failure code". Add `~/.cargo/bin` to your PATH, or link it into a directory that is already there (`ln -s ~/.cargo/bin/console ~/.local/bin/console`).

Tell the executor which workspaces it owns in `~/.console/config.toml`:

```toml
[[executor.workspaces]]
name = "console"
path = "/path/to/console"
```

For unattended use (launchd services on a machine you mostly reach over ssh), give console a long-lived Claude token instead of relying on the login keychain. Create it with `claude setup-token`, save it to a file with mode 0600, and point console at it:

```toml
claude_oauth_token_file = "~/.console/claude-oauth-token"
```

Console passes it as `CLAUDE_CODE_OAUTH_TOKEN` to the Orchestrator agent and to workers whose harness name starts with `claude`. The services and `console up` refuse to start if the file is missing, empty, or readable by others.

Start the Orchestrator and executor as launchd agents, then talk to the Orchestrator in Toad:

```sh
console up                      # start at login, restart on crash; `console down` to stop
toad acp "console acp"          # the Orchestrator conversation (slash commands: /queue /tasks /decisions …)
console status                  # services, workspaces, tasks, what's waiting on you
```

If console runs on another machine, run Toad locally and carry `console acp` over ssh:

```sh
ssh <user>@<host> true      # once, in a normal terminal: accept the host key and finish any login check
toad acp "ssh -T -o BatchMode=yes <user>@<host> console acp"
```

- **Name the remote user**; ssh defaults to your local username.
- **`console` must be on the remote's non-interactive PATH**, for example linked into `~/.local/bin`. A full path also works if you single-quote it (`'~/.cargo/bin/console'`), because Toad's local shell would otherwise expand `~` to your local home.
- **`BatchMode=yes` makes ssh fail instead of waiting.** Toad hides ssh's prompts, so a pending host-key or login prompt would otherwise leave Toad at "Initializing…".

Everything is also available from the CLI: `console ask`, `console queue`, `console todo`, `console tasks`, `console decide`, `console logs -f`, `console inspect`, `console retry`, `console resolve`. See [DESIGN.md](DESIGN.md) for how it works and [PLAN.md](PLAN.md) for what's next.

## Directory structure

```
.
├── DESIGN.md                  # living architecture: each design choice and its purpose
├── PLAN.md                    # implementation plan as a prioritized checklist
├── Cargo.toml                 # Rust workspace
├── rust-toolchain.toml        # pinned toolchain
├── .github/workflows/ci.yml   # fmt, clippy (-D warnings), tests
├── crates/
│   ├── console/               # the binary: every role and user command
│   ├── proto/                 # wire types: IDs, events, client API, executor link
│   ├── config/                # layered config (defaults, TOML, CONSOLE_* env)
│   ├── store/                 # SQLite store and event log (M2)
│   ├── orchestrator/          # Orchestrator service (M2)
│   ├── client/                # client for the Orchestrator API (M2)
│   ├── executor/              # executor daemon (M3)
│   ├── queue/                 # shared priority queue (M4)
│   ├── cc-host/               # hosts the Orchestrator's Claude Code (M5)
│   ├── agent/                 # Orchestrator agent: hooks, tools, briefs (M5)
│   ├── acp-bridge/            # `console acp` bridge for Toad (M6)
│   └── acp-host/              # hosts Claude Code and Codex workers over ACP (M7)
├── docs/
│   ├── specs/                 # in-depth design docs, one per area of DESIGN.md
│   └── research/              # original inputs: industry research and architecture design
└── spikes/                    # M0 prototypes that validated the reused components
    ├── README.md              # findings and resulting plan changes
    ├── acp-stub-agent/        # stub ACP agent for probing Toad
    ├── acp-host-claude/       # Rust ACP client hosting Claude Code workers
    ├── mcp-stub/              # stub of the Orchestrator's MCP tool server
    ├── orchestrator-cc/       # Claude Code CLI as the Orchestrator (hooks, config)
    └── pty-reattach/          # PTY detach/reattach and headless TUI driver
```

## Local deployment settings

This is a personal, public repository. Deployment identities, repository trust
bindings and host names belong in ignored local configuration, not source:

- Rust keeps its existing TOML / `CONSOLE_CONFIG` mechanism.
- Voice uses `voice/config.example.env` → `voice/.env.local` (mode 0600), with
  environment overrides and optional `VOICE_CONFIG_FILE` selection.
- Python executors use JSON: `executors/config.example.json` →
  `executors/config.local.json` (mode 0600), selected by `EXECUTOR_CONFIG_FILE`.
  Cloud invocation/deployment examples use the same JSON mechanism in ignored
  `*.local.json` files. Fill every placeholder before enabling a target.

Keep credentials in the provider's private store. Runtime logs stay in the
configured state directory. For filesystem secret scans, use a `CARGO_TARGET_DIR`
outside the checkout so generated compiler objects and dependency fixtures do
not become part of the public working copy being scanned.
