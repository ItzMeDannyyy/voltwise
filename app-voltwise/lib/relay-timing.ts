export type TimingLine = "low" | "high";

export interface RelayTimingTrialRow {
  id: string;
  scenario: string;
  run: number;
  line: TimingLine;
  targetOn: boolean;
  commandAt: number;
  responseAt: number | null;
  appRoundTripMs: number | null;
  backendRoundTripMs: number | null;
  deviceProcessingMs: number | null;
  status: "ok" | "timeout" | "error";
  errorMessage?: string;
}

export interface TimingStats {
  count: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  p95: number;
}

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

function pad3(n: number): string {
  return n.toString().padStart(3, "0");
}

/** Formats epoch ms as local `YYYY-MM-DD HH:mm:ss.SSS` (never UTC). */
export function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(
    d.getHours()
  )}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatScenario(line: TimingLine, targetOn: boolean): string {
  const label = line === "low" ? "Low Line (10A)" : "High Line (30A)";
  return `${label} ${targetOn ? "ON" : "OFF"}`;
}

/**
 * Generates a compact command ID <= 32 chars so firmware echoes it back on
 * `relay/state` as `cmdId`.
 */
export function makeRelayCmdId(
  sessionTag: string,
  run: number,
  targetOn: boolean
): string {
  const cleanTag = sessionTag.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "s";
  const suffix = `${run}${targetOn ? "n" : "f"}`;
  return `app-${cleanTag}-${suffix}`.slice(0, 32);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const frac = rank - low;
  return sorted[low] + (sorted[high] - sorted[low]) * frac;
}

export function computeTimingStats(values: number[]): TimingStats | null {
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (finite.length === 0) return null;

  const sorted = [...finite].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);

  return {
    count: sorted.length,
    mean: sum / sorted.length,
    median: percentile(sorted, 50),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p95: percentile(sorted, 95),
  };
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Serializes trial rows into a Table 4.25 CSV ("Relay Response Time Results")
 * plus backend round-trip and ESP32 device processing columns.
 */
export function buildTable425Csv(rows: RelayTimingTrialRow[]): string {
  const headers = [
    "Test Scenario",
    "Test Run",
    "Command Timestamp",
    "Actual Response Timestamp",
    "Response Time (ms)",
    "Backend Round Trip (ms)",
    "Device Processing (ms)",
    "Command ID",
    "Status",
  ];

  const lines = rows.map((row) =>
    [
      row.scenario,
      row.run,
      formatLocalTimestamp(row.commandAt),
      row.responseAt !== null ? formatLocalTimestamp(row.responseAt) : "",
      row.appRoundTripMs !== null ? Math.round(row.appRoundTripMs) : "",
      row.backendRoundTripMs !== null ? Math.round(row.backendRoundTripMs) : "",
      row.deviceProcessingMs !== null ? Math.round(row.deviceProcessingMs) : "",
      row.id,
      row.status,
    ]
      .map(csvCell)
      .join(",")
  );

  return [headers.map(csvCell).join(","), ...lines].join("\r\n");
}
