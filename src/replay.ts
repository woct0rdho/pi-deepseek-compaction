// Replay of the request shape the provider already cached.
//
// A provider's prompt cache is keyed on the prompt bytes and on the request
// shape: thinking mode, tool choice, tool schemas, and provider-specific extras
// all participate. Measured on DeepSeek, adding `tool_choice: "none"` to an
// otherwise identical 340k-token request turned a hit into a total miss, and a
// thinking-mode change did the same. Rebuilding the shape from session settings
// therefore drifts as soon as any option differs from what a normal turn sends.
//
// Instead of enumerating option fields, the extension keeps the payload Pi
// actually produced for the last real request (`before_provider_request`) and
// replays it for the summarize call, replacing only the messages and the output
// cap. Whatever Pi sent stays exact, including fields this file has never heard
// of, so the summarize request cannot drift when Pi or a provider changes.

// Provider payloads name the prompt differently: chat-completions uses
// `messages`, Google's `generateContent` uses `contents`. Everything else is
// replayable shape, but these fields must always come from the request being
// built (they hold the summarize instruction and the fresh prefix).
export const MESSAGE_FIELDS = ["messages", "contents"] as const;

// Output caps the adapters may use. They are stripped from the replay because the
// summarize call sizes its own output, and a cap does not key the prompt cache:
// changing it between two identical prompts still hits (measured on DeepSeek).
export const OUTPUT_CAP_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

// Tool choices that force a tool call. Replaying them would make the summarize
// call emit a tool call instead of a checkpoint, so they are dropped and
// reported. Every other tool_choice value ("auto", "none") is replayed.
const FORCED_TOOL_CHOICE = "required";

export interface RequestPayloadShell {
  // Every field of the real payload except the messages and the output caps,
  // deep-cloned so later mutation of the sent object cannot alter the replay.
  fields: Record<string, unknown>;
  // Message count of the real request, for diagnostics.
  messageCount: number;
}

export interface ReplayFields {
  fields: Record<string, unknown>;
  // Fields intentionally not replayed, in payload order.
  adjusted: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Provider adapters can put live objects into their payload (Google's params
// carry config.abortSignal). structuredClone turns an AbortSignal into `{}`,
// and replaying that over the real signal makes the next request call
// `{}.addEventListener`. Only JSON-shaped values belong in a replay.
function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).addEventListener === "function" &&
    typeof (value as AbortSignal).removeEventListener === "function" &&
    typeof (value as AbortSignal).aborted === "boolean"
  );
}

function sanitizeReplayValue(value: unknown): unknown {
  if (typeof value === "function" || isAbortSignal(value)) return undefined;
  if (Array.isArray(value)) {
    return value.map(sanitizeReplayValue).filter(item => item !== undefined);
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const sanitized = sanitizeReplayValue(child);
      if (sanitized !== undefined) result[key] = sanitized;
    }
    return result;
  }
  return value;
}

function isOutputCapField(key: string): boolean {
  return (OUTPUT_CAP_FIELDS as readonly string[]).includes(key);
}

function isForcedToolChoice(value: unknown): boolean {
  if (value === FORCED_TOOL_CHOICE) return true;
  // Object forms select one function ("function" for chat completions, a bare
  // name for other APIs). Both force a call.
  return isRecord(value);
}

// Split a payload Pi sent into the part worth replaying and its message list.
// Returns undefined for payloads that are not JSON objects.
export function payloadShell(payload: unknown): RequestPayloadShell | undefined {
  if (!isRecord(payload)) return undefined;
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(payload)) {
    if ((MESSAGE_FIELDS as readonly string[]).includes(key) || isOutputCapField(key)) continue;
    const value = sanitizeReplayValue(payload[key]);
    // Adapters leave some option keys undefined (pi-ai 1.3 sets prompt_cache_key
    // and prompt_cache_retention for providers that do not use them). Those keys
    // never reach the wire, so they are not part of the shape being replayed.
    if (value === undefined) continue;
    fields[key] = value;
  }
  const messageField = MESSAGE_FIELDS.find(field => Array.isArray(payload[field]));
  const messages = messageField === undefined ? undefined : payload[messageField];
  const shell: RequestPayloadShell = {
    fields: structuredClone(fields),
    messageCount: Array.isArray(messages) ? messages.length : 0,
  };
  return shell;
}

// Fields of a captured request that the summarize call can safely replay.
export function replayableFields(shell: RequestPayloadShell): ReplayFields {
  const fields: Record<string, unknown> = {};
  const adjusted: string[] = [];
  for (const key of Object.keys(shell.fields)) {
    const value = shell.fields[key];
    if (key === "tool_choice" && isForcedToolChoice(value)) {
      adjusted.push(key);
      continue;
    }
    fields[key] = value;
  }
  return { fields, adjusted };
}

// The replay to use for a summarize model, or undefined when the capture came
// from a different model (a different model means a different cache domain, so
// there is nothing to align with).
export function replayForCapture(
  captured: { modelKey: string; shell?: RequestPayloadShell } | undefined,
  modelKey: string,
): ReplayFields | undefined {
  if (captured?.shell === undefined || captured.modelKey !== modelKey) return undefined;
  return replayableFields(captured.shell);
}

// Pi's adapter payload with the captured shape reapplied: our messages, the
// captured everything else, and our output cap. Payloads that are not objects
// are returned untouched, so an unusual provider payload never breaks a call.
export function mergeReplayPayload(
  built: unknown,
  replay: ReplayFields | undefined,
  maxTokens: number | undefined,
): unknown {
  if (replay === undefined || !isRecord(built)) return built;
  const merged: Record<string, unknown> = { ...built, ...replay.fields };
  for (const field of MESSAGE_FIELDS) {
    if (field in built) merged[field] = built[field];
  }
  // A captured shape predates this process's request, so it cannot carry the
  // live cancellation signal. Keep the one the adapter built for this call.
  const builtConfig = built.config;
  const mergedConfig = merged.config;
  if (isRecord(builtConfig) && isRecord(mergedConfig)) {
    const config: Record<string, unknown> = { ...mergedConfig };
    if (builtConfig.abortSignal !== undefined) {
      config.abortSignal = builtConfig.abortSignal;
    }
    merged.config = config;
  }
  if (maxTokens !== undefined) {
    for (const key of OUTPUT_CAP_FIELDS) {
      if (key in merged) merged[key] = maxTokens;
    }
  }
  return merged;
}
