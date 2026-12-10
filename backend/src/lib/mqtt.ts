// Documentation only: MQTT client singleton for the IoT layer (HiveMQ Cloud).
// Connects over TLS (mqtts://) using credentials from .env, subscribes to the
// device's telemetry / relay-state / status topics, and ingests telemetry into
// the EnergyReading table as whole-home readings (deviceId = null) owned by
// the account named in MQTT_INGEST_USER_EMAIL. Also exposes the command path
// used by the iot module to publish relay on/off commands, plus an in-memory
// snapshot of the device's last-known state for GET /api/iot/status.

import mqtt, { type MqttClient } from "mqtt";
import { prisma } from "./prisma.ts";
import { AppError } from "./AppError.ts";
import { createLoadDetector } from "./loadDetector.ts";
import {
  createAnomalyGuard,
  formatSubtypeLabel,
  type TripTargetLine,
} from "./anomalyGuard.ts";
import { createAlert } from "../modules/alerts/alerts.service.ts";
import {
  classifyTelemetry,
  matchOrTagDevice,
  DeviceStatus,
  isMlEnabled,
  type MLPrediction,
  type RFAnomalyPrediction,
} from "./mlService.ts";
import {
  createRelayTimingTracker,
  type RelayTimingRecord,
} from "./relayTimingTracker.ts";

export type { RelayTimingRecord };

export interface RelayState {
  on: boolean;
  reason: string; // "boot" | "remote" | "overpower" | "low_overpower" | "high_overpower" | "countdown"
  highOn?: boolean;
  lowOn?: boolean;
  staggering?: boolean;
  staggerSeconds?: number;
  lowOverpowerLatched?: boolean;
  highOverpowerLatched?: boolean;
  cmdId?: string;
  rxMs?: number;
  appliedMs?: number;
  updatedAt: string;
}

// Numeric fields of a telemetry message. Keys mirror EnergyReading columns,
// plus optional per-line dual-PZEM breakdowns (Low Load + High Load).
export interface TelemetryPayload {
  voltage?: number;
  current?: number;
  watts: number;
  kwh: number;
  totalKwh?: number;
  frequency?: number;
  powerFactor?: number;
  lowWatts?: number;
  lowCurrent?: number;
  lowVoltage?: number;
  lowTotalKwh?: number;
  lowPowerFactor?: number;
  lowValid?: boolean;
  highWatts?: number;
  highCurrent?: number;
  highVoltage?: number;
  highTotalKwh?: number;
  highPowerFactor?: number;
  highValid?: boolean;
}

// Active data collection session for isolated appliance profiling
export interface ActiveCollectionSession {
  applianceName: string;
  deviceId: number | null;
  startedAt: string;
  sampleCount: number;
}

export interface SafetyConfig {
  enabled: boolean;
  thresholdWatts: number;
}

export interface CountdownConfig {
  enabled: boolean;
  seconds: number;
}

// Last-known device state, fed by retained status/relay messages + telemetry.
export interface IotState {
  // The UID this backend ingests from (MQTT_DEVICE_UID). Reported so the app
  // can tell the user when its own pairing points at a different board — the
  // dashboard would then show live readings that are never being stored.
  deviceUid: string;
  brokerConnected: boolean;
  deviceOnline: boolean;
  relay: RelayState | null;
  safety: SafetyConfig | null;
  countdown: CountdownConfig | null;
  lastTelemetry: TelemetryPayload | null;
  lastTelemetryAt: string | null;
  activeCollection?: ActiveCollectionSession | null;
  lastMlPrediction?: MLPrediction | null;
  lastRfAnomaly?: RFAnomalyPrediction | null;
  lastApplianceDetected?: string | null;
}

let activeCollection: ActiveCollectionSession | null = null;

const relayTimingTracker = createRelayTimingTracker(200);

export const setActiveCollection = (session: ActiveCollectionSession | null): void => {
  activeCollection = session;
};

export const getActiveCollection = (): ActiveCollectionSession | null => activeCollection;

// deviceUid is resolved from env on every read rather than captured here, so
// the snapshot can never report a UID the topic helpers are no longer using.
const state: Omit<IotState, "deviceUid"> = {
  brokerConnected: false,
  deviceOnline: false,
  relay: null,
  safety: { enabled: true, thresholdWatts: 3000 },
  countdown: { enabled: false, seconds: 1800 },
  lastTelemetry: null,
  lastTelemetryAt: null,
  lastMlPrediction: null,
  lastRfAnomaly: null,
  lastApplianceDetected: null,
};

const isRfAutoTripEnabled = (): boolean =>
  process.env.RF_AUTO_TRIP_ENABLED !== "false";

// Tier 2 Random Forest persistence filter (default: >= 0.85 confidence across
// 3 consecutive ~2 s readings = 6 s confirmation window, masking 1-2 s inrush spikes).
const rfAnomalyGuard = createAnomalyGuard({
  tripConfidenceThreshold: Number(process.env.RF_TRIP_CONFIDENCE ?? 0.85),
  sustainSamples: Number(process.env.RF_TRIP_PERSISTENCE_SAMPLES ?? 3),
  alertCooldownMs: Number(process.env.RF_ALERT_COOLDOWN_MS ?? 60_000),
  tripCooldownMs: Number(process.env.RF_TRIP_COOLDOWN_MS ?? 30_000),
});



let client: MqttClient | null = null;

// Resolved once at startup; null means "no ingest user" and telemetry is only
// mirrored into the in-memory state, never written to the database.
let ingestUserId: number | null = null;

// Timestamp of the last EnergyReading insert, for the optional throttle.
let lastInsertAtMs = 0;

// Track active appliance transitions to avoid spamming notification modals
let lastActiveAppliance: string | null = null;
// Throttle periodic DB cleanup when load sits at 0 W / no AC (ms)
let lastIdleDbSyncMs = 0;

// Clears any stale ACTIVE devices in PostgreSQL when live telemetry shows < 5 W
// (falling back to UNPOWERED when no AC voltage / valid PZEM channel is present).
const syncIdleDevicesOnZeroLoad = async (
  currentUserId: number,
  telemetry: TelemetryPayload,
  nowMs: number
): Promise<void> => {
  const hasAcInput =
    telemetry.lowValid !== undefined || telemetry.highValid !== undefined
      ? telemetry.lowValid === true || telemetry.highValid === true
      : (telemetry.voltage ?? 0) >= 50;
  const targetStatus = hasAcInput ? DeviceStatus.IDLE : DeviceStatus.UNPOWERED;

  if (lastActiveAppliance !== null || nowMs - lastIdleDbSyncMs >= 10_000) {
    lastIdleDbSyncMs = nowMs;
    if (typeof prisma.device?.updateMany === "function") {
      try {
        await prisma.device.updateMany({
          where: { userId: currentUserId, status: DeviceStatus.ACTIVE },
          data: { status: targetStatus },
        });
      } catch {}
    }

    if (lastActiveAppliance !== null) {
      lastActiveAppliance = null;
      publishEvent({
        type: "appliance_off",
        dominantAppliance: null,
        deltaWatts: telemetry.watts,
        at: new Date(nowMs).toISOString(),
      });
    }
  }
};

// Step-change detector for "a new appliance just switched on" suggestions.
// Thresholds are tunable via env; created lazily so tests (and a process that
// sets env late) always see the effective configuration.
let loadDetector: ReturnType<typeof createLoadDetector> | null = null;
const getLoadDetector = () => {
  if (!loadDetector) {
    loadDetector = createLoadDetector({
      deltaThresholdWatts: Number(process.env.LOAD_DETECT_DELTA_WATTS ?? 60),
      sustainSamples: Number(process.env.LOAD_DETECT_SUSTAIN_SAMPLES ?? 3),
      cooldownMs: Number(process.env.LOAD_DETECT_COOLDOWN_MS ?? 120_000),
    });
  }
  return loadDetector;
};

// Documentation only: Builds the topic string for this deployment's device.
// The UID must match DEVICE_UID in the firmware's secrets.h.
const deviceUid = (): string => process.env.MQTT_DEVICE_UID ?? "esp32-01";
const topic = (suffix: string): string => `voltwise/${deviceUid()}/${suffix}`;

// Documentation only: Looks up the account that owns ingested readings
// (MQTT_INGEST_USER_EMAIL, default demo@voltwise.app) and caches its id.
// Returns the id, or null (with a warning) when the account doesn't exist —
// ingestion is skipped in that case but the process keeps running.
export const resolveIngestUser = async (): Promise<number | null> => {
  const email = process.env.MQTT_INGEST_USER_EMAIL ?? "demo@voltwise.app";
  const user = await prisma.user.findUnique({ where: { email } });

  if (!user) {
    console.warn(
      `MQTT ingest: no account found for "${email}" — telemetry will NOT be saved to the database. ` +
        `Run "npm run seed" or set MQTT_INGEST_USER_EMAIL to an existing account.`
    );
    ingestUserId = null;
    return null;
  }

  ingestUserId = user.id;
  console.log(`MQTT ingest: readings will be stored for ${email} (user #${user.id}).`);
  return user.id;
};

/**
 * Resolves the effective user for telemetry ingestion.
 * Prioritizes the most recently active non-revoked session,
 * so when a user (e.g. demo1@gmail.com) is logged into the app,
 * sensor telemetry and new device prompts automatically bind to that user.
 */
export const getEffectiveIngestUserId = async (): Promise<number | null> => {
  try {
    const activeSession = await prisma.session.findFirst({
      where: {
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastSeenAt: "desc" },
    });
    if (activeSession) {
      return activeSession.userId;
    }
  } catch {}

  if (ingestUserId !== null) return ingestUserId;
  return resolveIngestUser();
};

// Documentation only: Parses a raw number-ish value, returning undefined for
// anything that isn't a finite number (protects the DB from NaN/strings).
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

// Documentation only: Handles every incoming MQTT message. Exported separately
// from initMqtt so unit tests can drive it with fake topics/payloads without a
// real broker. Never throws — a malformed payload or DB hiccup must not crash
// the server, so failures are logged and swallowed.
export const handleMessage = async (
  incomingTopic: string,
  payload: Buffer,
  meta?: { retained?: boolean }
): Promise<void> => {
  try {
    if (incomingTopic === topic("status")) {
      state.deviceOnline = payload.toString() === "online";
      return;
    }

    if (incomingTopic === topic("relay/state")) {
      const receivedAt = Date.now();
      const parsed = JSON.parse(payload.toString()) as {
        on?: unknown;
        reason?: unknown;
        highOn?: unknown;
        lowOn?: unknown;
        staggering?: unknown;
        staggerSeconds?: unknown;
        lowOverpowerLatched?: unknown;
        highOverpowerLatched?: unknown;
        cmdId?: unknown;
        rxMs?: unknown;
        appliedMs?: unknown;
      };
      if (typeof parsed.on !== "boolean") return;
      const cmdId =
        typeof parsed.cmdId === "string" && parsed.cmdId.trim().length > 0
          ? parsed.cmdId.trim()
          : undefined;
      const rxMs = asFiniteNumber(parsed.rxMs);
      const appliedMs = asFiniteNumber(parsed.appliedMs);
      const prevRelay = state.relay;
      state.relay = {
        on: parsed.on,
        reason: typeof parsed.reason === "string" ? parsed.reason : "unknown",
        highOn: typeof parsed.highOn === "boolean" ? parsed.highOn : parsed.on,
        lowOn: typeof parsed.lowOn === "boolean" ? parsed.lowOn : parsed.on,
        staggering: typeof parsed.staggering === "boolean" ? parsed.staggering : false,
        staggerSeconds: typeof parsed.staggerSeconds === "number" ? parsed.staggerSeconds : 3,
        lowOverpowerLatched:
          typeof parsed.lowOverpowerLatched === "boolean"
            ? parsed.lowOverpowerLatched
            : undefined,
        highOverpowerLatched:
          typeof parsed.highOverpowerLatched === "boolean"
            ? parsed.highOverpowerLatched
            : undefined,
        cmdId,
        rxMs,
        appliedMs,
        updatedAt: new Date(receivedAt).toISOString(),
      };

      if (!meta?.retained && cmdId) {
        relayTimingTracker.recordConfirmation({
          cmdId,
          receivedAt,
          rxMs,
          appliedMs,
        });
      }

      const isNewLowOverpowerTrip =
        state.relay.reason === "low_overpower" &&
        state.relay.lowOn === false &&
        !(prevRelay?.reason === "low_overpower" && prevRelay?.lowOn === false);

      if (isNewLowOverpowerTrip) {
        void notifyLowOverpower(
          state.safety?.thresholdWatts ?? 3000,
          state.lastTelemetry?.lowWatts
        );
      }
      return;
    }

    if (incomingTopic === topic("safety/state")) {
      const parsed = JSON.parse(payload.toString()) as {
        enabled?: unknown;
        thresholdWatts?: unknown;
      };
      if (typeof parsed.enabled === "boolean") {
        state.safety = {
          enabled: parsed.enabled,
          thresholdWatts: typeof parsed.thresholdWatts === "number" ? parsed.thresholdWatts : 3000,
        };
      }
      return;
    }

    if (incomingTopic === topic("countdown/state")) {
      const parsed = JSON.parse(payload.toString()) as {
        enabled?: unknown;
        seconds?: unknown;
      };
      if (typeof parsed.enabled === "boolean") {
        state.countdown = {
          enabled: parsed.enabled,
          seconds: typeof parsed.seconds === "number" ? parsed.seconds : 1800,
        };
      }
      return;
    }

    if (incomingTopic === topic("telemetry")) {

      const parsed = JSON.parse(payload.toString()) as Record<string, unknown>;

      const watts = asFiniteNumber(parsed.watts);
      const kwh = asFiniteNumber(parsed.kwh);
      if (watts === undefined || kwh === undefined) return;

      const telemetry: TelemetryPayload = {
        watts,
        kwh,
        totalKwh: asFiniteNumber(parsed.totalKwh),
        voltage: asFiniteNumber(parsed.voltage),
        current: asFiniteNumber(parsed.current),
        frequency: asFiniteNumber(parsed.frequency),
        powerFactor: asFiniteNumber(parsed.powerFactor),
        lowWatts: asFiniteNumber(parsed.lowWatts),
        lowCurrent: asFiniteNumber(parsed.lowCurrent),
        lowVoltage: asFiniteNumber(parsed.lowVoltage),
        lowTotalKwh: asFiniteNumber(parsed.lowTotalKwh),
        lowPowerFactor: asFiniteNumber(parsed.lowPowerFactor),
        lowValid: typeof parsed.lowValid === "boolean" ? parsed.lowValid : undefined,
        highWatts: asFiniteNumber(parsed.highWatts),
        highCurrent: asFiniteNumber(parsed.highCurrent),
        highVoltage: asFiniteNumber(parsed.highVoltage),
        highTotalKwh: asFiniteNumber(parsed.highTotalKwh),
        highPowerFactor: asFiniteNumber(parsed.highPowerFactor),
        highValid: typeof parsed.highValid === "boolean" ? parsed.highValid : undefined,
      };

      const now = new Date();
      state.lastTelemetry = telemetry;
      state.lastTelemetryAt = now.toISOString();
      // Telemetry arriving is the strongest liveness signal (a retained
      // "online" status can outlive a crashed device until its LWT fires).
      state.deviceOnline = true;

      // New-load detection runs on every message — before the ingest throttle,
      // which would otherwise starve the detector of samples.
      if (process.env.LOAD_DETECT_ENABLED !== "false") {
        const detection = getLoadDetector().sample(watts, now.getTime());
        if (detection) {
          // Fire-and-forget: a failed alert/publish must not break ingestion.
          void notifyNewLoad(detection.deltaWatts);
        }
      }

      if (activeCollection) {
        activeCollection.sampleCount++;
      }

      // Run ML model classification & appliance identification
      let predictedDeviceId: number | null = null;
      const currentUserId = await getEffectiveIngestUserId();

      try {
        const prediction = await classifyTelemetry(telemetry, deviceUid());
        if (prediction) {
          state.lastMlPrediction = prediction;
          state.lastApplianceDetected = prediction.dominant_appliance;

          if (currentUserId !== null) {
            const isFreshActiveSession = lastActiveAppliance === null && watts >= 5.0;

            const matchResult = await matchOrTagDevice(
              currentUserId,
              prediction,
              watts,
              isFreshActiveSession
            );
            if (matchResult) {
              predictedDeviceId = matchResult.deviceId;
              const activeKey = matchResult.isUnregistered
                ? `unregistered:${matchResult.dominantAppliance}`
                : `device:${matchResult.deviceId}`;
              const isNewActive = watts >= 5.0 && activeKey !== lastActiveAppliance;

              if (isNewActive) {
                lastActiveAppliance = activeKey;

                if (matchResult.isUnregistered) {
                  publishEvent({
                    type: "new_load",
                    dominantAppliance: matchResult.dominantAppliance,
                    deviceName: matchResult.deviceName,
                    deltaWatts: watts,
                    interpretation: prediction.interpretation,
                    isRegistered: false,
                    isUnregistered: true,
                    isAnomaly: matchResult.isAnomaly,
                    at: now.toISOString(),
                  });
                } else {
                  publishEvent({
                    type: "appliance_detected",
                    deviceId: matchResult.deviceId,
                    dominantAppliance: matchResult.dominantAppliance,
                    deviceName: matchResult.deviceName,
                    deltaWatts: watts,
                    interpretation: prediction.interpretation,
                    isRegistered: true,
                    isUnregistered: false,
                    isAnomaly: matchResult.isAnomaly,
                    at: now.toISOString(),
                  });
                }
              }
            }
          }

          // Always emit live ML telemetry snapshot over MQTT
          publishEvent({
            type: "ml_inference",
            cluster: prediction.cluster,
            interpretation: prediction.interpretation,
            dominantAppliance: prediction.dominant_appliance,
            isAnomaly: prediction.rf_anomaly?.is_anomaly ?? prediction.is_anomaly,
            rfAnomaly: prediction.rf_anomaly ?? null,
            at: now.toISOString(),
          });

          // Tier 2 Random Forest anomaly alerting + 4-6 s persistence auto-trip
          if (prediction.rf_anomaly) {
            state.lastRfAnomaly = prediction.rf_anomaly;
            const guardDecision = rfAnomalyGuard.sample(
              prediction.rf_anomaly,
              now.getTime()
            );

            const canAutoTrip =
              guardDecision.shouldTrip &&
              guardDecision.tripLine !== null &&
              isRfAutoTripEnabled() &&
              state.safety?.enabled !== false &&
              state.relay?.on !== false;

            if (canAutoTrip && guardDecision.tripLine) {
              try {
                publishRelayCommand(false, guardDecision.tripLine);
                publishEvent({
                  type: "rf_anomaly_trip",
                  subtype: guardDecision.subtype,
                  probability: guardDecision.probability,
                  tripLine: guardDecision.tripLine,
                  streak: guardDecision.streak,
                  at: now.toISOString(),
                });
              } catch (tripErr) {
                console.error("MQTT: Tier 2 RF auto-trip publish failed:", tripErr);
              }
              void notifyRfAnomaly(
                "critical",
                guardDecision.subtype,
                guardDecision.probability,
                telemetry,
                guardDecision.tripLine
              );
            } else if (guardDecision.shouldAlert && guardDecision.alertSeverity) {
              void notifyRfAnomaly(
                guardDecision.alertSeverity,
                guardDecision.subtype,
                guardDecision.probability,
                telemetry,
                null
              );
            }
          }

          // Emit live NILM Power-Plane (delta P vs delta Q) event when step is detected
          if (prediction.nilm_event && prediction.nilm_event.is_event) {
            publishEvent({
              type: "power_plane_event",
              event: {
                delta_p: prediction.nilm_event.delta_p,
                delta_q: prediction.nilm_event.delta_q,
              },
              dominantAppliance: prediction.nilm_event.dominant_appliance,
              transition: prediction.nilm_event.transition,
              candidates: prediction.nilm_event.candidates,
              activeAppliances: prediction.nilm_event.active_appliances,
              isMatch: prediction.nilm_event.is_match,
              at: now.toISOString(),
            });
          }
        }
      } catch (err) {
        // Fail-safe: sensor data flow must never be blocked by ML hiccups
      }

      // Whenever total measured power is < 5 W (or no AC is connected), clear any stale ACTIVE devices.
      if (currentUserId !== null && watts < 5.0) {
        await syncIdleDevicesOnZeroLoad(currentUserId, telemetry, now.getTime());
      }

      if (currentUserId === null) return;

      // Optional throttle: skip the insert when the previous one is too
      // recent. Default 0 = store every message (~2 s cadence).
      const minIntervalMs = Number(process.env.MQTT_INGEST_MIN_INTERVAL_MS ?? 0);
      if (minIntervalMs > 0 && now.getTime() - lastInsertAtMs < minIntervalMs) {
        return;
      }
      // Calculate interval in seconds since last insert.
      // Use real elapsed seconds when between 1s and 60s; default to nominal 2s
      // on first sample, short burst/test (< 1s), or long disconnection (> 60s).
      const nowMs = now.getTime();
      const elapsedMs = lastInsertAtMs > 0 ? nowMs - lastInsertAtMs : 0;
      const elapsedSeconds =
        elapsedMs >= 1000 && elapsedMs <= 60_000 ? elapsedMs / 1000 : 2;
      lastInsertAtMs = nowMs;

      // Physical energy consumed during this interval (delta kWh):
      // EnergyReading rows represent incremental consumption over time, which
      // is summed by dashboard history, totalTodayKwh, and analytics billing predictions.
      // PZEM-004T's hardware energy register (telemetry.kwh) reports cumulative lifetime energy
      // (like an odometer). Storing raw cumulative values causes SUM(kwh) across thousands
      // of 2-second pings to multiply absurdly (e.g. 1800 * 0.93 = 1675 kWh for a 7W load).
      // Delta kWh = (watts * elapsedSeconds) / 3,600,000
      const activeDeltaKwh = (telemetry.watts * elapsedSeconds) / 3_600_000;

      // If incoming kwh is already an interval delta (e.g. from updated firmware),
      // use it. If it exceeds what active power could physically consume over this interval
      // (e.g. raw cumulative lifetime odometer from PZEM hardware register), use activeDeltaKwh.
      const maxPlausibleDelta = Math.max(
        0.01,
        (telemetry.watts * Math.max(elapsedSeconds, 2) * 2) / 3_600_000
      );
      const kwhToStore =
        telemetry.kwh <= maxPlausibleDelta ? telemetry.kwh : activeDeltaKwh;

      const deviceIdToAssign = activeCollection ? activeCollection.deviceId : predictedDeviceId;

      // deviceId null = whole-home aggregate reading; non-null = tagged to appliance.
      await prisma.energyReading.create({
        data: {
          userId: currentUserId,
          deviceId: deviceIdToAssign,
          timestamp: now,
          watts: telemetry.watts,
          kwh: kwhToStore,
          voltage: telemetry.voltage ?? null,
          current: telemetry.current ?? null,
          frequency: telemetry.frequency ?? null,
          powerFactor: telemetry.powerFactor ?? null,
        },
      });

    }
  } catch (error) {
    console.error(`MQTT: failed to handle message on ${incomingTopic}:`, error);
  }
};

// Documentation only: Records a WARNING or CRITICAL alert when the Tier 2
// Random Forest classifier detects an electrical anomaly (and notes automated
// line isolation when the 4-6 s persistence filter triggers a relay trip).
const notifyRfAnomaly = async (
  severity: "warning" | "critical",
  subtype: string,
  probability: number,
  telemetry: TelemetryPayload,
  trippedLine: TripTargetLine | null
): Promise<void> => {
  try {
    const currentUserId = await getEffectiveIngestUserId();
    if (currentUserId === null) return;
    const label = formatSubtypeLabel(subtype);
    const pct = Math.round(probability * 100);
    const vText =
      telemetry.voltage !== undefined ? `${telemetry.voltage.toFixed(1)} V` : "N/A";
    const iText =
      telemetry.current !== undefined ? `${telemetry.current.toFixed(2)} A` : "N/A";
    const wText = `${Math.round(telemetry.watts)} W`;

    const title = trippedLine
      ? `Tier 2 Auto-Cutoff: ${label}`
      : `${severity === "critical" ? "Critical" : "Warning"}: ${label}`;

    const lineLabel =
      trippedLine === "all"
        ? "all relay lines"
        : trippedLine === "high"
          ? "the High-Load Line (30A)"
          : "";

    const description = trippedLine
      ? `Random Forest detected a sustained ${label.toLowerCase()} (${pct}% confidence; ${vText}, ${iText}, ${wText}) across the confirmation window and automatically disconnected ${lineLabel}.`
      : `Random Forest detected a ${label.toLowerCase()} (${pct}% confidence; ${vText}, ${iText}, ${wText}).`;

    const recommendation = trippedLine
      ? "Inspect connected loads and grid voltage, resolve the fault, then restore power safely from Power Control (3–5 s staggered reconnection)."
      : "Monitor connected appliances and voltage stability. Use Power Control Emergency Cutoff if the fault escalates.";

    await createAlert(currentUserId, {
      type: severity,
      title,
      description,
      recommendation,
      value: telemetry.watts,
    });
  } catch (error) {
    console.error("MQTT: failed to create RF anomaly alert:", error);
  }
};

// Documentation only: Records a critical alert when the Low Load line (Pin 25)
// selectively trips off due to exceeding the safety cutoff threshold. Best-effort.
const notifyLowOverpower = async (
  thresholdWatts: number,
  lowWatts?: number
): Promise<void> => {
  try {
    const currentUserId = await getEffectiveIngestUserId();
    if (currentUserId === null) return;
    await createAlert(currentUserId, {
      type: "critical",
      title: "Low Load Line Overload Cutoff",
      description: `Low Load line (Pin 25) tripped off after reaching the ${thresholdWatts} W limit${
        lowWatts !== undefined ? ` (${Math.round(lowWatts)} W measured)` : ""
      } while High Load line remained active.`,
      recommendation:
        "Unplug heavy appliances from the Low Load outlets, then turn the Low Load line back on from Power Control.",
      value: lowWatts ?? thresholdWatts,
    });
  } catch (error) {
    console.error("MQTT: failed to create low-overpower alert:", error);
  }
};

// Documentation only: Reacts to a detected new load: records an INFO alert for
// the ingest account (visible in the app's Alerts tab) and pushes a live
// "new_load" event over MQTT so the app can prompt "add this as a device?"
// immediately. Both halves are best-effort — errors are logged, never thrown.
const notifyNewLoad = async (deltaWatts: number): Promise<void> => {
  const currentUserId = await getEffectiveIngestUserId();
  if (currentUserId !== null) {
    try {
      await createAlert(currentUserId, {
        type: "info",
        title: "New load detected",
        description: `Whole-home power jumped by ~${deltaWatts} W — did you plug in a new appliance?`,
        recommendation:
          "If this is a new device, add it in the Devices tab to track its usage.",
        value: deltaWatts,
      });
    } catch (error) {
      console.error("MQTT: failed to create new-load alert:", error);
    }
  }

  // Only emit simple fallback event if ML inference is not active
  if (!isMlEnabled()) {
    publishEvent({ type: "new_load", deltaWatts, at: new Date().toISOString() });
  }
};

// Documentation only: Publishes a backend-originated event (e.g. new_load) to
// the device's events topic for live in-app prompts. Non-retained; silently
// no-ops when the broker is unavailable — events are ephemeral by design.
export const publishEvent = (payload: Record<string, unknown>): void => {
  if (!client || !client.connected) return;
  client.publish(topic("events"), JSON.stringify(payload), { qos: 1, retain: true });
};

// Documentation only: Connects the singleton client to HiveMQ Cloud and wires
// up subscriptions + the message handler. Called once from index.ts after the
// HTTP server starts. Missing configuration disables the IoT layer with a
// warning instead of crashing (the REST API still works without it).
export const initMqtt = async (): Promise<void> => {
  const host = process.env.MQTT_HOST;
  const username = process.env.MQTT_USERNAME;
  const password = process.env.MQTT_PASSWORD;

  if (!host || !username || !password) {
    console.warn(
      "MQTT: MQTT_HOST / MQTT_USERNAME / MQTT_PASSWORD not set — IoT layer disabled."
    );
    return;
  }

  try {
    await resolveIngestUser();
  } catch (error) {
    // A DB hiccup at boot must not take the whole server down — telemetry
    // still flows to the app; only persistence is disabled.
    console.warn("MQTT ingest: could not resolve ingest user:", error);
  }

  const port = process.env.MQTT_PORT ?? "8883";
  const url = `mqtts://${host}:${port}`;

  client = mqtt.connect(url, {
    username,
    password,
    clientId: `voltwise-backend-${Math.random().toString(16).slice(2, 8)}`,
    reconnectPeriod: 5000,
    connectTimeout: 10000,
  });

  client.on("connect", () => {
    state.brokerConnected = true;
    console.log(`MQTT: connected to ${url}`);
    client!.subscribe(
      [
        topic("telemetry"),
        topic("relay/state"),
        topic("status"),
        topic("safety/state"),
        topic("countdown/state"),
      ],
      { qos: 1 },
      (error) => {
        if (error) console.error("MQTT: subscribe failed:", error);
      }
    );
  });

  client.on("message", (incomingTopic, payload, packet) => {
    void handleMessage(incomingTopic, payload, {
      retained: Boolean(packet?.retain),
    });
  });

  client.on("close", () => {
    state.brokerConnected = false;
  });

  client.on("error", (error) => {
    console.error("MQTT: connection error:", error.message);
  });
};

export type PowerLine = "high" | "low" | "all";

// Documentation only: Publishes a relay command ({ on: true|false, line?: "high"|"low"|"all", id?: string }) to the
// device's relay/set topic at QoS 1. Throws AppError 503 when the broker
// connection is down so the controller can report a meaningful failure.
export const publishRelayCommand = (
  on: boolean,
  line?: PowerLine,
  id?: string
): { sentAt: number } => {
  if (!client || !client.connected) {
    throw new AppError(503, "IoT broker connection is not available.");
  }

  const payload: { on: boolean; line?: PowerLine; id?: string } = { on };
  if (line) {
    payload.line = line;
  }
  if (id) {
    payload.id = id;
  }

  const sentAt = Date.now();
  if (id) {
    relayTimingTracker.recordSent({
      id,
      line: line ?? "all",
      on,
      sentAt,
    });
  }

  client.publish(topic("relay/set"), JSON.stringify(payload), { qos: 1 });
  return { sentAt };
};

export const getRelayTimingRecord = (id: string): RelayTimingRecord | null =>
  relayTimingTracker.get(id);

export const clearRelayTimingRecords = (): void => {
  relayTimingTracker.clear();
};

// Documentation only: Publishes a safety cutoff configuration command ({ enabled: boolean, thresholdWatts?: number })
// to the device's safety/set topic at QoS 1.
export const publishSafetyCommand = (enabled: boolean, thresholdWatts?: number): void => {
  if (!client || !client.connected) {
    throw new AppError(503, "IoT broker connection is not available.");
  }

  const payload: { enabled: boolean; thresholdWatts?: number } = { enabled };
  if (thresholdWatts !== undefined) {
    payload.thresholdWatts = thresholdWatts;
  }
  client.publish(topic("safety/set"), JSON.stringify(payload), { qos: 1 });

  state.safety = {
    enabled,
    thresholdWatts: thresholdWatts ?? state.safety?.thresholdWatts ?? 3000,
  };
};

// Documentation only: Publishes an auto-shutdown countdown configuration command ({ enabled: boolean, seconds?: number })
// to the device's countdown/set topic at QoS 1.
export const publishCountdownCommand = (enabled: boolean, seconds?: number): void => {
  if (!client || !client.connected) {
    throw new AppError(503, "IoT broker connection is not available.");
  }

  const payload: { enabled: boolean; seconds?: number } = { enabled };
  if (seconds !== undefined) {
    payload.seconds = seconds;
  }
  client.publish(topic("countdown/set"), JSON.stringify(payload), { qos: 1 });

  state.countdown = {
    enabled,
    seconds: seconds ?? state.countdown?.seconds ?? 1800,
  };
};


// Documentation only: Returns a snapshot of the last-known IoT state for the
// status endpoint. Copied so callers can't mutate module state.
export const getIotState = (): IotState => ({
  deviceUid: deviceUid(),
  ...state,
  activeCollection,
});


// Documentation only: Cleanly disconnects the MQTT client on shutdown.
export const closeMqtt = (): void => {
  if (client) {
    client.end(true);
    client = null;
    state.brokerConnected = false;
  }
};
