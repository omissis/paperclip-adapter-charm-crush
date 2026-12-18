# paperclip-adapter-charm-crush

External adapter plugin that runs [Charm Crush](https://github.com/charmbracelet/crush) agents in [Paperclip](https://paperclip.ing) via the headless `crush run` CLI.

- Adapter type key: `charm_crush` (label: **Charm Crush**)
- License: MIT
- One `crush run -q` process per run. The prompt travels as the run argument (or via a redirected file for oversized prompts), and the final assistant answer is read from stdout.
- Thin by design: the adapter owns per-agent state isolation, session resume, prompt assembly, and post-run usage extraction; everything else is native crush.

## How it works

```mermaid
flowchart TD
    UI["Paperclip UI<br/>Add agent: Charm Crush, model X"]
    Server["paperclip-server"]
    Plugin["adapter plugin charm_crush<br/>(npm, installed into the Paperclip home)"]
    Spawn["spawn crush run -q<br/>-c workspace -D per-agent state home<br/>-m model -s stored-session"]
    Api["Provider API<br/>(key from the agent's adapter env)"]

    UI -->|"Add agent"| Server
    Server --> Plugin --> Spawn --> Api
```

Design facts (verified against crush v1.1.0):

- **Permissions.** `crush run` auto-approves its session's permission requests, so agents work unattended. The adapter never passes `-y`/`--yolo`/`--sysadmin`; don't rely on mid-run approval prompts in this lane.
- **No ACP.** Crush has no ACP/JSON-RPC server, so unlike some adapters there is no shared ACP engine lane — this plugin is CLI-lane-only.
- **Per-agent state.** Every run passes `-D <state home>` so each agent keeps its own `crush.db` (sessions, usage) under the Paperclip instance root. Concurrent agents never collide. Project-level config (`crushrc`) and skills (`<cwd>/.crush/skills`) remain shared per workspace, matching how crush itself scopes them.
- **Sessions.** The crush session id (from `crush session list --json`) is persisted per agent in the state home and passed back with `-s` on the next run, surviving server restarts. Only a stale-session error triggers a fresh-session retry; timeouts and cancellations never retry a potentially side-effecting run. `crushFreshSession: true` forces a new session.
- **Usage.** After a successful run the adapter reads the session row and the last assistant message from the agent's own `crush.db` (`node:sqlite`, read-only): tokens, cost, model, provider. Best-effort — an unreadable or differently-shaped database degrades gracefully to a run without usage figures. The recorded `provider`/`biller` may be a gateway or aggregator name rather than the model vendor.
- **Prompt.** Assembled the same way the other Paperclip CLI lanes do it (template, wake sections, communication guidance, instructions bundle). Prompts up to 100 KB travel as the trailing run argument; larger prompts are written to a temp file and fed with `<` redirection.

## Prerequisites

1. **The crush CLI** (>= 0.101.0 — older versions hang sub-agents on permission prompts in headless runs; verified against v1.1.0):

   ```sh
   brew install charmbracelet/tap/crush   # or:
   npm i -g @charmland/crush              # or:
   winget install charmbracelet.crush     # or:
   go install github.com/charmbracelet/crush@latest

   crush --version   # → crush version v1.1.0
   ```

2. **Provider credentials** for the model you select, visible to the crush process (API keys in the environment or `crush login`). Per-agent keys belong in the agent's adapter env.

## Install the adapter

In Paperclip: **Settings → Adapters → Install from npm**, enter `paperclip-adapter-charm-crush`.

Or via the API: `POST /api/adapters` with `{ "packageName": "paperclip-adapter-charm-crush" }`.

## Point Paperclip at the binary

| Order | Source |
|---|---|
| 1 | agent config `crushCliPath` |
| 2 | server environment `PAPERCLIP_CRUSH_CLI_PATH` |
| 3 | `crush` on `PATH` |

## Add an agent

**Add agent → Charm Crush**, then configure:

| Field | Value |
|---|---|
| Model | e.g. `anthropic/claude-sonnet-4-6` (ids as listed by `crush models`). Empty = crush's configured default model |
| env | Provider API key for the selected model, e.g. `ANTHROPIC_API_KEY=...` — a Paperclip **secret reference** is supported and recommended |
| crushCliPath | optional absolute crush path (see resolution order above) |
| crushHome | optional absolute state home override (defaults to a per-agent directory under the Paperclip instance root) |
| crushFreshSession | `true` to start a new session on the next run |
| cwd | default working directory fallback when the run has no workspace |
| timeoutSec / graceSec | run timeout (0 = none) and SIGTERM→SIGKILL grace |

Run **Test environment** on the agent. The test checks: the crush binary is resolvable (config → env → PATH), a `--version` probe with a warn below 0.101.0, the per-agent state home is writable, and provider credential presence. Keys in the agent env pass; host-only keys produce a warning because they may not be appropriate for per-agent isolation. Values are never logged.

## Model discovery

- **`listModels()` / `refreshModels()`** run `crush models` (the full provider/model catalog), merge it with the adapter's curated static list, and cache for 60 s. With no crush binary reachable, the static list is served, so the picker always works.
- **`detectModel()`** reads the model and provider of the most recent assistant message from the host default project's `crush.db` (per-agent state homes are not visible to it). It returns Crush's bare model id, not necessarily a `provider/model` catalog id; there is not always enough information to safely reconstruct that catalog id.
- Caveat: a project or global `crushrc` can override the run model. Verify with `crush models` in the workspace if the wrong model runs. `crush run` rejects unconfigured models up front with a clear error, which the run surfaces.

## Skills (Paperclip skill library)

Skills assigned to the agent in the Paperclip UI are symlinked into the run workspace's `.crush/skills/` directory — where Crush discovers project skills (verified: skills placed there are picked up by headless runs). Every run re-asserts the links (self-healing). User-installed skills in the same directory are never touched. Note skills are scoped to the workspace, not per agent: agents sharing a workspace share the mounted skill set. Assignment-time snapshots infer the directory from `cwd` (falling back to the server cwd), so they can differ from the real workspace when `cwd` is empty; the pre-run sync repairs the actual workspace.

## Configuration reference

See `agentConfigurationDoc` in the adapter (rendered in the Paperclip UI) for the full list. Highlights:

- `model` (string): `provider/model` id as listed by `crush models`. Default: empty (crush's own default model).
- `crushCliPath` (string): absolute crush binary path.
- `crushHome` (string): absolute per-agent state directory override (crush's `-D` data directory).
- `crushFreshSession` (boolean, default false): skip the stored resume id.
- `env` (object): `KEY=VALUE` variables for the crush process; provider API keys belong here.
- `cwd`, `instructionsFilePath`, `promptTemplate`, `timeoutSec`, `graceSec`.

Notes:

- `effort` / `thinkingEffort` / `fastMode` are not forwarded. Use `--reasoning-effort` semantics through crush's own config if needed.
- `crush run -q` output is plain text (no structured stream exists); the run transcript shows the final answer plus `[paperclip]` adapter notes.

## Development

```sh
npm install
npm run build     # tsc → dist/
npm test          # node --test; integration tests use a mock crush binary (no API calls)
```

The `./ui-parser` export (`dist/ui-parser.js`) is self-contained (zero runtime imports) and served to the browser for run-transcript rendering.

## License

MIT — see [LICENSE](./LICENSE).
