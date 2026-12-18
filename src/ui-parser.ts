/**
 * Self-contained UI transcript parser for the Charm Crush adapter.
 *
 * This module is served to the browser at GET /api/charm_crush/ui-parser.js
 * and eval'd in a sandbox: it must have ZERO runtime imports and no side
 * effects.
 *
 * The adapter runs `crush run -q`, whose stdout is plain text: the final
 * assistant answer (crush has no structured headless stream). Each non-empty
 * stdout line is therefore one assistant transcript chunk, and lines the
 * adapter itself emits ([paperclip] notes) are system notices.
 */

interface TranscriptEntry {
  kind: string;
  ts: string;
  text?: string;
  delta?: boolean;
  model?: string;
  sessionId?: string;
  name?: string;
  toolUseId?: string;
  toolName?: string;
  input?: unknown;
  content?: string;
  isError?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  subtype?: string;
  errors?: string[];
}

/**
 * Map one `crush run -q` stdout line to transcript entries.
 * - empty lines produce nothing
 * - `[paperclip] ...` adapter notes become system entries
 * - everything else is the assistant's plain-text answer
 */
export function parseStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[paperclip]")) {
    return [{ kind: "system", ts, text: trimmed }];
  }
  return [{ kind: "assistant", ts, text: line.trimEnd() }];
}
