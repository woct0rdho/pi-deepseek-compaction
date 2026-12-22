// Client of the optional pi-read-audio service. The audio extension owns audio
// parsing, duration-based token accounting, and request-time attachment
// decisions. This extension asks it to:
// - adjust `event.preparation` (audio-aware cut point and tokensBefore) before
//   computing the summarize slice, so the handler order between extensions does
//   not matter.
// - prepare the summarize request (same Gemini audio blocks / OpenAI
//   `input_audio` parts as the previous real request), so the replayed prefix
//   remains byte-identical.
// - price messages with duration-based audio tokens for the prefix and
//   shrink-validation metrics.
//
// The protocol uses the shared `pi.events` service client in
// `service-client.ts`: discover/announce handshake, request/reply callback,
// timeout and abort handling.

import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  ServiceClientBase,
  type EventBusLike,
  type ServiceRequestOptions,
} from "./service-client.ts";

export const AUDIO_AVAILABLE_CHANNEL = "pi-read-audio/v1/available";
export const AUDIO_DISCOVER_CHANNEL = "pi-read-audio/v1/discover";
export const AUDIO_PREPARE_COMPACTION_CHANNEL = "pi-read-audio/v1/prepare-compaction";
export const AUDIO_PREPARE_REQUEST_CHANNEL = "pi-read-audio/v1/prepare-request";
export const AUDIO_ESTIMATE_MESSAGES_CHANNEL = "pi-read-audio/v1/estimate-messages";

// Healthy audio service responses are local cache/file reads. The deadline
// covers an announced service that goes silent.
export const AUDIO_SERVICE_TIMEOUT_MS = 400;

export interface AudioPrepareCompactionPayload {
  preparation: unknown;
  branchEntries: readonly unknown[];
  model: Model<any> | undefined;
}

export interface AudioPrepareCompactionRequest extends AudioPrepareCompactionPayload {
  reply: (changed?: boolean) => void;
}

export interface AudioPrepareRequestPayload {
  model: Model<any>;
  context: Context;
  options: SimpleStreamOptions;
  sessionId: string;
  cwd: string;
}

export interface AudioPrepareRequestEnvelope extends AudioPrepareRequestPayload {
  reply: (applied?: boolean) => void;
}

export interface AudioEstimateMessagesPayload {
  model: Model<any> | undefined;
  messages: readonly unknown[];
}

export interface AudioEstimateMessagesRequest extends AudioEstimateMessagesPayload {
  reply: (tokens?: number) => void;
}

export interface AudioRequestOptions extends ServiceRequestOptions {}

function booleanReply(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function tokenReply(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export class AudioServiceClient extends ServiceClientBase {
  constructor() {
    super(AUDIO_AVAILABLE_CHANNEL, AUDIO_DISCOVER_CHANNEL);
  }

  async prepareCompaction(
    events: EventBusLike,
    payload: AudioPrepareCompactionPayload,
    options: AudioRequestOptions = {},
  ): Promise<boolean> {
    const changed = await this.ask(
      events,
      AUDIO_PREPARE_COMPACTION_CHANNEL,
      reply => ({ ...payload, reply }) satisfies AudioPrepareCompactionRequest,
      booleanReply,
      options,
    );
    return changed === true;
  }

  // Mutations the audio service makes to `request.context.messages` and
  // `request.options.onPayload` are visible on the caller's objects.
  async prepareRequest(
    events: EventBusLike,
    request: AudioPrepareRequestPayload,
    options: AudioRequestOptions = {},
  ): Promise<boolean> {
    let sent: AudioPrepareRequestEnvelope | undefined;
    const applied = await this.ask(
      events,
      AUDIO_PREPARE_REQUEST_CHANNEL,
      reply => {
        sent = { ...request, reply };
        return sent;
      },
      booleanReply,
      options,
    );
    if (applied !== true) return false;
    // The service mutates the shared context/options objects in place. Also
    // copy back in case a service replaced the properties on the envelope.
    if (sent?.context && sent.context !== request.context) request.context = sent.context;
    if (sent?.options && sent.options !== request.options) request.options = sent.options;
    return true;
  }

  async estimateMessages(
    events: EventBusLike,
    payload: AudioEstimateMessagesPayload,
    options: AudioRequestOptions = {},
  ): Promise<number | undefined> {
    return this.ask(
      events,
      AUDIO_ESTIMATE_MESSAGES_CHANNEL,
      reply => ({ ...payload, reply }) satisfies AudioEstimateMessagesRequest,
      tokenReply,
      options,
    );
  }
}
