# console

Personal tooling for talking to an existing Orchestrator by voice and running
bounded coding tasks that return patches for review.

## Components

| Component | Location | Purpose |
|---|---|---|
| Voice bridge | [voice](voice/README.md) | Browser audio, captions, session controls, measurements and an `hc` bridge to an interactive Orchestrator session. |
| Executors | [executors](executors/README.md) | Python task contract, laptop transport, process lifecycle, reports and quarantine patch review. |
| Cloud-worker POC | [cloud-worker](cloud-worker/README.md) | Container worker, direct cloud transport and print-only deployment helpers. |

The desktop app is developed separately on the `electron-m1` branch.

## Voice setup

Use Node.js 22 or newer. Copy the configuration example and keep it private:

```sh
cp voice/config.example.env voice/.env.local
chmod 600 voice/.env.local
```

Fill the placeholders and configure the private API key and state directory as
explained in the [voice README](voice/README.md), then start the server:

```sh
npm --prefix voice start
```

The browser connects through the configured local endpoint. Deployment hostnames,
logins and paths belong in the private config or environment. `VOICE_CONFIG_FILE`
selects another env file; explicit environment values override file settings.

## Executor setup

Use Python 3.12 for the local checks. Configure the target machine, repository
bindings and author identity before running a task:

```sh
cp executors/config.example.json executors/config.local.json
chmod 600 executors/config.local.json
```

Fill every placeholder. `EXECUTOR_CONFIG_FILE` selects another private JSON file.
See the [executor README](executors/README.md) for the API and manual setup.
Cloud invocation and deployment use the same JSON mechanism with their own
examples. IAM is provisioned separately through your own reviewed IaC; the
[cloud helpers](cloud-worker/README.md) print commands for manual review.

## Checks

```sh
npm --prefix voice test
make -C executors test
```

Tests use mocks and local fixtures. The offline quarantine integration test also
requires Git and trufflehog with verification disabled. No live model, target
machine, cloud deployment or container build is needed to run these checks.

## Runtime data

Local config files are gitignored and should have mode 0600. Keep credentials in
the provider's private store. Runtime logs and artifacts live in configured
private state directories.

Short technical notes: [topology](docs/specs/topology.md),
[executor contract](docs/specs/executors.md), and
[state and durability](docs/specs/state-and-durability.md).
