// Unit tests for the pure relay-timing ring tracker (src/lib/relayTimingTracker.ts)
// and the correlated relay command / timing endpoint in iot + mqtt.ts.

import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import type { Request, Response, NextFunction } from "express";

type AnyFn = (...args: any[]) => any;

// ---- Mock the Prisma client (dashboard.test.ts / iot.test.ts pattern) ----
const prismaMock = {
  user: { findUnique: jest.fn<AnyFn>() },
  energyReading: {
    create: jest.fn<AnyFn>(),
    deleteMany: jest.fn<AnyFn>(),
  },
  device: {
    findFirst: jest.fn<AnyFn>(),
    create: jest.fn<AnyFn>(),
    updateMany: jest.fn<AnyFn>(),
  },
  session: {
    findFirst: jest.fn<AnyFn>(),
  },
};

jest.unstable_mockModule("../src/lib/prisma.ts", () => ({
  prisma: prismaMock,
}));

// ---- Mock mqtt so no real broker is touched ----
const mqttClientMock = {
  connected: true,
  on: jest.fn<AnyFn>(),
  subscribe: jest.fn<AnyFn>(),
  publish: jest.fn<AnyFn>(),
  end: jest.fn<AnyFn>(),
};

const connectMock = jest.fn<AnyFn>(() => mqttClientMock);

jest.unstable_mockModule("mqtt", () => ({
  default: { connect: connectMock },
  connect: connectMock,
}));

const { createRelayTimingTracker } = await import("../src/lib/relayTimingTracker.ts");
const mqttLib = await import("../src/lib/mqtt.ts");
const iotController = await import("../src/modules/iot/iot.controller.ts");

const RELAY_STATE_TOPIC = "voltwise/esp32-01/relay/state";

function createRes() {
  const res = {
    statusCode: 0,
    body: null as unknown,
    status: jest.fn<AnyFn>(),
    json: jest.fn<AnyFn>(),
  };
  res.status.mockImplementation((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json.mockImplementation((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res;
}

describe("createRelayTimingTracker (pure ring + matching)", () => {
  it("records a sent command as pending and matches confirmation with round-trip & device processing", () => {
    const tracker = createRelayTimingTracker(200);

    const pending = tracker.recordSent({
      id: "cmd-01",
      line: "low",
      on: false,
      sentAt: 1_000_000,
    });

    expect(pending).toEqual({
      id: "cmd-01",
      line: "low",
      on: false,
      status: "pending",
      sentAt: 1_000_000,
      receivedAt: null,
      backendRoundTripMs: null,
      rxMs: null,
      appliedMs: null,
      deviceProcessingMs: null,
    });

    const matched = tracker.recordConfirmation({
      cmdId: "cmd-01",
      receivedAt: 1_000_142,
      rxMs: 52_000,
      appliedMs: 52_004,
    });

    expect(matched).toEqual({
      id: "cmd-01",
      line: "low",
      on: false,
      status: "matched",
      sentAt: 1_000_000,
      receivedAt: 1_000_142,
      backendRoundTripMs: 142,
      rxMs: 52_000,
      appliedMs: 52_004,
      deviceProcessingMs: 4,
    });
    expect(tracker.get("cmd-01")).toEqual(matched);
  });

  it("ignores unknown cmdId and does not overwrite an already-matched record", () => {
    const tracker = createRelayTimingTracker(200);
    expect(
      tracker.recordConfirmation({
        cmdId: "missing",
        receivedAt: 2_000,
        rxMs: 10,
        appliedMs: 12,
      })
    ).toBeNull();

    tracker.recordSent({ id: "cmd-02", line: "high", on: true, sentAt: 1_000 });
    const first = tracker.recordConfirmation({
      cmdId: "cmd-02",
      receivedAt: 1_120,
      rxMs: 200,
      appliedMs: 252,
    });
    expect(first?.backendRoundTripMs).toBe(120);
    expect(first?.deviceProcessingMs).toBe(52);

    // Duplicate/replayed state message must not overwrite the first match
    const second = tracker.recordConfirmation({
      cmdId: "cmd-02",
      receivedAt: 5_000,
      rxMs: 900,
      appliedMs: 999,
    });
    expect(second).toBeNull();
    expect(tracker.get("cmd-02")?.backendRoundTripMs).toBe(120);
  });

  it("sets deviceProcessingMs to null when rxMs/appliedMs are missing or invalid", () => {
    const tracker = createRelayTimingTracker(200);
    tracker.recordSent({ id: "cmd-no-dev", line: "low", on: true, sentAt: 1_000 });

    const matched = tracker.recordConfirmation({
      cmdId: "cmd-no-dev",
      receivedAt: 1_085,
    });
    expect(matched?.status).toBe("matched");
    expect(matched?.backendRoundTripMs).toBe(85);
    expect(matched?.deviceProcessingMs).toBeNull();

    tracker.recordSent({ id: "cmd-bad-dev", line: "low", on: false, sentAt: 2_000 });
    const bad = tracker.recordConfirmation({
      cmdId: "cmd-bad-dev",
      receivedAt: 2_050,
      rxMs: 500,
      appliedMs: 400, // invalid: appliedMs < rxMs
    });
    expect(bad?.deviceProcessingMs).toBeNull();
  });

  it("evicts oldest entries once capacity is exceeded (ring size 3 and default 200)", () => {
    const small = createRelayTimingTracker(3);
    small.recordSent({ id: "a", line: "low", on: false, sentAt: 1 });
    small.recordSent({ id: "b", line: "low", on: true, sentAt: 2 });
    small.recordSent({ id: "c", line: "low", on: false, sentAt: 3 });
    small.recordSent({ id: "d", line: "low", on: true, sentAt: 4 });

    expect(small.size()).toBe(3);
    expect(small.get("a")).toBeNull();
    expect(small.list().map((r) => r.id)).toEqual(["b", "c", "d"]);

    // Default ring size 200 keeps last 200 entries
    const ring200 = createRelayTimingTracker();
    for (let i = 0; i < 205; i++) {
      ring200.recordSent({ id: `r-${i}`, line: "low", on: i % 2 === 0, sentAt: 1000 + i });
    }
    expect(ring200.size()).toBe(200);
    expect(ring200.get("r-0")).toBeNull();
    expect(ring200.get("r-4")).toBeNull();
    expect(ring200.get("r-5")).not.toBeNull();
    expect(ring200.get("r-204")).not.toBeNull();
  });

  it("refreshes position when re-recording an existing id", () => {
    const tracker = createRelayTimingTracker(3);
    tracker.recordSent({ id: "a", line: "low", on: false, sentAt: 1 });
    tracker.recordSent({ id: "b", line: "low", on: true, sentAt: 2 });
    tracker.recordSent({ id: "c", line: "low", on: false, sentAt: 3 });
    tracker.recordSent({ id: "a", line: "low", on: true, sentAt: 4 });
    tracker.recordSent({ id: "d", line: "low", on: false, sentAt: 5 });

    expect(tracker.size()).toBe(3);
    expect(tracker.get("b")).toBeNull();
    expect(tracker.list().map((r) => r.id)).toEqual(["c", "a", "d"]);
  });
});

describe("iot relay timing integration (POST /relay + GET /relay-timing + handleMessage)", () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.MQTT_HOST = "broker.example.com";
    process.env.MQTT_PORT = "8883";
    process.env.MQTT_USERNAME = "user";
    process.env.MQTT_PASSWORD = "pass";
    delete process.env.MQTT_DEVICE_UID;
    mqttClientMock.connected = true;
    mqttLib.clearRelayTimingRecords();
    prismaMock.user.findUnique.mockResolvedValue({ id: 7 });
    await mqttLib.initMqtt();
  });

  it("returns sentAt from POST /api/iot/relay and correlates non-retained relay/state via GET /api/iot/relay-timing", async () => {
    const postReq = {
      body: { on: false, line: "low", id: "t-low-1f" },
    } as unknown as Request;
    const postRes = createRes();
    const next = jest.fn<AnyFn>() as unknown as NextFunction;

    await iotController.setRelay(postReq, postRes as unknown as Response, next);

    expect(postRes.statusCode).toBe(200);
    expect(mqttClientMock.publish).toHaveBeenCalledWith(
      "voltwise/esp32-01/relay/set",
      JSON.stringify({ on: false, line: "low", id: "t-low-1f" }),
      { qos: 1 }
    );
    const postBody = postRes.body as {
      success: boolean;
      data: { sentAt: number; id: string };
    };
    expect(postBody.success).toBe(true);
    expect(typeof postBody.data.sentAt).toBe("number");
    expect(postBody.data.id).toBe("t-low-1f");

    // Before ESP32 responds, GET /relay-timing returns pending
    const pendingReq = { query: { id: "t-low-1f" } } as unknown as Request;
    const pendingRes = createRes();
    await iotController.getRelayTiming(pendingReq, pendingRes as unknown as Response, next);
    expect(pendingRes.statusCode).toBe(200);
    expect((pendingRes.body as { data: { status: string } }).data.status).toBe("pending");

    // Retained message carrying cmdId must NOT count as a response
    await mqttLib.handleMessage(
      RELAY_STATE_TOPIC,
      Buffer.from(
        JSON.stringify({
          on: false,
          lowOn: false,
          highOn: true,
          reason: "remote",
          cmdId: "t-low-1f",
          rxMs: 1000,
          appliedMs: 1002,
        })
      ),
      { retained: true }
    );

    const stillPendingRes = createRes();
    await iotController.getRelayTiming(pendingReq, stillPendingRes as unknown as Response, next);
    expect((stillPendingRes.body as { data: { status: string } }).data.status).toBe("pending");

    // Live non-retained confirmation matches the pending entry
    await mqttLib.handleMessage(
      RELAY_STATE_TOPIC,
      Buffer.from(
        JSON.stringify({
          on: false,
          lowOn: false,
          highOn: true,
          reason: "remote",
          cmdId: "t-low-1f",
          rxMs: 10_500,
          appliedMs: 10_503,
        })
      ),
      { retained: false }
    );

    const matchedRes = createRes();
    await iotController.getRelayTiming(pendingReq, matchedRes as unknown as Response, next);
    expect(matchedRes.statusCode).toBe(200);
    const matchedBody = matchedRes.body as {
      success: boolean;
      data: {
        status: string;
        id: string;
        line: string;
        on: boolean;
        sentAt: number;
        receivedAt: number;
        backendRoundTripMs: number;
        deviceProcessingMs: number;
      };
    };
    expect(matchedBody.success).toBe(true);
    expect(matchedBody.data).toMatchObject({
      status: "matched",
      id: "t-low-1f",
      line: "low",
      on: false,
      sentAt: postBody.data.sentAt,
      deviceProcessingMs: 3,
    });
    expect(matchedBody.data.backendRoundTripMs).toBeGreaterThanOrEqual(0);
    expect(matchedBody.data.receivedAt).toBeGreaterThanOrEqual(postBody.data.sentAt);
  });

  it("validates id on POST /relay and GET /relay-timing, and returns pending for unknown id", async () => {
    const next = jest.fn<AnyFn>() as unknown as NextFunction;

    const badPost = {
      body: { on: true, line: "low", id: "x".repeat(33) },
    } as unknown as Request;
    const badPostRes = createRes();
    await iotController.setRelay(badPost, badPostRes as unknown as Response, next);
    expect(badPostRes.statusCode).toBe(400);
    expect(mqttClientMock.publish).not.toHaveBeenCalled();

    const emptyPost = {
      body: { on: true, line: "low", id: "   " },
    } as unknown as Request;
    const emptyPostRes = createRes();
    await iotController.setRelay(emptyPost, emptyPostRes as unknown as Response, next);
    expect(emptyPostRes.statusCode).toBe(400);

    const missingQuery = { query: {} } as unknown as Request;
    const missingQueryRes = createRes();
    await iotController.getRelayTiming(missingQuery, missingQueryRes as unknown as Response, next);
    expect(missingQueryRes.statusCode).toBe(400);

    const unknownQuery = { query: { id: "never-sent" } } as unknown as Request;
    const unknownRes = createRes();
    await iotController.getRelayTiming(unknownQuery, unknownRes as unknown as Response, next);
    expect(unknownRes.statusCode).toBe(200);
    expect((unknownRes.body as { data: { status: string; id: string } }).data).toMatchObject({
      status: "pending",
      id: "never-sent",
    });
  });
});
