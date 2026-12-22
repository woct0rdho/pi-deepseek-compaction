import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUDIO_AVAILABLE_CHANNEL,
  AUDIO_DISCOVER_CHANNEL,
  AUDIO_ESTIMATE_MESSAGES_CHANNEL,
  AudioServiceClient,
  AUDIO_PREPARE_COMPACTION_CHANNEL,
  AUDIO_PREPARE_REQUEST_CHANNEL,
  AUDIO_SERVICE_TIMEOUT_MS,
} from "../../src/audio.ts";

function makeEvents() {
  const listeners = new Map<string, Set<(data: any) => any>>();
  const emitted: Array<{ channel: string; data: any }> = [];
  return {
    emitted,
    on(channel: string, handler: (data: any) => any) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel: string, data: any) {
      emitted.push({ channel, data });
      for (const handler of [...(listeners.get(channel) ?? [])]) {
        try {
          const result = handler(data);
          if (result && typeof result.then === "function") void result.catch(() => {});
        } catch {
          // ignore
        }
      }
    },
  };
}

describe("AudioServiceClient", () => {
  it("uses a timeout short enough for an ordinary compaction", () => {
    assert.ok(AUDIO_SERVICE_TIMEOUT_MS > 0 && AUDIO_SERVICE_TIMEOUT_MS <= 1000);
  });

  it("skips requests when no audio service announces itself", async () => {
    const events = makeEvents();
    const client = new AudioServiceClient();
    client.watch(events);
    const preparation = { firstKeptEntryId: "e1" };
    const changed = await client.prepareCompaction(events, {
      preparation,
      branchEntries: [],
      model: undefined,
    });
    assert.equal(changed, false);
    assert.ok(events.emitted.some((entry) => entry.channel === AUDIO_DISCOVER_CHANNEL));
    assert.equal(events.emitted.some((entry) => entry.channel === AUDIO_PREPARE_COMPACTION_CHANNEL), false);
  });

  it("forwards preparation, request, and pricing calls after announcement", async () => {
    const events = makeEvents();
    const client = new AudioServiceClient();
    client.watch(events);
    events.emit(AUDIO_AVAILABLE_CHANNEL, {});
    events.on(AUDIO_PREPARE_COMPACTION_CHANNEL, (data: any) => {
      data.preparation.firstKeptEntryId = "e2";
      data.preparation.tokensBefore = 123;
      data.reply(true);
    });
    events.on(AUDIO_PREPARE_REQUEST_CHANNEL, (data: any) => {
      data.context.messages = [...data.context.messages, { role: "user", content: "audio" }];
      const previous = data.options.onPayload;
      data.options.onPayload = async (payload: unknown) => ({ ...(payload as object), prepared: true, previous });
      data.reply(true);
    });
    events.on(AUDIO_ESTIMATE_MESSAGES_CHANNEL, (data: any) => {
      data.reply(data.messages.length * 100);
    });

    const preparation: any = { firstKeptEntryId: "e1", tokensBefore: 0 };
    assert.equal(
      await client.prepareCompaction(events, {
        preparation,
        branchEntries: [{ id: "e1" }],
        model: undefined,
      }),
      true,
    );
    assert.equal(preparation.firstKeptEntryId, "e2");
    assert.equal(preparation.tokensBefore, 123);

    const context: any = { messages: [{ role: "user", content: "hi" }] };
    const options: any = { sessionId: "session-1", onPayload: async (p: unknown) => p };
    assert.equal(
      await client.prepareRequest(events, {
        model: {} as any,
        context,
        options,
        sessionId: "session-1",
        cwd: "C:\\work",
      }),
      true,
    );
    assert.equal(context.messages.length, 2);
    assert.equal(typeof options.onPayload, "function");
    const transformed = await options.onPayload({ input: [] });
    assert.equal(transformed.prepared, true);

    assert.equal(
      await client.estimateMessages(events, {
        model: undefined,
        messages: [{}, {}, {}],
      }),
      300,
    );
  });

  it("marks an announced but silent service unavailable after one timeout", async () => {
    const events = makeEvents();
    const client = new AudioServiceClient();
    client.watch(events);
    events.emit(AUDIO_AVAILABLE_CHANNEL, {});
    events.on(AUDIO_PREPARE_COMPACTION_CHANNEL, () => {
      // no reply
    });
    const start = Date.now();
    const changed = await client.prepareCompaction(
      events,
      { preparation: {}, branchEntries: [], model: undefined },
      { timeoutMs: 20 },
    );
    assert.equal(changed, false);
    assert.ok(Date.now() - start >= 10);
    // Later calls short-circuit without emitting another request.
    const before = events.emitted.length;
    await client.prepareCompaction(events, { preparation: {}, branchEntries: [], model: undefined });
    assert.equal(events.emitted.length, before);
  });

  it("does not mark the service unavailable when the compaction was aborted", async () => {
    const events = makeEvents();
    const client = new AudioServiceClient();
    client.watch(events);
    events.emit(AUDIO_AVAILABLE_CHANNEL, {});
    events.on(AUDIO_PREPARE_COMPACTION_CHANNEL, () => {
      // no reply
    });
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await client.prepareCompaction(
        events,
        { preparation: {}, branchEntries: [], model: undefined },
        { signal: controller.signal },
      ),
      false,
    );
    // Still available: attach a responder and try again.
    events.on(AUDIO_PREPARE_COMPACTION_CHANNEL, (data: any) => data.reply(true));
    assert.equal(
      await client.prepareCompaction(events, { preparation: {}, branchEntries: [], model: undefined }),
      true,
    );
  });
});
