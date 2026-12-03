# Topology

The browser loads the dashboard from the Node.js voice server. The server brokers
GPT-Live session creation and keeps credentials server-side. Audio uses WebRTC;
a server-side connection carries transcript, delegation and session-control events.

The voice bridge correlates requests and replies with an existing interactive
Orchestrator session through `hc` and reply hooks. Session status and dialog
alerts are exposed to the dashboard. Target identity and access settings come
from private configuration.

Python executors accept explicit task specifications and return reports and
patches. The laptop transport runs the shared wrapper on a configured machine.
The cloud POC invokes a configured runtime directly; a container hosts the same
wrapper behind a small HTTP/SSE server. Collected patches go through local
quarantine before manual review.

Desktop app development lives on the `electron-m1` branch and reuses the voice
interface. See the [repository README](../../README.md) for setup and component links.
