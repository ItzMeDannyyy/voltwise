export type RelayTimingLine = "high" | "low" | "all";

export interface RelayTimingRecord {
  id: string;
  line: RelayTimingLine;
  on: boolean;
  status: "pending" | "matched";
  sentAt: number;
  receivedAt: number | null;
  backendRoundTripMs: number | null;
  rxMs: number | null;
  appliedMs: number | null;
  deviceProcessingMs: number | null;
}

export interface RelayTimingSentInput {
  id: string;
  line: RelayTimingLine;
  on: boolean;
  sentAt: number;
}

export interface RelayTimingConfirmationInput {
  cmdId: string;
  receivedAt: number;
  rxMs?: number;
  appliedMs?: number;
}

export interface RelayTimingTracker {
  recordSent(input: RelayTimingSentInput): RelayTimingRecord;
  recordConfirmation(input: RelayTimingConfirmationInput): RelayTimingRecord | null;
  get(id: string): RelayTimingRecord | null;
  list(): RelayTimingRecord[];
  clear(): void;
  size(): number;
}

/**
 * Creates a bounded in-memory ring tracker correlating outbound relay commands
 * (`relay/set`) with firmware confirmations (`relay/state`) by command ID.
 */
export function createRelayTimingTracker(maxSize = 200): RelayTimingTracker {
  if (!Number.isInteger(maxSize) || maxSize <= 0) {
    throw new Error("maxSize must be a positive integer.");
  }

  const entries = new Map<string, RelayTimingRecord>();

  const recordSent = (input: RelayTimingSentInput): RelayTimingRecord => {
    if (entries.has(input.id)) {
      entries.delete(input.id);
    }

    const record: RelayTimingRecord = {
      id: input.id,
      line: input.line,
      on: input.on,
      status: "pending",
      sentAt: input.sentAt,
      receivedAt: null,
      backendRoundTripMs: null,
      rxMs: null,
      appliedMs: null,
      deviceProcessingMs: null,
    };

    entries.set(input.id, record);

    while (entries.size > maxSize) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }

    return { ...record };
  };

  const recordConfirmation = (
    input: RelayTimingConfirmationInput
  ): RelayTimingRecord | null => {
    const existing = entries.get(input.cmdId);
    if (!existing || existing.status === "matched") {
      return null;
    }

    const validDeviceMs =
      typeof input.rxMs === "number" &&
      Number.isFinite(input.rxMs) &&
      typeof input.appliedMs === "number" &&
      Number.isFinite(input.appliedMs) &&
      input.appliedMs >= input.rxMs;

    existing.status = "matched";
    existing.receivedAt = input.receivedAt;
    existing.backendRoundTripMs = Math.max(0, input.receivedAt - existing.sentAt);
    existing.rxMs = validDeviceMs ? input.rxMs! : null;
    existing.appliedMs = validDeviceMs ? input.appliedMs! : null;
    existing.deviceProcessingMs = validDeviceMs ? input.appliedMs! - input.rxMs! : null;

    return { ...existing };
  };

  const get = (id: string): RelayTimingRecord | null => {
    const entry = entries.get(id);
    return entry ? { ...entry } : null;
  };

  const list = (): RelayTimingRecord[] =>
    Array.from(entries.values(), (entry) => ({ ...entry }));

  const clear = (): void => {
    entries.clear();
  };

  const size = (): number => entries.size;

  return {
    recordSent,
    recordConfirmation,
    get,
    list,
    clear,
    size,
  };
}
