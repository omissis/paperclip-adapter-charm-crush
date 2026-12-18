export const type = "charm_crush";
export const label = "Charm Crush";

/**
 * Sent when no model override is configured: crush then runs on its own
 * configured default model (the model its crushrc/global config selects).
 */
export const DEFAULT_CRUSH_MODEL = "";

export const models = [
  { id: "anthropic/claude-opus-4-5-20251101", label: "Claude Opus 4.5 (anthropic/claude-opus-4-5-20251101)" },
  { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6 (anthropic/claude-opus-4-6)" },
  { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6 (anthropic/claude-sonnet-4-6)" },
  { id: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5 (anthropic/claude-haiku-5-5)" },
  { id: "openai/gpt-5.2", label: "GPT-5.2 (openai/gpt-5.2)" },
  { id: "openai/gpt-5.2-codex", label: "GPT-5.2 Codex (openai/gpt-5.2-codex)" },
  { id: "openrouter/google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview (openrouter/google/gemini-3.1-pro-preview)" },
  { id: "openrouter/google/gemini-3-flash-preview", label: "Gemini 3 Flash Preview (openrouter/google/gemini-3-flash-preview)" },
  { id: "openrouter/x-ai/grok-4.5", label: "Grok 4.5 (openrouter/x-ai/grok-4.5)" },
];

export const agentConfigurationDoc = `# charm_crush agent configuration

Adapter: charm_crush (Charm Crush CLI via headless \`crush run\`)

Use when:
- You want Paperclip to run agents on Charm Crush (https://github.com/charmbracelet/crush)
- Each agent should keep its own Crush session state and provider credentials

Don't use when:
- You need interactive, mid-run approval prompts (the headless run lane decides
  permissions up front; crush run auto-approves its own permission requests)
- You run agents on a remote sandbox that does not have the crush binary

Execution model (CLI lane only):
- One \`crush run -q\` process per Paperclip heartbeat. The prompt travels as
  the trailing run argument (or via a redirected file when oversized); the
  final assistant answer is read from stdout.
- \`crush run\` auto-approves the permission requests of its session, so the
  agent works unattended. Do not also pass -y/--yolo/--sysadmin.
- Sessions resume across runs via \`-s <session id>\`; the id is stored in the
  agent's own state home and survives server restarts. A failed resume falls
  back to a fresh session. \`crushFreshSession: true\` forces a new session.
- Per-agent state isolation: every agent runs with \`-D <state home>\` (its own
  crush.db for sessions and usage) under the Paperclip instance root.
- Project-level config and skills (\`<cwd>/.crush/skills\`, crushrc) stay shared
  per workspace, which matches how Crush itself scopes them.

Prerequisites:
- The crush CLI (>= 0.101.0; older versions hang sub-agents on permission
  prompts in headless runs). Install: brew install charmbracelet/tap/crush,
  npm i -g @charmland/crush, winget install charmbracelet.crush, or
  go install github.com/charmbracelet/crush@latest.
- Provider credentials for the model you select, configured the way Crush
  expects (API keys in the environment or \`crush login\`). The agent's adapter
  env is the right place for per-agent keys.

Core fields:
- model (string, optional): model id in \`provider/model\` form as listed by
  \`crush models\` (for example anthropic/claude-sonnet-4-6). When empty, crush
  runs on its configured default model. The model picker merges live discovery
  (the \`crush models\` catalog) with the adapter's static list; a project or
  global crushrc can still override the run model, so verify with
  \`crush models\` in the workspace if the wrong model runs.
- env (object, optional): KEY=VALUE environment variables for the crush process.
  Put provider API keys here (a Paperclip secret reference is supported).
- cwd (string, optional): default absolute working directory fallback.
- instructionsFilePath (string, optional): absolute path to a markdown
  instructions file delivered to the agent (AGENTS.md bundle).
- promptTemplate (string, optional): run prompt template.

Runtime fields:
- crushCliPath (string, optional): absolute path to the crush binary.
  Resolution: crushCliPath -> PAPERCLIP_CRUSH_CLI_PATH -> crush on PATH.
- crushHome (string, optional): absolute per-agent state directory override
  (used as crush's data directory via -D). Defaults to a stable per-agent
  directory under the Paperclip instance root.
- crushFreshSession (boolean, optional, default false): skip the stored resume
  id and start a new crush session on the next run.
- timeoutSec (number, optional): run timeout in seconds (0 = no timeout).
- graceSec (number, optional): SIGTERM grace period in seconds.
- promptTemplate (string, optional): run prompt template.

Notes:
- The \`crush run\` output is plain text (quiet mode); there is no structured
  stream. The run transcript therefore shows the prompt sections the adapter
  logs plus the final answer text.
- Token usage and cost are read back from the agent's own crush.db after the
  run. Figures are best-effort: they reflect crush's own session bookkeeping.
  Billing provider/biller comes from the recorded provider and may be a gateway
  or aggregator name rather than the model vendor.
- detectModel reads the most recent recorded model from the default project's
  database. It returns Crush's bare model id (not necessarily provider/model);
  catalog ids cannot safely be reconstructed from this record.
- \`effort\` / \`thinkingEffort\` / \`fastMode\` are not forwarded. Use
  --reasoning-effort semantics through crush's own config if needed.
- Skills assigned in the Paperclip UI are symlinked into
  \`<run cwd>/.crush/skills/\`, where Crush discovers project skills. Assignment-
  time UI snapshots infer the cwd from config, so they can differ from the
  workspace if cwd is empty; the pre-run sync repairs the actual workspace.
`;

export { createServerAdapter } from "./server/index.js";
export { parseStdoutLine } from "./ui-parser.js";
