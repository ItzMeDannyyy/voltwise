#!/usr/bin/env node
/**
 * Standalone PC Relay Response-Time Benchmark for Manuscript Table 4.25
 * ("Relay Response Time Results").
 *
 * Connects directly to HiveMQ Cloud over TLS using credentials from backend/.env
 * (never printed), subscribes to voltwise/<uid>/relay/state first (skipping the
 * initial retained message), publishes correlated OFF/ON commands on
 * voltwise/<uid>/relay/set, prints a Markdown table + summary stats
 * (mean, median, min, max, p95), writes a CSV file, and always restores the
 * tested line ON before exiting (including on Ctrl+C).
 *
 * Usage:
 *   npm run relay:timing -- --line low --trials 30 --gap 3000
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mqtt from "mqtt";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendDir = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(backendDir, ".env") });

function printHelp() {
  console.log(`VoltWise Relay Response-Time Test (Table 4.25)

Usage:
  node scripts/relay-timing.mjs [options]
  npm run relay:timing -- [options]

Options:
  --line <low|high>   Target relay line ("low" = Pin 25 10A, "high" = Pin 26 30A). Default: low
  --trials <N>        Number of OFF+ON trial pairs. Default: 30
  --gap <ms>          Delay between commands in milliseconds. Default: 3000
  --timeout <ms>      Per-command confirmation timeout in milliseconds. Default: 10000
  --out <path>        Output CSV path. Default: ./relay-timing-<line>-<timestamp>.csv
  -h, --help          Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    line: "low",
    trials: 30,
    gap: 3000,
    timeout: 10000,
    out: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--") continue;
    if (raw === "-h" || raw === "--help") {
      opts.help = true;
      continue;
    }

    let key = raw;
    let val;
    const eqIdx = raw.indexOf("=");
    if (eqIdx !== -1) {
      key = raw.slice(0, eqIdx);
      val = raw.slice(eqIdx + 1);
    } else if (i + 1 < argv.length) {
      val = argv[i + 1];
      i += 1;
    }

    switch (key) {
      case "--line":
        if (val !== "low" && val !== "high") {
          throw new Error(`Invalid --line "${val}". Must be "low" or "high" (never "all").`);
        }
        opts.line = val;
        break;
      case "--trials": {
        const n = Number.parseInt(String(val), 10);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(`Invalid --trials "${val}". Must be a positive integer.`);
        }
        opts.trials = n;
        break;
      }
      case "--gap": {
        const ms = Number.parseInt(String(val), 10);
        if (!Number.isInteger(ms) || ms < 0) {
          throw new Error(`Invalid --gap "${val}". Must be a non-negative integer (ms).`);
        }
        opts.gap = ms;
        break;
      }
      case "--timeout": {
        const ms = Number.parseInt(String(val), 10);
        if (!Number.isInteger(ms) || ms < 1) {
          throw new Error(`Invalid --timeout "${val}". Must be a positive integer (ms).`);
        }
        opts.timeout = ms;
        break;
      }
      case "--out":
        if (!val || typeof val !== "string") {
          throw new Error("--out requires a file path.");
        }
        opts.out = val;
        break;
      default:
        throw new Error(`Unknown option "${key}". Run with --help for usage.`);
    }
  }

  return opts;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad3(n) {
  return String(n).padStart(3, "0");
}

function formatLocalTimestamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(
    d.getHours()
  )}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

function formatFileStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(
    d.getHours()
  )}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function formatScenario(line, on) {
  const label = line === "low" ? "Low Line (10A)" : "High Line (30A)";
  return `${label} ${on ? "ON" : "OFF"}`;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const frac = rank - low;
  return sorted[low] + (sorted[high] - sorted[low]) * frac;
}

function computeStats(values) {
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

function formatStatsLine(label, stats) {
  if (!stats) return `- **${label}**: no matched samples`;
  return `- **${label}** (n=${stats.count}): mean=${stats.mean.toFixed(1)} ms | median=${stats.median.toFixed(1)} ms | min=${stats.min.toFixed(1)} ms | max=${stats.max.toFixed(1)} ms | p95=${stats.p95.toFixed(1)} ms`;
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function isLineLatched(parsed, line) {
  if (!parsed || typeof parsed !== "object") return false;
  if (line === "low") {
    return (
      parsed.lowOverpowerLatched === true ||
      ((parsed.reason === "low_overpower" || parsed.reason === "overpower") &&
        parsed.lowOn === false)
    );
  }
  return (
    parsed.highOverpowerLatched === true ||
    ((parsed.reason === "high_overpower" || parsed.reason === "overpower") &&
      parsed.highOn === false)
  );
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const host = process.env.MQTT_HOST;
  const port = Number(process.env.MQTT_PORT ?? 8883);
  const username = process.env.MQTT_USERNAME;
  const password = process.env.MQTT_PASSWORD;
  const deviceUid = process.env.MQTT_DEVICE_UID ?? "esp32-01";

  if (!host || !username || !password) {
    console.error(
      "Error: Missing MQTT_HOST, MQTT_USERNAME, or MQTT_PASSWORD in backend/.env."
    );
    process.exit(1);
  }

  const topicRelaySet = `voltwise/${deviceUid}/relay/set`;
  const topicRelayState = `voltwise/${deviceUid}/relay/state`;
  const csvPath =
    opts.out ??
    path.resolve(process.cwd(), `relay-timing-${opts.line}-${formatFileStamp(Date.now())}.csv`);

  console.log(
    `Connecting to HiveMQ broker (${host}:${port}) for device "${deviceUid}" — line=${opts.line}, trials=${opts.trials}, gap=${opts.gap} ms...`
  );

  const client = mqtt.connect(`mqtts://${host}:${port}`, {
    username,
    password,
    clientId: `voltwise-pc-timing-${Math.random().toString(16).slice(2, 8)}`,
    connectTimeout: 10_000,
    keepalive: 30,
  });

  const rows = [];
  let aborted = false;
  let overpowerTripped = false;
  let pendingWaiter = null;
  let sleepTimer = null;
  let sleepResolver = null;
  let latestRetainedState = null;

  const cancelPending = (reason) => {
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepResolver) {
      sleepResolver();
      sleepResolver = null;
    }
    if (pendingWaiter) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.reject(new Error(reason));
    }
  };

  const sleep = (ms) =>
    new Promise((resolve) => {
      if (ms <= 0 || aborted) {
        resolve();
        return;
      }
      sleepResolver = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepResolver = null;
        resolve();
      }, ms);
    });

  client.on("message", (incomingTopic, payload, packet) => {
    const receivedAt = Date.now();
    if (incomingTopic !== topicRelayState) return;

    let parsed;
    try {
      parsed = JSON.parse(payload.toString());
    } catch {
      return;
    }

    if (packet?.retain) {
      latestRetainedState = parsed;
      return;
    }

    if (isLineLatched(parsed, opts.line)) {
      overpowerTripped = true;
    }

    if (
      pendingWaiter &&
      typeof parsed.cmdId === "string" &&
      parsed.cmdId === pendingWaiter.id
    ) {
      const waiter = pendingWaiter;
      pendingWaiter = null;
      waiter.resolve({ parsed, receivedAt });
    }
  });

  const handleSignal = (sig) => {
    if (aborted) return;
    aborted = true;
    console.log(`\nReceived ${sig}. Aborting test and restoring ${opts.line} line ON...`);
    cancelPending(`Aborted by ${sig}`);
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  try {
    await new Promise((resolve, reject) => {
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        client.off("connect", onConnect);
        client.off("error", onError);
      };
      client.on("connect", onConnect);
      client.on("error", onError);
    });

    // Subscribe to relay/state first (QoS 1) and wait for SUBACK + retained drain
    await new Promise((resolve, reject) => {
      client.subscribe(topicRelayState, { qos: 1 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    await sleep(500);

    if (isLineLatched(latestRetainedState, opts.line)) {
      throw new Error(
        `Target line "${opts.line}" is currently overpower-latched. Clear the latch before running timing trials.`
      );
    }

    const sessionTag = Date.now().toString(36).slice(-7);

    for (let run = 1; run <= opts.trials; run += 1) {
      for (const targetOn of [false, true]) {
        if (aborted || overpowerTripped) break;

        const id = `pc-${sessionTag}-${run}${targetOn ? "n" : "f"}`.slice(0, 32);
        const scenario = formatScenario(opts.line, targetOn);

        const waitPromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (pendingWaiter && pendingWaiter.id === id) {
              pendingWaiter = null;
              reject(new Error(`Timed out after ${opts.timeout} ms waiting for ${id}`));
            }
          }, opts.timeout);

          pendingWaiter = {
            id,
            resolve: (result) => {
              clearTimeout(timer);
              resolve(result);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          };
        });

        const commandAt = Date.now();
        client.publish(
          topicRelaySet,
          JSON.stringify({ on: targetOn, line: opts.line, id }),
          { qos: 1 }
        );

        try {
          const { parsed, receivedAt } = await waitPromise;
          const responseTimeMs = Math.max(0, receivedAt - commandAt);
          const rxMs =
            typeof parsed.rxMs === "number" && Number.isFinite(parsed.rxMs)
              ? parsed.rxMs
              : null;
          const appliedMs =
            typeof parsed.appliedMs === "number" && Number.isFinite(parsed.appliedMs)
              ? parsed.appliedMs
              : null;
          const deviceProcessingMs =
            rxMs !== null && appliedMs !== null && appliedMs >= rxMs
              ? appliedMs - rxMs
              : null;

          rows.push({
            id,
            scenario,
            run,
            targetOn,
            commandAt,
            receivedAt,
            responseTimeMs,
            deviceProcessingMs,
            status: "ok",
          });

          console.log(
            `[${run}/${opts.trials}] ${scenario} -> ${responseTimeMs} ms` +
              (deviceProcessingMs !== null ? ` (ESP32: ${deviceProcessingMs} ms)` : "")
          );
        } catch (err) {
          if (aborted) break;
          rows.push({
            id,
            scenario,
            run,
            targetOn,
            commandAt,
            receivedAt: null,
            responseTimeMs: null,
            deviceProcessingMs: null,
            status: "timeout",
          });
          console.warn(`[${run}/${opts.trials}] ${scenario} -> ${err.message}`);
        }

        if (aborted || overpowerTripped) break;
        const isLast = run === opts.trials && targetOn === true;
        if (!isLast && opts.gap > 0) {
          await sleep(opts.gap);
        }
      }

      if (aborted || overpowerTripped) break;
    }
  } finally {
    if (client.connected && !overpowerTripped) {
      await new Promise((resolve) => {
        const doneTimer = setTimeout(resolve, 2000);
        client.publish(
          topicRelaySet,
          JSON.stringify({ on: true, line: opts.line }),
          { qos: 1 },
          () => {
            clearTimeout(doneTimer);
            resolve();
          }
        );
      });
    }

    await new Promise((resolve) => {
      client.end(false, {}, resolve);
    });
  }

  if (rows.length > 0) {
    console.log("\n### Table 4.25 — Relay Response Time Results\n");
    console.log(
      "| Test Scenario | Test Run | Command Timestamp | Actual Response Timestamp | Response Time (ms) | Device Processing (ms) |"
    );
    console.log("| --- | ---: | --- | --- | ---: | ---: |");
    for (const r of rows) {
      console.log(
        `| ${r.scenario} | ${r.run} | ${formatLocalTimestamp(r.commandAt)} | ${
          r.receivedAt !== null ? formatLocalTimestamp(r.receivedAt) : "TIMEOUT"
        } | ${r.responseTimeMs !== null ? r.responseTimeMs : "—"} | ${
          r.deviceProcessingMs !== null ? r.deviceProcessingMs : "—"
        } |`
      );
    }

    const okRows = rows.filter((r) => r.status === "ok" && r.responseTimeMs !== null);
    const allRt = okRows.map((r) => r.responseTimeMs);
    const offRt = okRows.filter((r) => !r.targetOn).map((r) => r.responseTimeMs);
    const onRt = okRows.filter((r) => r.targetOn).map((r) => r.responseTimeMs);
    const devProc = okRows
      .map((r) => r.deviceProcessingMs)
      .filter((v) => v !== null);

    console.log("\n### Summary Statistics\n");
    console.log(formatStatsLine("Response Time (All)", computeStats(allRt)));
    console.log(formatStatsLine("Response Time (OFF)", computeStats(offRt)));
    console.log(formatStatsLine("Response Time (ON)", computeStats(onRt)));
    console.log(formatStatsLine("Device Processing (ESP32)", computeStats(devProc)));
    console.log(
      "- Note: Relay contact mechanical operate time (~10–20 ms per datasheet) is not included."
    );

    const csvHeaders = [
      "Test Scenario",
      "Test Run",
      "Command Timestamp",
      "Actual Response Timestamp",
      "Response Time (ms)",
      "Device Processing (ms)",
      "Command ID",
      "Status",
    ];
    const csvLines = rows.map((r) =>
      [
        r.scenario,
        r.run,
        formatLocalTimestamp(r.commandAt),
        r.receivedAt !== null ? formatLocalTimestamp(r.receivedAt) : "",
        r.responseTimeMs !== null ? r.responseTimeMs : "",
        r.deviceProcessingMs !== null ? r.deviceProcessingMs : "",
        r.id,
        r.status,
      ]
        .map(csvCell)
        .join(",")
    );
    fs.mkdirSync(path.dirname(csvPath), { recursive: true });
    fs.writeFileSync(csvPath, [csvHeaders.map(csvCell).join(","), ...csvLines].join("\r\n"), "utf8");
    console.log(`\nSaved CSV to ${csvPath}`);
  }

  if (overpowerTripped) {
    console.error("Stopped early because overpower protection tripped on the target line.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
