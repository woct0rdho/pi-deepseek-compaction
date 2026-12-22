import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { payloadShell, replayableFields } from "../../src/replay.ts";
import {
  SummarizeError,
  assertSummaryShrinks,
  runSummarizeCall,
  validateSummaryResponse,
  type CompleteFunction,
} from "../../src/summarize.ts";

const USAGE: Usage = {
  input: 100,
  output: 10,
  cacheRead: 900,
  cacheWrite: 0,
  totalTokens: 1010,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "SUMMARY" }],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: USAGE,
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  } as AssistantMessage;
}

describe("validateSummaryResponse", () => {
  it("joins text blocks", () => {
    const summary = validateSummaryResponse(
      assistant({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }),
    );
    assert.equal(summary, "one\ntwo");
  });

  it("rejects provider errors", () => {
    assert.throws(
      () => validateSummaryResponse(assistant({ stopReason: "error", errorMessage: "boom" })),
      /boom/,
    );
  });

  it("rejects an aborted generation", () => {
    assert.throws(() => validateSummaryResponse(assistant({ stopReason: "aborted" })), SummarizeError);
  });

  it("rejects a truncated generation", () => {
    assert.throws(() => validateSummaryResponse(assistant({ stopReason: "length" })), /incomplete/);
  });

  it("rejects a tool call", () => {
    assert.throws(
      () =>
        validateSummaryResponse(
          assistant({ content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] }),
        ),
      /call a tool/,
    );
  });

  it("rejects empty text", () => {
    assert.throws(() => validateSummaryResponse(assistant({ content: [] })), /no text/);
  });
});

describe("assertSummaryShrinks", () => {
  it("accepts a summary smaller than the replaced history", () => {
    const result = assertSummaryShrinks("short summary", 5_000);
    assert.ok(result.summaryTokens > 0);
    assert.ok(result.replacementTokens < 5_000);
  });

  it("rejects a summary that is not smaller", () => {
    assert.throws(() => assertSummaryShrinks("x".repeat(4_000), 100), /not smaller/);
  });
});

describe("runSummarizeCall", () => {
  const model = {
    id: "deepseek-flash",
    provider: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 384_000,
  } as unknown as Model<any>;

  it("sends the replayed prefix plus instruction with tool choice disabled", async () => {
    const calls: Array<{ context: unknown; options: Record<string, unknown> }> = [];
    const complete = (async (_model: unknown, context: unknown, options: Record<string, unknown>) => {
      calls.push({ context, options });
      return assistant({});
    }) as unknown as CompleteFunction;

    const outcome = await runSummarizeCall(
      {
        model,
        context: {
          systemPrompt: "SYSTEM",
          messages: [
            { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 },
            { role: "user", content: [{ type: "text", text: "INSTRUCTION" }], timestamp: 1 },
          ],
          tools: [{ name: "read", description: "d", parameters: { type: "object" } }],
        },
        maxTokens: 4096,
        reasoning: "high",
        cacheRetention: "none",
        sessionId: "session-1",
      },
      complete,
    );

    assert.equal(outcome.summary, "SUMMARY");
    assert.equal(outcome.usage, USAGE);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.context, {
      systemPrompt: "SYSTEM",
      messages: [
        { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "INSTRUCTION" }], timestamp: 1 },
      ],
      tools: [{ name: "read", description: "d", parameters: { type: "object" } }],
    });
    assert.equal(calls[0]?.options.maxTokens, 4096);
    assert.equal(calls[0]?.options.cacheRetention, "none");
    assert.equal(calls[0]?.options.reasoning, "high");
    assert.equal(calls[0]?.options.sessionId, "session-1");
    // No tool choice of its own: the request shape is replayed from the last
    // real request, and a `tool_choice: "none"` here would create a different
    // cache entry (measured on DeepSeek).
    assert.equal("toolChoice" in (calls[0]?.options ?? {}), false);
    assert.equal(typeof calls[0]?.options.onPayload, "function");
    assert.equal("apiKey" in (calls[0]?.options ?? {}), false);

    // The payload callback reapplies the captured shape onto the adapter's build.
    const built = { messages: ["ours"], max_tokens: 8, model: "m" };
    const merged = (calls[0]?.options.onPayload as (payload: unknown) => unknown)(built) as Record<string, unknown>;
    assert.deepEqual(merged, built);
  });

  it("keeps the live Google abort signal through the replay callback", async () => {
    const controller = new AbortController();
    const replay = replayableFields(payloadShell({
      messages: ["stale"],
      config: { thinkingConfig: { thinkingLevel: "HIGH" } },
    })!);
    let seen: Record<string, unknown> | undefined;
    const complete = (async (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
      const built = {
        messages: ["ours"],
        config: { abortSignal: controller.signal, automaticContinuation: false },
      };
      seen = (options.onPayload as (payload: unknown) => unknown)(built) as Record<string, unknown>;
      return assistant({});
    }) as unknown as CompleteFunction;

    await runSummarizeCall(
      {
        model,
        context: { messages: [] },
        maxTokens: 100,
        reasoning: undefined,
        cacheRetention: "none",
        sessionId: "session-1",
        replay,
        signal: controller.signal,
      },
      complete,
    );
    const config = seen?.config as { abortSignal: AbortSignal; thinkingConfig: unknown };
    assert.equal(config.abortSignal, controller.signal);
    assert.deepEqual(config.thinkingConfig, { thinkingLevel: "HIGH" });
  });

  it("omits reasoning when the call runs without thinking", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const complete = (async (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
      calls.push(options);
      return assistant({});
    }) as unknown as CompleteFunction;

    await runSummarizeCall(
      {
        model,
        context: { messages: [] },
        maxTokens: 100,
        reasoning: undefined,
        cacheRetention: "none",
        sessionId: "session-1",
      },
      complete,
    );
    assert.equal("reasoning" in (calls[0] ?? {}), false);
  });

  it("invokes prepare before sending and lets it modify context and options", async () => {
    let seenContext: unknown;
    let seenOnPayload: unknown;
    const preparedContext: any = {
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 0 }],
    };
    const complete = (async (_model: unknown, context: unknown, options: Record<string, unknown>) => {
      seenContext = context;
      seenOnPayload = options.onPayload;
      return assistant({});
    }) as unknown as CompleteFunction;
    await runSummarizeCall(
      {
        model,
        context: preparedContext,
        maxTokens: 100,
        reasoning: undefined,
        cacheRetention: "none",
        sessionId: "session-1",
        prepare: ({ context, options }) => {
          (context.messages as any[]).push({ role: "user", content: [{ type: "text", text: "AUDIO" }], timestamp: 1 });
          const previous = options.onPayload;
          options.onPayload = async (payload: unknown) => {
            const base = previous ? await previous(payload, model) : payload;
            return { ...(base as object), prepared: true };
          };
        },
      },
      complete,
    );
    assert.equal(seenContext, preparedContext);
    assert.equal((seenContext as any).messages.length, 2);
    assert.equal(typeof seenOnPayload, "function");
    const built = { messages: ["ours"], max_tokens: 8 };
    const result = await (seenOnPayload as (payload: unknown) => Promise<Record<string, unknown>>)(built);
    assert.equal(result.prepared, true);
    assert.deepEqual(result.messages, ["ours"]);
  });

  it("propagates a rejected provider call", async () => {
    const complete = (async () => {
      throw new Error("network down");
    }) as unknown as CompleteFunction;
    await assert.rejects(
      runSummarizeCall(
        {
          model,
          context: { messages: [] },
          maxTokens: 100,
          reasoning: undefined,
          cacheRetention: "none",
          sessionId: "session-1",
        },
        complete,
      ),
      /network down/,
    );
  });
});
