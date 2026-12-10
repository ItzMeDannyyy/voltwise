// Documentation only: Pure, I/O-free Tier 2 Random Forest persistence filter.
// Evaluates consecutive RF anomaly predictions (arriving ~2 s apart) and decides:
//   1. When to emit a WARNING or CRITICAL dashboard alert (rate-limited by cooldown)
//   2. When a critical anomaly (>= tripConfidence, default 0.85) has persisted for
//      sustainSamples consecutive readings (default 3 samples = 6 s; 2-3 cycles = 4-6 s)
//      to authorize an automated relay trip — while masking transient 1-2 s inrush spikes.
//
// Tiered Load Shedding policy:
//   - overcurrent_overload / rogue_load -> shed "high" (High-Load Line first)
//   - voltage_sag / voltage_swell       -> cut "all" (mains supply fault affects both lines)

export type AnomalySubtype =
  | "normal"
  | "overcurrent_overload"
  | "voltage_sag"
  | "voltage_swell"
  | "rogue_load"
  | string;

export interface RFAnomalyInput {
  anomaly_probability: number;
  is_anomaly: boolean;
  meets_trip_threshold?: boolean;
  suspected_subtype: AnomalySubtype;
  alert_level?: "normal" | "warning" | "critical" | string;
}

export interface AnomalyGuardOptions {
  /** Minimum RF probability to count toward a Tier 2 automated relay trip. */
  tripConfidenceThreshold?: number;
  /** Consecutive critical readings (~2 s apart) required before tripping (2-3 = 4-6 s). */
  sustainSamples?: number;
  /** Minimum interval between repeated alerts of the same severity. */
  alertCooldownMs?: number;
  /** Minimum interval between automated Tier 2 relay trips. */
  tripCooldownMs?: number;
}

export type TripTargetLine = "high" | "all";

export interface AnomalyGuardDecision {
  /** Whether to create a dashboard alert now. */
  shouldAlert: boolean;
  /** Alert severity if shouldAlert is true. */
  alertSeverity: "warning" | "critical" | null;
  /** Whether Tier 2 persistence confirmation completed and should trip the relay now. */
  shouldTrip: boolean;
  /** Which clustered line to disconnect if shouldTrip is true. */
  tripLine: TripTargetLine | null;
  /** Current consecutive critical-fault streak (0..sustainSamples). */
  streak: number;
  /** True when a prior critical streak cleared before reaching sustainSamples (masked inrush spike). */
  maskedSpike: boolean;
  /** Fault subtype reported by the Random Forest classifier. */
  subtype: AnomalySubtype;
  /** Anomaly probability from the Random Forest classifier (0..1). */
  probability: number;
}

export interface AnomalyGuard {
  /** Feed one RF anomaly prediction; returns the alert/trip decision. */
  sample: (rf: RFAnomalyInput, nowMs: number) => AnomalyGuardDecision;
  /** Reset streak state (e.g., after a manual/hardware trip or line restore). */
  reset: () => void;
}

const MAINS_VOLTAGE_FAULTS = new Set<string>(["voltage_sag", "voltage_swell"]);

export const chooseTripLine = (subtype: AnomalySubtype): TripTargetLine =>
  MAINS_VOLTAGE_FAULTS.has(subtype) ? "all" : "high";

export const formatSubtypeLabel = (subtype: AnomalySubtype): string => {
  switch (subtype) {
    case "overcurrent_overload":
      return "Overcurrent / Overload";
    case "voltage_sag":
      return "Voltage Sag (Undervoltage)";
    case "voltage_swell":
      return "Voltage Swell (Overvoltage)";
    case "rogue_load":
      return "Rogue / Malfunctioning Load";
    default:
      return "Electrical Anomaly";
  }
};

export const createAnomalyGuard = (
  options: AnomalyGuardOptions = {}
): AnomalyGuard => {
  const tripConfidenceThreshold = options.tripConfidenceThreshold ?? 0.85;
  const sustainSamples = Math.max(1, Math.floor(options.sustainSamples ?? 3));
  const alertCooldownMs = options.alertCooldownMs ?? 60_000;
  const tripCooldownMs = options.tripCooldownMs ?? 30_000;

  let criticalStreak = 0;
  let lastWarningAlertAtMs = Number.NEGATIVE_INFINITY;
  let lastCriticalAlertAtMs = Number.NEGATIVE_INFINITY;
  let lastTripAtMs = Number.NEGATIVE_INFINITY;

  const reset = (): void => {
    criticalStreak = 0;
  };

  const sample = (rf: RFAnomalyInput, nowMs: number): AnomalyGuardDecision => {
    const prob = Number.isFinite(rf.anomaly_probability)
      ? Math.max(0, Math.min(1, rf.anomaly_probability))
      : 0;
    const subtype: AnomalySubtype = rf.suspected_subtype || "normal";

    const isCritical =
      rf.is_anomaly &&
      (rf.meets_trip_threshold === true || prob >= tripConfidenceThreshold);

    // Normal reading: reset persistence streak and note if a transient spike just cleared
    if (!rf.is_anomaly) {
      const maskedSpike = criticalStreak > 0;
      criticalStreak = 0;
      return {
        shouldAlert: false,
        alertSeverity: null,
        shouldTrip: false,
        tripLine: null,
        streak: 0,
        maskedSpike,
        subtype: "normal",
        probability: prob,
      };
    }

    // Non-critical anomaly (0.50 <= prob < 0.85): alert only, reset critical trip streak
    if (!isCritical) {
      const maskedSpike = criticalStreak > 0;
      criticalStreak = 0;
      const canAlert = nowMs - lastWarningAlertAtMs >= alertCooldownMs;
      if (canAlert) {
        lastWarningAlertAtMs = nowMs;
      }
      return {
        shouldAlert: canAlert,
        alertSeverity: canAlert ? "warning" : null,
        shouldTrip: false,
        tripLine: null,
        streak: 0,
        maskedSpike,
        subtype,
        probability: prob,
      };
    }

    // Critical anomaly (prob >= 0.85): increment persistence window
    criticalStreak += 1;

    const canAlertCritical = nowMs - lastCriticalAlertAtMs >= alertCooldownMs;
    if (canAlertCritical) {
      lastCriticalAlertAtMs = nowMs;
    }

    if (criticalStreak < sustainSamples) {
      return {
        shouldAlert: canAlertCritical,
        alertSeverity: canAlertCritical ? "critical" : null,
        shouldTrip: false,
        tripLine: null,
        streak: criticalStreak,
        maskedSpike: false,
        subtype,
        probability: prob,
      };
    }

    // Persistence window satisfied (e.g., 3 consecutive 2 s readings = 6 s)
    const tripLine = chooseTripLine(subtype);
    const canTrip = nowMs - lastTripAtMs >= tripCooldownMs;
    criticalStreak = 0; // Reset streak once window completes to avoid firing on every subsequent tick

    if (canTrip) {
      lastTripAtMs = nowMs;
      // Always ensure a critical alert accompanies an actual automated trip
      lastCriticalAlertAtMs = nowMs;
      return {
        shouldAlert: true,
        alertSeverity: "critical",
        shouldTrip: true,
        tripLine,
        streak: sustainSamples,
        maskedSpike: false,
        subtype,
        probability: prob,
      };
    }

    return {
      shouldAlert: canAlertCritical,
      alertSeverity: canAlertCritical ? "critical" : null,
      shouldTrip: false,
      tripLine: null,
      streak: sustainSamples,
      maskedSpike: false,
      subtype,
      probability: prob,
    };
  };

  return { sample, reset };
};
