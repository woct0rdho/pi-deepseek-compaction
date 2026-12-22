// Shared plumbing for optional inter-extension services on `pi.events`.
//
// A service publishes its available channel at load and in reply to a discover
// request, so clients skip requests when the provider extension is absent
// instead of waiting out a timeout. Requests are fire-and-forget events that
// carry a `reply` callback. The client settles on the first valid reply, abort,
// or timeout.

export interface EventBusLike {
  emit(channel: string, data: unknown): void;
}

export interface ObservableEventBusLike extends EventBusLike {
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface ServiceRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_SERVICE_TIMEOUT_MS = 400;

export function requestService<T>(
  events: EventBusLike,
  channel: string,
  createPayload: (reply: (value: unknown) => void) => unknown,
  normalize: (value: unknown) => T | undefined,
  options: ServiceRequestOptions = {},
): Promise<T | undefined> {
  const { signal } = options;
  if (signal?.aborted === true) return Promise.resolve(undefined);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SERVICE_TIMEOUT_MS;
  return new Promise<T | undefined>(resolvePromise => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(value);
    };
    const onAbort = (): void => finish(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    try {
      const payload = createPayload(value => finish(normalize(value)));
      events.emit(channel, payload);
    } catch {
      finish(undefined);
    }
  });
}

export class ServiceClientBase {
  protected announced = false;
  protected unavailable = false;
  private readonly availableChannel: string;
  private readonly discoverChannel: string;

  constructor(availableChannel: string, discoverChannel: string) {
    this.availableChannel = availableChannel;
    this.discoverChannel = discoverChannel;
  }

  watch(events: ObservableEventBusLike): void {
    events.on(this.availableChannel, () => {
      this.announced = true;
    });
  }

  protected ensureAvailable(events: EventBusLike): boolean {
    if (this.unavailable) return false;
    if (!this.announced) {
      try {
        events.emit(this.discoverChannel, {});
      } catch {
        // treat as unavailable below
      }
      if (!this.announced) {
        this.unavailable = true;
        return false;
      }
    }
    return true;
  }

  protected async ask<T>(
    events: EventBusLike,
    channel: string,
    createPayload: (reply: (value: unknown) => void) => unknown,
    normalize: (value: unknown) => T | undefined,
    options: ServiceRequestOptions = {},
  ): Promise<T | undefined> {
    if (!this.ensureAvailable(events)) return undefined;
    const value = await requestService(events, channel, createPayload, normalize, options);
    if (value === undefined && options.signal?.aborted !== true) {
      this.unavailable = true;
    }
    return value;
  }
}
