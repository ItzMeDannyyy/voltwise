// Documentation only: Machine Learning client service for VoltWise.
// Connects the Node.js backend with the Python FastAPI ml-voltwise service.
// Ingests live telemetry readings, extracts windowed features via the Python service,
// runs KMeans cluster prediction and anomaly detection, and determines if a load
// is a recognized user device or an "Unregistered Load".

import { prisma } from "./prisma.ts";
import { createAlert } from "../modules/alerts/alerts.service.ts";

export const DeviceStatus = {
  ACTIVE: "ACTIVE",
  IDLE: "IDLE",
  OFF: "OFF",
  UNPOWERED: "UNPOWERED",
} as const;
export type DeviceStatus = (typeof DeviceStatus)[keyof typeof DeviceStatus];

export interface NILMCandidate {
  id: string;
  appliance: string;
  category: string;
  centroid_p: number;
  centroid_q: number;
  distance: number;
  tolerance_radius: number;
  status: "Match" | "Outside r";
  is_match: boolean;
  formula: string;
}

export interface NILMEvent {
  is_event: boolean;
  transition: "ON" | "OFF" | "STEADY";
  delta_p: number;
  delta_q: number;
  abs_delta_p?: number;
  abs_delta_q?: number;
  dominant_appliance: string;
  is_match: boolean;
  candidates: NILMCandidate[];
  active_appliances: string[];
}

export interface RFAnomalyPrediction {
  model: string;
  anomaly_probability: number;
  is_anomaly: boolean;
  meets_trip_threshold: boolean;
  trip_threshold: number;
  suspected_subtype: string;
  alert_level: "normal" | "warning" | "critical" | string;
  latency_ms?: number;
}

export interface MLPrediction {
  cluster: number;
  interpretation: string;
  dominant_appliance: string;
  nearest_distance: number;
  distance_threshold: number;
  is_anomaly: boolean;
  alert_level: string;
  message: string;
  nilm_event?: NILMEvent;
  rf_anomaly?: RFAnomalyPrediction | null;
}

export interface MLTelemetryResponse {
  status: "warming_up" | "predicted";
  panel_id?: string;
  readings_in_window?: number;
  prediction?: MLPrediction;
  nilm_event?: NILMEvent;
  rf_anomaly?: RFAnomalyPrediction | null;
}

export interface TelemetryReadingInput {
  voltage?: number;
  current?: number;
  watts: number;
  kwh: number;
  frequency?: number;
  powerFactor?: number;
}

export interface ApplianceMatchResult {
  deviceId: number | null;
  deviceName: string;
  isUnregistered: boolean;
  isAnomaly: boolean;
  interpretation: string;
  dominantAppliance: string;
}

// In-memory cooldown tracking to avoid flooding the user with alerts
let lastUnregisteredAlertAt = 0;
const UNREGISTERED_ALERT_COOLDOWN_MS = 120_000; // 2 minutes

const getMlServiceUrl = (): string =>
  process.env.ML_SERVICE_URL ?? "http://localhost:8000";

export const isMlEnabled = (): boolean =>
  process.env.NODE_ENV !== "test" && process.env.ML_INFERENCE_ENABLED !== "false";

/**
 * Sends one telemetry reading to the ml-voltwise service for sliding window
 * feature engineering, KMeans clustering, and anomaly detection.
 */
export const classifyTelemetry = async (
  reading: TelemetryReadingInput,
  panelId: string = "main-panel"
): Promise<MLPrediction | null> => {
  if (!isMlEnabled()) return null;

  try {
    const res = await fetch(`${getMlServiceUrl()}/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        panel_id: panelId,
        voltage: reading.voltage ?? 230.0,
        current: reading.current ?? (reading.watts > 0 ? reading.watts / 230.0 : 0.0),
        power: reading.watts,
        energy_kwh: reading.kwh,
        frequency: reading.frequency ?? 60.0,
        power_factor: reading.powerFactor ?? 0.9,
      }),
      signal: AbortSignal.timeout(2000), // Non-blocking 2s timeout
    });

    if (!res.ok) return null;

    const body = (await res.json()) as MLTelemetryResponse;
    if (body.status === "predicted" && body.prediction) {
      if (body.nilm_event) {
        body.prediction.nilm_event = body.nilm_event;
      }
      if (body.rf_anomaly) {
        body.prediction.rf_anomaly = body.rf_anomaly;
      }
      return body.prediction;
    }

    // If warming up but a valid NILM step event occurred, return event prediction immediately
    if (body.nilm_event && body.nilm_event.is_event) {
      return {
        cluster: 0,
        interpretation: `${body.nilm_event.dominant_appliance} (NILM delta P vs delta Q Event)`,
        dominant_appliance: body.nilm_event.dominant_appliance,
        nearest_distance: 0.1,
        distance_threshold: 1.5,
        is_anomaly: body.rf_anomaly?.is_anomaly ?? !body.nilm_event.is_match,
        alert_level: body.rf_anomaly?.alert_level ?? (body.nilm_event.is_match ? "normal" : "warning"),
        message: `NILM ${body.nilm_event.transition} event detected for ${body.nilm_event.dominant_appliance}.`,
        nilm_event: body.nilm_event,
        rf_anomaly: body.rf_anomaly ?? null,
      };
    }

    // Even during 30s K-Means warmup, surface Random Forest anomaly results immediately
    if (body.rf_anomaly) {
      return {
        cluster: 0,
        interpretation: "Warming up (Random Forest active)",
        dominant_appliance: "Unknown",
        nearest_distance: 0,
        distance_threshold: 1.5,
        is_anomaly: body.rf_anomaly.is_anomaly,
        alert_level: body.rf_anomaly.alert_level,
        message: body.rf_anomaly.is_anomaly
          ? `Random Forest detected ${body.rf_anomaly.suspected_subtype} (${Math.round(body.rf_anomaly.anomaly_probability * 100)}%).`
          : "Normal electrical telemetry (Random Forest).",
        nilm_event: body.nilm_event,
        rf_anomaly: body.rf_anomaly,
      };
    }
    return null;
  } catch (error) {
    // Fail silently so sensor ingestion is never interrupted if ML service is down
    return null;
  }
};

export interface UserDeviceCandidate {
  id: number;
  name: string;
  category: string | null;
  status: DeviceStatus | string;
  enabled?: boolean;
  ratedWatts?: number;
}

interface ApplianceSearchProfile {
  canonical: string;
  dominantKeywords: string[];
  nameKeywords: string[];
  categoryKeywords: string[];
  excludeKeywords: string[];
  typicalWatts: number;
}

const APPLIANCE_PROFILES: ApplianceSearchProfile[] = [
  {
    canonical: "Laptop",
    dominantKeywords: ["laptop", "notebook", "macbook", "chromebook", "thinkpad", "ultrabook", "computer", "workstation"],
    nameKeywords: [
      "laptop", "notebook", "macbook", "mac book", "macbook pro", "macbook air", "mac",
      "thinkpad", "ideapad", "legion", "yoga", "lenovo",
      "dell", "xps", "inspiron", "latitude", "vostro", "alienware",
      "hp", "pavilion", "envy", "spectre", "omen", "elitebook", "probook",
      "asus", "zenbook", "vivobook", "rog", "tuf",
      "acer", "aspire", "predator", "nitro", "swift",
      "msi", "razer", "gigabyte", "matebook", "chromebook", "ultrabook", "netbook", "surface",
      "computer", "pc", "desktop", "workstation", "laptop charger", "laptop adapter",
      "power brick", "gaming laptop", "work laptop",
    ],
    categoryKeywords: ["laptop", "computer", "computers", "computing", "office", "workstation", "tech", "electronics"],
    excludeKeywords: ["phone", "cellphone", "aircon", "air conditioner", "fridge", "refrigerator", "kettle", "light", "bulb", "lamp", "tv", "television", "fan"],
    typicalWatts: 45,
  },
  {
    canonical: "Air Conditioner",
    dominantKeywords: ["air conditioner", "airconditioner", "aircon", "air con", "ac", "hvac", "cooling"],
    nameKeywords: [
      "air conditioner", "airconditioner", "aircon", "air con", "air conditioning",
      "ac", "a c", "air cooler", "aircooler", "cooling unit", "hvac",
      "split type", "split ac", "window type", "window ac", "inverter ac", "inverter aircon",
      "portable ac", "central ac", "mini split",
      "daikin", "carrier", "kolin", "koppel", "midea", "gree", "fujitsu",
    ],
    categoryKeywords: ["cooling", "air conditioning", "aircon", "hvac", "climate"],
    excludeKeywords: ["fan", "electric fan", "stand fan", "desk fan", "ceiling fan", "exhaust fan", "macbook", "laptop", "vacuum"],
    typicalWatts: 630,
  },
  {
    canonical: "Refrigerator",
    dominantKeywords: ["refrigerator", "fridge", "freezer"],
    nameKeywords: [
      "refrigerator", "fridge", "ref", "freezer", "chiller", "cooler",
      "icebox", "ice box", "mini fridge", "minifridge", "mini bar", "minibar",
      "beverage cooler", "wine cooler", "no frost", "fujidenzo", "condura",
    ],
    categoryKeywords: ["refrigeration", "refrigerator", "fridge", "cold storage"],
    excludeKeywords: ["kettle", "microwave", "oven", "toaster", "rice cooker", "blender", "aircon", "air conditioner"],
    typicalWatts: 120,
  },
  {
    canonical: "Light Bulb",
    dominantKeywords: ["light", "bulb", "lamp", "lighting"],
    nameKeywords: [
      "light", "lights", "light bulb", "lightbulb", "bulb", "lamp",
      "desk lamp", "table lamp", "floor lamp", "study lamp", "bedside lamp", "reading lamp",
      "led", "led bulb", "led light", "led strip", "cfl", "fluorescent", "tube light", "t5", "t8",
      "chandelier", "sconce", "lantern", "spotlight", "downlight", "pinlight", "pin light",
      "ceiling light", "wall light", "porch light", "outdoor light", "night light", "nightlight",
      "smart bulb", "smart light", "fixture", "ilaw", "bumbilya",
    ],
    categoryKeywords: ["lighting", "light", "lights", "lamp", "bulb"],
    excludeKeywords: ["phone", "cellphone", "charger", "laptop", "notebook", "macbook", "kettle", "fridge", "refrigerator", "aircon", "tv", "television"],
    typicalWatts: 7,
  },
  {
    canonical: "Phone Charger",
    dominantKeywords: ["phone", "cell", "cellphone", "charg", "samsung", "small electronics"],
    nameKeywords: [
      "phone", "phone charger", "cellphone", "cell phone", "cell", "cp",
      "mobile", "mobile phone", "smartphone", "charger", "charging",
      "fast charger", "wall charger", "usb charger", "usb", "adapter", "power adapter",
      "powerbank", "power bank", "tablet", "ipad", "earbuds", "airpods", "smartwatch",
      "watch charger", "gadget", "small electronics",
      "iphone", "android", "samsung", "galaxy", "xiaomi", "redmi", "poco",
      "oppo", "vivo", "realme", "huawei", "honor", "pixel", "oneplus", "nokia",
      "infinix", "tecno", "anker", "ugreen", "baseus",
    ],
    categoryKeywords: ["charger", "charging", "phone", "mobile", "electronics", "gadgets", "small electronics"],
    excludeKeywords: ["light", "bulb", "lamp", "laptop", "notebook", "macbook", "computer", "pc", "aircon", "fridge", "refrigerator", "kettle"],
    typicalWatts: 8,
  },
  {
    canonical: "Electric Kettle",
    dominantKeywords: ["kettle", "boiler", "heating"],
    nameKeywords: [
      "kettle", "electric kettle", "water kettle", "tea kettle",
      "boiler", "water boiler", "hot water", "water heater", "water dispenser",
      "hotpot", "hot pot", "tea maker", "tea", "coffee maker", "coffee", "espresso", "percolator",
      "thermos", "electric thermos", "airpot", "air pot", "pot",
      "heater", "heating", "induction",
    ],
    categoryKeywords: ["kettle", "heating", "water heater", "beverage", "kitchen"],
    excludeKeywords: ["fridge", "refrigerator", "ref", "freezer", "microwave", "oven", "aircon", "air conditioner", "light", "bulb", "lamp", "phone", "laptop", "rice cooker", "iron", "electric iron", "flat iron", "steam iron", "plantsa"],
    typicalWatts: 1850,
  },
  {
    canonical: "Rice Cooker",
    dominantKeywords: ["rice cooker", "ricecooker", "cooking"],
    nameKeywords: [
      "rice cooker", "ricecooker", "multicooker", "multi cooker",
      "slow cooker", "pressure cooker", "steamer",
      "hanabishi", "kyowa", "imarflex",
    ],
    categoryKeywords: ["cooking", "rice cooker", "kitchen"],
    excludeKeywords: ["kettle", "water kettle", "electric kettle", "fridge", "refrigerator", "aircon", "air conditioner", "light", "bulb", "lamp", "phone", "laptop", "fan", "tv", "television", "iron", "electric iron", "flat iron", "steam iron", "plantsa"],
    typicalWatts: 540,
  },
  {
    canonical: "Electric Iron",
    dominantKeywords: ["electric iron", "flat iron", "steam iron", "iron", "plantsa", "ironing"],
    nameKeywords: [
      "iron", "electric iron", "flat iron", "flatiron", "steam iron", "dry iron",
      "clothes iron", "garment steamer", "steamer iron", "pressing iron",
      "plantsa", "plancha",
    ],
    categoryKeywords: ["iron", "ironing", "laundry", "garment care"],
    excludeKeywords: [
      "kettle", "water kettle", "electric kettle", "rice cooker",
      "fridge", "refrigerator", "aircon", "air conditioner",
      "light", "bulb", "lamp", "phone", "laptop", "fan", "tv", "television",
    ],
    typicalWatts: 960,
  },
  {
    canonical: "Electric Fan",
    dominantKeywords: ["fan", "blower", "circulator", "ventilation"],
    nameKeywords: [
      "fan", "electric fan", "stand fan", "desk fan", "table fan", "clip fan",
      "wall fan", "ceiling fan", "box fan", "tower fan", "exhaust fan",
      "industrial fan", "orbit fan", "air circulator", "blower", "bentilador", "asahi",
    ],
    categoryKeywords: ["ventilation", "fan", "airflow"],
    excludeKeywords: ["aircon", "air conditioner", "ac", "fridge", "kettle", "laptop"],
    typicalWatts: 55,
  },
  {
    canonical: "Television",
    dominantKeywords: ["television", "tv", "display", "monitor"],
    nameKeywords: [
      "tv", "television", "smart tv", "led tv", "oled tv", "qled tv",
      "android tv", "google tv", "monitor", "display", "screen", "projector",
    ],
    categoryKeywords: ["entertainment", "television", "tv", "display", "media"],
    excludeKeywords: ["phone", "laptop", "light", "bulb", "fridge", "aircon", "kettle"],
    typicalWatts: 100,
  },
];

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const normalizeSearchText = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const compactText = (text: string): string =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, "");

const hasBoundaryTerm = (normalized: string, compact: string, term: string): boolean => {
  const normTerm = normalizeSearchText(term);
  if (!normTerm) return false;

  const pluralSuffix = normTerm.length >= 3 && !normTerm.endsWith("s") ? "(?:s|es)?" : "";
  const regex = new RegExp(`\\b${escapeRegExp(normTerm)}${pluralSuffix}\\b`);
  if (regex.test(normalized)) return true;

  const compTerm = compactText(term);
  if (compTerm.length >= 6 && compact.includes(compTerm)) {
    return true;
  }
  return false;
};

const editDistanceAtMostOne = (a: string, b: string): boolean => {
  const lenA = a.length;
  const lenB = b.length;
  if (lenA < 5 || lenB < 5 || Math.abs(lenA - lenB) > 1) return false;
  if (a === b) return true;

  if (lenA === lenB) {
    const diffIndices: number[] = [];
    for (let i = 0; i < lenA; i++) {
      if (a[i] !== b[i]) {
        diffIndices.push(i);
        if (diffIndices.length > 2) return false;
      }
    }
    if (diffIndices.length === 1) return true;
    // Allow a single adjacent character transposition (e.g. "lapotp" <-> "laptop")
    return (
      diffIndices.length === 2 &&
      diffIndices[1] === diffIndices[0] + 1 &&
      a[diffIndices[0]] === b[diffIndices[1]] &&
      a[diffIndices[1]] === b[diffIndices[0]]
    );
  }

  const shorter = lenA < lenB ? a : b;
  const longer = lenA < lenB ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] !== longer[j]) {
      if (skipped) return false;
      skipped = true;
      j++;
    } else {
      i++;
      j++;
    }
  }
  return true;
};

const findProfilesForSegment = (segment: string): ApplianceSearchProfile[] => {
  const normSeg = normalizeSearchText(segment);
  const compSeg = compactText(segment);
  if (!normSeg) return [];

  return APPLIANCE_PROFILES.filter((profile) => {
    const excluded = profile.excludeKeywords.some((ex) => hasBoundaryTerm(normSeg, compSeg, ex));
    if (excluded) return false;

    if (
      profile.dominantKeywords.some(
        (kw) => hasBoundaryTerm(normSeg, compSeg, kw) || (kw.length >= 5 && normSeg.includes(kw))
      )
    ) {
      return true;
    }
    return profile.nameKeywords.some((kw) => hasBoundaryTerm(normSeg, compSeg, kw));
  });
};

export const resolveCleanApplianceLabel = (rawName: string): string => {
  const norm = normalizeSearchText(rawName);
  const comp = compactText(rawName);
  for (const profile of APPLIANCE_PROFILES) {
    const excluded = profile.excludeKeywords.some((ex) => hasBoundaryTerm(norm, comp, ex));
    if (excluded) continue;
    if (
      profile.dominantKeywords.some(
        (kw) => hasBoundaryTerm(norm, comp, kw) || (kw.length >= 5 && norm.includes(kw))
      ) ||
      profile.nameKeywords.some((kw) => hasBoundaryTerm(norm, comp, kw))
    ) {
      return profile.canonical;
    }
  }
  if (rawName.includes("/")) {
    return rawName.split("/")[0].trim();
  }
  return rawName;
};

/**
 * Scores how well a predicted dominant appliance matches a user's registered device.
 * Checks normalized exact names, word boundaries, compound forms, synonyms, brands,
 * category tags, single-character typos, and wattage proximity. Returns 0 for no match.
 */
export const scoreDeviceMatch = (
  dominantApp: string,
  deviceName: string,
  deviceCategory: string | null,
  ratedWatts?: number,
  liveWatts?: number
): number => {
  const normName = normalizeSearchText(deviceName);
  const compName = compactText(deviceName);
  if (!normName || !dominantApp) return 0;

  const normCat = normalizeSearchText(deviceCategory ?? "");
  const compCat = compactText(deviceCategory ?? "");
  const nameTokens = normName.split(" ").filter((t) => t.length >= 2);

  const segments = dominantApp
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) segments.push(dominantApp);

  let bestScore = 0;
  let matchedTypicalWatts = 0;

  for (const segment of segments) {
    const normSeg = normalizeSearchText(segment);
    const compSeg = compactText(segment);
    if (!normSeg) continue;

    let segScore = 0;

    // 1. Direct exact / word-boundary match between prediction segment and device name
    if (normName === normSeg || compName === compSeg) {
      segScore = Math.max(segScore, 100);
    } else if (
      hasBoundaryTerm(normName, compName, normSeg) ||
      (normName.length >= 3 && hasBoundaryTerm(normSeg, compSeg, normName))
    ) {
      segScore = Math.max(segScore, 85);
    }

    // 2. Profile-based comprehensive search strings & synonyms
    const matchingProfiles = findProfilesForSegment(segment);
    for (const profile of matchingProfiles) {
      const isExcluded = profile.excludeKeywords.some((ex) =>
        hasBoundaryTerm(normName, compName, ex)
      );
      if (isExcluded) continue;

      let profileScore = 0;

      for (const kw of profile.nameKeywords) {
        if (hasBoundaryTerm(normName, compName, kw)) {
          profileScore = Math.max(profileScore, kw.length >= 5 ? 82 : 75);
        }
      }

      if (profileScore === 0) {
        for (const token of nameTokens) {
          if (token.length < 5) continue;
          if (
            profile.nameKeywords.some(
              (kw) => !kw.includes(" ") && kw.length >= 5 && editDistanceAtMostOne(token, kw)
            )
          ) {
            profileScore = Math.max(profileScore, 60);
            break;
          }
        }
      }

      if (profileScore === 0 && normCat) {
        const catMatch =
          profile.categoryKeywords.some((kw) => hasBoundaryTerm(normCat, compCat, kw)) ||
          profile.nameKeywords.some((kw) => hasBoundaryTerm(normCat, compCat, kw));
        if (catMatch) {
          profileScore = 45;
        }
      }

      if (profileScore > segScore) {
        segScore = profileScore;
        matchedTypicalWatts = profile.typicalWatts;
      }
    }

    // 3. Fallback token / typo / category matching for custom appliance names
    if (segScore === 0 && matchingProfiles.length === 0) {
      const segTokens = normSeg.split(" ").filter((t) => t.length >= 4);
      const tokenMatch = segTokens.some((st) =>
        nameTokens.some(
          (nt) => nt === st || (nt.length >= 5 && st.length >= 5 && editDistanceAtMostOne(nt, st))
        )
      );
      if (tokenMatch) {
        segScore = 55;
      } else if (normCat && hasBoundaryTerm(normCat, compCat, normSeg)) {
        segScore = 45;
      }
    }

    if (segScore > bestScore) {
      bestScore = segScore;
    }
  }

  if (bestScore === 0) return 0;

  // Tie-break multiple matching devices by closeness to live wattage
  if (liveWatts !== undefined && liveWatts >= 5.0) {
    const refWatts =
      typeof ratedWatts === "number" && ratedWatts > 0 ? ratedWatts : matchedTypicalWatts;
    if (refWatts > 0) {
      const ratio = Math.abs(liveWatts - refWatts) / Math.max(liveWatts, refWatts);
      const proximityBonus = Math.round((1 - Math.min(1, ratio)) * 20);
      bestScore += proximityBonus;
    }
  }

  return bestScore;
};

/**
 * Matches a dominant appliance prediction against a user's registered device.
 */
export const matchesAppliance = (
  dominantApp: string,
  deviceName: string,
  deviceCategory: string | null
): boolean => scoreDeviceMatch(dominantApp, deviceName, deviceCategory) > 0;

/**
 * Selects the highest-scoring device owned by the user for a given prediction.
 */
export const findBestMatchingDevice = <T extends UserDeviceCandidate>(
  dominantApp: string,
  devices: readonly T[],
  liveWatts?: number
): T | null => {
  let bestDevice: T | null = null;
  let bestScore = 0;

  for (const device of devices) {
    const score = scoreDeviceMatch(
      dominantApp,
      device.name,
      device.category,
      device.ratedWatts,
      liveWatts
    );
    if (score > bestScore) {
      bestScore = score;
      bestDevice = device;
    }
  }

  return bestDevice;
};

/**
 * Resolves the ML prediction to an existing device associated with the user
 * (activating and monitoring it if found). Never auto-creates new device rows:
 * unmatched loads remain whole-home (deviceId = null) and emit an alert.
 */
export const matchOrTagDevice = async (
  userId: number,
  prediction: MLPrediction,
  watts: number,
  forceAlert: boolean = false
): Promise<ApplianceMatchResult | null> => {
  // 1. If load is negligible (standby / idle / < 5W), never activate or tag a device
  if (watts < 5.0) {
    return null;
  }

  // 2. Retrieve ALL devices associated with the user first (including disabled/OFF ones)
  const userDevices = (await prisma.device.findMany({
    where: {
      userId,
      name: { not: "Unregistered Load" },
    },
  })) as UserDeviceCandidate[];

  // 3. Prioritize disambiguated NILM step match when available, then cluster dominant_appliance
  let matched: UserDeviceCandidate | null = null;
  if (prediction.nilm_event?.is_match && prediction.nilm_event.dominant_appliance) {
    matched = findBestMatchingDevice(prediction.nilm_event.dominant_appliance, userDevices, watts);
  }
  if (!matched) {
    matched = findBestMatchingDevice(prediction.dominant_appliance, userDevices, watts);
  }

  if (matched) {
    const isTurnOff = prediction.nilm_event?.transition === "OFF";
    const targetStatus = isTurnOff ? DeviceStatus.IDLE : DeviceStatus.ACTIVE;

    const updateData: { status?: DeviceStatus; enabled?: boolean; ratedWatts?: number } = {};
    if (matched.status !== targetStatus) {
      updateData.status = targetStatus;
    }
    if (!isTurnOff && matched.enabled === false) {
      updateData.enabled = true;
    }
    if (!isTurnOff && typeof matched.ratedWatts === "number" && matched.ratedWatts <= 0) {
      updateData.ratedWatts = Math.round(watts);
    }

    if (Object.keys(updateData).length > 0) {
      await prisma.device.update({
        where: { id: matched.id },
        data: updateData,
      });
    }

    // Set any legacy Unregistered Load placeholder to IDLE since this load is accounted for
    if (!isTurnOff && typeof prisma.device.updateMany === "function") {
      await prisma.device.updateMany({
        where: {
          userId,
          name: "Unregistered Load",
          status: DeviceStatus.ACTIVE,
        },
        data: { status: DeviceStatus.IDLE },
      });
    }

    // Resolve clean dominant appliance label for UI display
    const labelFromDevice = resolveCleanApplianceLabel(matched.name);
    const labelFromCategory = matched.category ? resolveCleanApplianceLabel(matched.category) : "";
    const labelFromPrediction = resolveCleanApplianceLabel(prediction.dominant_appliance);
    const cleanDominant =
      APPLIANCE_PROFILES.some((p) => p.canonical === labelFromDevice)
        ? labelFromDevice
        : APPLIANCE_PROFILES.some((p) => p.canonical === labelFromCategory)
          ? labelFromCategory
          : labelFromPrediction;

    if (prediction.is_anomaly) {
      const nowMs = Date.now();
      if (forceAlert || nowMs - lastUnregisteredAlertAt >= UNREGISTERED_ALERT_COOLDOWN_MS) {
        lastUnregisteredAlertAt = nowMs;
        try {
          await createAlert(userId, {
            deviceId: matched.id,
            type: "critical",
            title: "Electrical Anomaly Detected",
            description: `Anomaly detected on ${matched.name}: ${prediction.interpretation} (${Math.round(watts)} W). Distance (${prediction.nearest_distance}) exceeds threshold (${prediction.distance_threshold}).`,
            recommendation:
              "Inspect connected circuits immediately for faults, severe inrush, or equipment malfunction.",
            value: Math.round(watts),
          });
        } catch (err) {
          console.error("ML service: failed to create matched device anomaly alert:", err);
        }
      }
    }

    return {
      deviceId: matched.id,
      deviceName: matched.name,
      isUnregistered: false,
      isAnomaly: prediction.is_anomaly,
      interpretation: prediction.interpretation,
      dominantAppliance: cleanDominant,
    };
  }

  // 4. No matching user device exists: NEVER auto-create a device instance.
  // Keep readings at whole-home level (deviceId: null) and notify the user via alert.
  const cleanUnregisteredDominant = resolveCleanApplianceLabel(prediction.dominant_appliance);

  const nowMs = Date.now();
  if (forceAlert || nowMs - lastUnregisteredAlertAt >= UNREGISTERED_ALERT_COOLDOWN_MS) {
    lastUnregisteredAlertAt = nowMs;
    const isAnomaly = prediction.is_anomaly;

    try {
      await createAlert(userId, {
        type: isAnomaly ? "critical" : "info",
        title: isAnomaly ? "Electrical Anomaly Detected" : `${cleanUnregisteredDominant} Detected`,
        description: isAnomaly
          ? `Anomaly detected: ${prediction.interpretation} (${Math.round(watts)} W). Distance (${prediction.nearest_distance}) exceeds threshold (${prediction.distance_threshold}).`
          : `VoltWise ML detected a ${cleanUnregisteredDominant} (~${Math.round(watts)} W). Do you want to register this device?`,
        recommendation: isAnomaly
          ? "Inspect connected circuits immediately for faults, severe inrush, or equipment malfunction."
          : `Tap this alert to register this ${cleanUnregisteredDominant} to your devices.`,
        value: Math.round(watts),
      });
    } catch (err) {
      console.error("ML service: failed to create unregistered load alert:", err);
    }
  }

  return {
    deviceId: null,
    deviceName: cleanUnregisteredDominant,
    isUnregistered: true,
    isAnomaly: prediction.is_anomaly,
    interpretation: prediction.interpretation,
    dominantAppliance: cleanUnregisteredDominant,
  };
};
