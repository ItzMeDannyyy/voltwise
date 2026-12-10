// Unit tests for the pure Tier 2 Random Forest persistence filter (src/lib/anomalyGuard.ts).
// Verifies warning vs. critical alerting, transient motor inrush spike masking,
// 4-6 s (2-3 cycle) sustained fault tripping, tiered line selection, and cooldowns.

import { describe, it, expect } from "@jest/globals";
import {
  createAnomalyGuard,
  chooseTripLine,
  formatSubtypeLabel,
  type RFAnomalyInput,
} from "../src/lib/anomalyGuard.ts";

const at = (cycle: number) => cycle * 2_000;

const normalSample = (): RFAnomalyInput => ({
  anomaly_probability: 0.01,
  is_anomaly: false,
  meets_trip_threshold: false,
  suspected_subtype: "normal",
  alert_level: "normal",
});

const warningSag = (): RFAnomalyInput => ({
  anomaly_probability: 0.72,
  is_anomaly: true,
  meets_trip_threshold: false,
  suspected_subtype: "voltage_sag",
  alert_level: "warning",
});

const criticalOverload = (prob = 0.98): RFAnomalyInput => ({
  anomaly_probability: prob,
  is_anomaly: true,
  meets_trip_threshold: prob >= 0.85,
  suspected_subtype: "overcurrent_overload",
  alert_level: "critical",
});

const criticalSag = (prob = 0.96): RFAnomalyInput => ({
  anomaly_probability: prob,
  is_anomaly: true,
  meets_trip_threshold: prob >= 0.85,
  suspected_subtype: "voltage_sag",
  alert_level: "critical",
});

describe("createAnomalyGuard (Tier 2 RF Persistence Filter)", () => {
  it("stays silent on normal readings", () => {
    const guard = createAnomalyGuard();
    const res = guard.sample(normalSample(), at(0));
    expect(res.shouldAlert).toBe(false);
    expect(res.shouldTrip).toBe(false);
    expect(res.streak).toBe(0);
    expect(res.maskedSpike).toBe(false);
  });

  it("alerts with warning severity on non-critical anomalies (0.50 <= p < 0.85) without ever tripping", () => {
    const guard = createAnomalyGuard({
      sustainSamples: 3,
      alertCooldownMs: 60_000,
    });

    const first = guard.sample(warningSag(), at(0));
    expect(first.shouldAlert).toBe(true);
    expect(first.alertSeverity).toBe("warning");
    expect(first.shouldTrip).toBe(false);
    expect(first.streak).toBe(0);

    // Subsequent warning samples inside cooldown: suppressed alert, still zero trip
    for (let i = 1; i <= 5; i++) {
      const next = guard.sample(warningSag(), at(i));
      expect(next.shouldAlert).toBe(false);
      expect(next.shouldTrip).toBe(false);
      expect(next.streak).toBe(0);
    }
  });

  it("masks transient 1-2 cycle motor inrush spikes and resets streak without tripping", () => {
    const guard = createAnomalyGuard({
      tripConfidenceThreshold: 0.85,
      sustainSamples: 3,
      alertCooldownMs: 60_000,
      tripCooldownMs: 30_000,
    });

    const c1 = guard.sample(criticalOverload(0.95), at(0));
    expect(c1.shouldAlert).toBe(true);
    expect(c1.alertSeverity).toBe("critical");
    expect(c1.shouldTrip).toBe(false);
    expect(c1.streak).toBe(1);

    const c2 = guard.sample(criticalOverload(0.93), at(1));
    expect(c2.shouldTrip).toBe(false);
    expect(c2.streak).toBe(2);

    // Motor finishes starting -> normal reading clears the streak
    const cleared = guard.sample(normalSample(), at(2));
    expect(cleared.shouldTrip).toBe(false);
    expect(cleared.streak).toBe(0);
    expect(cleared.maskedSpike).toBe(true);
  });

  it("trips High-Load Line (tiered load shedding) after 3 consecutive critical overload samples (6 s)", () => {
    const guard = createAnomalyGuard({
      tripConfidenceThreshold: 0.85,
      sustainSamples: 3,
      alertCooldownMs: 60_000,
      tripCooldownMs: 30_000,
    });

    expect(guard.sample(criticalOverload(), at(0)).shouldTrip).toBe(false);
    expect(guard.sample(criticalOverload(), at(1)).shouldTrip).toBe(false);

    const trip = guard.sample(criticalOverload(), at(2));
    expect(trip.shouldTrip).toBe(true);
    expect(trip.tripLine).toBe("high");
    expect(trip.shouldAlert).toBe(true);
    expect(trip.alertSeverity).toBe("critical");
    expect(trip.streak).toBe(3);
  });

  it("trips all lines on sustained critical mains voltage sag/swell", () => {
    const guard = createAnomalyGuard({
      tripConfidenceThreshold: 0.85,
      sustainSamples: 2,
      tripCooldownMs: 30_000,
    });

    expect(guard.sample(criticalSag(), at(0)).shouldTrip).toBe(false);
    const trip = guard.sample(criticalSag(), at(1));
    expect(trip.shouldTrip).toBe(true);
    expect(trip.tripLine).toBe("all");
  });

  it("respects trip cooldown before allowing another automated relay trip", () => {
    const guard = createAnomalyGuard({
      sustainSamples: 2,
      alertCooldownMs: 60_000,
      tripCooldownMs: 30_000,
    });

    guard.sample(criticalOverload(), 0);
    expect(guard.sample(criticalOverload(), 2_000).shouldTrip).toBe(true);

    // Another sustained fault 10 s later (inside 30 s cooldown): suppressed
    guard.sample(criticalOverload(), 10_000);
    expect(guard.sample(criticalOverload(), 12_000).shouldTrip).toBe(false);

    // After cooldown expires (t = 36 s): re-armed and trips again
    guard.sample(criticalOverload(), 34_000);
    expect(guard.sample(criticalOverload(), 36_000).shouldTrip).toBe(true);
  });

  it("resets an in-progress streak when reset() is called", () => {
    const guard = createAnomalyGuard({ sustainSamples: 3 });
    guard.sample(criticalOverload(), at(0));
    guard.sample(criticalOverload(), at(1));
    guard.reset();

    const next = guard.sample(criticalOverload(), at(2));
    expect(next.streak).toBe(1);
    expect(next.shouldTrip).toBe(false);
  });

  it("maps fault subtypes to correct tiered lines and human-readable labels", () => {
    expect(chooseTripLine("overcurrent_overload")).toBe("high");
    expect(chooseTripLine("rogue_load")).toBe("high");
    expect(chooseTripLine("voltage_sag")).toBe("all");
    expect(chooseTripLine("voltage_swell")).toBe("all");
    expect(formatSubtypeLabel("voltage_sag")).toBe("Voltage Sag (Undervoltage)");
    expect(formatSubtypeLabel("overcurrent_overload")).toBe("Overcurrent / Overload");
  });
});
