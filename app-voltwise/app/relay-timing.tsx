import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Download,
  Info,
  Play,
  ShieldAlert,
  Square,
  Timer,
  WifiOff,
  XCircle,
} from "lucide-react-native";
import ConfirmModal from "../components/ConfirmModal";
import { ScreenContainer, useThemedStyles } from "../components/themed";
import { useDemoData } from "../context/DemoDataContext";
import { useMqtt, type MqttRelayState } from "../context/MqttContext";
import { useTheme } from "../context/ThemeContext";
import { getRelayTiming, sendRelayCommand } from "../lib/api";
import { saveExport, type SaveResult } from "../lib/export-file";
import { linkHealth } from "../lib/iot-prefs";
import {
  buildTable425Csv,
  computeTimingStats,
  formatLocalTimestamp,
  formatScenario,
  makeRelayCmdId,
  type RelayTimingTrialRow,
  type TimingLine,
} from "../lib/relay-timing";
import type { ThemeColors } from "../constants/theme";

const KEEP_AWAKE_TAG = "voltwise-relay-timing";
const CONFIRM_TIMEOUT_MS = 10_000;
const TRIAL_PRESETS = [5, 10, 20, 30] as const;
const GAP_PRESETS = [
  { ms: 1500, label: "1.5 s" },
  { ms: 3000, label: "3 s" },
  { ms: 5000, label: "5 s" },
] as const;

const LINE_OPTIONS: { id: TimingLine; title: string; subtitle: string; short: string }[] = [
  { id: "low", title: "Low Line (10A)", subtitle: "GPIO Pin 25", short: "Low (10A, Pin 25)" },
  { id: "high", title: "High Line (30A)", subtitle: "GPIO Pin 26", short: "High (30A, Pin 26)" },
];

function isTargetLineLatched(relayState: MqttRelayState | null, line: TimingLine): boolean {
  if (!relayState) return false;
  if (line === "low") {
    return (
      relayState.lowOverpowerLatched === true ||
      ((relayState.reason === "low_overpower" || relayState.reason === "overpower") &&
        relayState.lowOn === false)
    );
  }
  return (
    relayState.highOverpowerLatched === true ||
    ((relayState.reason === "high_overpower" || relayState.reason === "overpower") &&
      relayState.highOn === false)
  );
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${Math.round(value)} ms`;
}

export default function RelayTimingScreen() {
  const { colors } = useTheme();
  const styles = useThemedStyles(createStyles);
  const { demoData } = useDemoData();
  const {
    configured,
    connected,
    deviceOnline,
    telemetryAt,
    relayState,
    subscribeRelayState,
  } = useMqtt();

  const [targetLine, setTargetLine] = useState<TimingLine>("low");
  const [trialsInput, setTrialsInput] = useState("30");
  const [gapMs, setGapMs] = useState(3000);
  const [now, setNow] = useState(() => Date.now());

  const [isRunning, setIsRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [completedCommands, setCompletedCommands] = useState(0);
  const [totalCommands, setTotalCommands] = useState(0);
  const [rows, setRows] = useState<RelayTimingTrialRow[]>([]);
  const [notice, setNotice] = useState<{ kind: "info" | "warn" | "error"; text: string } | null>(
    null
  );
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastExport, setLastExport] = useState<SaveResult | null>(null);

  // Refs for async loop cancellation and safe unmount cleanup
  const abortRef = useRef(false);
  const runningLineRef = useRef<TimingLine | null>(null);
  const demoDataRef = useRef(demoData);
  const relayStateRef = useRef<MqttRelayState | null>(relayState);
  const sleepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sleepResolveRef = useRef<(() => void) | null>(null);
  const pendingConfirmRejectRef = useRef<((err: Error) => void) | null>(null);

  useEffect(() => {
    demoDataRef.current = demoData;
  }, [demoData]);

  useEffect(() => {
    relayStateRef.current = relayState;
  }, [relayState]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    if (isRunning) {
      void activateKeepAwakeAsync(KEEP_AWAKE_TAG);
    } else {
      void deactivateKeepAwake(KEEP_AWAKE_TAG);
    }
    return () => {
      void deactivateKeepAwake(KEEP_AWAKE_TAG);
    };
  }, [isRunning]);

  // Ensure a running test aborts and restores the line ON if the screen unmounts
  useEffect(() => {
    return () => {
      abortRef.current = true;
      if (sleepTimerRef.current) {
        clearTimeout(sleepTimerRef.current);
        sleepTimerRef.current = null;
      }
      if (sleepResolveRef.current) {
        sleepResolveRef.current();
        sleepResolveRef.current = null;
      }
      if (pendingConfirmRejectRef.current) {
        pendingConfirmRejectRef.current(new Error("Screen unmounted"));
        pendingConfirmRejectRef.current = null;
      }
      const activeLine = runningLineRef.current;
      runningLineRef.current = null;
      if (activeLine && !demoDataRef.current && !isTargetLineLatched(relayStateRef.current, activeLine)) {
        void sendRelayCommand(true, activeLine).catch(() => {});
      }
    };
  }, []);

  const health = useMemo(
    () =>
      linkHealth({
        configured,
        appConnected: connected,
        deviceOnline,
        telemetryAt,
        now,
      }),
    [configured, connected, deviceOnline, telemetryAt, now]
  );

  const isOffline = health !== "live";
  const isLineLatched = useMemo(
    () => isTargetLineLatched(relayState, targetLine),
    [relayState, targetLine]
  );

  const parsedTrials = useMemo(() => {
    const num = Number.parseInt(trialsInput.trim(), 10);
    if (!Number.isFinite(num) || num < 1) return 0;
    return Math.min(num, 100);
  }, [trialsInput]);

  const isDisabled = demoData || isOffline || isLineLatched;
  const canStart = !isDisabled && !isRunning && parsedTrials >= 1;

  const lineShortLabel = targetLine === "low" ? "Low (10A, Pin 25)" : "High (30A, Pin 26)";

  const cancelSleep = useCallback(() => {
    if (sleepTimerRef.current) {
      clearTimeout(sleepTimerRef.current);
      sleepTimerRef.current = null;
    }
    if (sleepResolveRef.current) {
      sleepResolveRef.current();
      sleepResolveRef.current = null;
    }
  }, []);

  const sleepCancellable = useCallback(
    (ms: number) =>
      new Promise<void>((resolve) => {
        if (ms <= 0 || abortRef.current) {
          resolve();
          return;
        }
        sleepResolveRef.current = resolve;
        sleepTimerRef.current = setTimeout(() => {
          sleepTimerRef.current = null;
          sleepResolveRef.current = null;
          resolve();
        }, ms);
      }),
    []
  );

  const waitForRelayConfirmation = useCallback(
    (cmdId: string, timeoutMs: number): Promise<MqttRelayState> =>
      new Promise((resolve, reject) => {
        let settled = false;
        let unsubscribe = () => {};
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (pendingConfirmRejectRef.current === rejectWrapper) {
            pendingConfirmRejectRef.current = null;
          }
          unsubscribe();
          cb();
        };

        const rejectWrapper = (err: Error) => {
          finish(() => reject(err));
        };

        pendingConfirmRejectRef.current = rejectWrapper;

        unsubscribe = subscribeRelayState((msg) => {
          if (msg.retained) return;
          if (msg.cmdId === cmdId) {
            finish(() => resolve(msg));
          }
        });

        timer = setTimeout(() => {
          rejectWrapper(new Error(`Timed out after ${timeoutMs} ms waiting for ${cmdId}`));
        }, timeoutMs);
      }),
    [subscribeRelayState]
  );

  const handleStop = useCallback(() => {
    abortRef.current = true;
    setStopping(true);
    cancelSleep();
    if (pendingConfirmRejectRef.current) {
      pendingConfirmRejectRef.current(new Error("Stopped by user"));
      pendingConfirmRejectRef.current = null;
    }
  }, [cancelSleep]);

  const handlePressStart = () => {
    if (!canStart) return;
    setConfirmVisible(true);
  };

  const runTest = useCallback(async () => {
    setConfirmVisible(false);
    if (demoDataRef.current || isOffline || isLineLatched || parsedTrials < 1) {
      return;
    }

    const line = targetLine;
    const totalTrials = parsedTrials;
    const stepsTotal = totalTrials * 2;
    const sessionTag = Date.now().toString(36).slice(-7);

    abortRef.current = false;
    runningLineRef.current = line;
    setIsRunning(true);
    setStopping(false);
    setRows([]);
    setLastExport(null);
    setNotice(null);
    setCompletedCommands(0);
    setTotalCommands(stepsTotal);
    setProgressLabel(`Starting ${totalTrials} trials on ${lineShortLabel}...`);

    if (Platform.OS !== "web") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }

    let endedWithOn = false;
    let overpowered = false;
    let fatalError: string | null = null;
    let completedCount = 0;

    try {
      for (let run = 1; run <= totalTrials; run += 1) {
        for (const targetOn of [false, true]) {
          if (abortRef.current || demoDataRef.current) break;

          if (isTargetLineLatched(relayStateRef.current, line)) {
            overpowered = true;
            fatalError = `${lineShortLabel} tripped due to overpower protection. Test aborted.`;
            break;
          }

          const cmdId = makeRelayCmdId(sessionTag, run, targetOn);
          const scenario = formatScenario(line, targetOn);
          setProgressLabel(`Run ${run} / ${totalTrials} — ${targetOn ? "ON" : "OFF"}`);

          const confirmPromise = waitForRelayConfirmation(cmdId, CONFIRM_TIMEOUT_MS);
          const commandAt = Date.now();

          try {
            await sendRelayCommand(targetOn, line, cmdId);
            const confirmed = await confirmPromise;
            const responseAt = confirmed.receivedAt ?? Date.now();
            const appRoundTripMs = Math.max(0, responseAt - commandAt);
            let deviceProcessingMs: number | null =
              typeof confirmed.rxMs === "number" &&
              typeof confirmed.appliedMs === "number" &&
              confirmed.appliedMs >= confirmed.rxMs
                ? confirmed.appliedMs - confirmed.rxMs
                : null;

            endedWithOn = targetOn;

            // Fetch backend round-trip timing (may already be matched, or need a short retry)
            let backendRoundTripMs: number | null = null;
            for (let attempt = 0; attempt < 3; attempt += 1) {
              if (abortRef.current) break;
              try {
                const timing = await getRelayTiming(cmdId);
                if (timing.status === "matched") {
                  backendRoundTripMs = timing.backendRoundTripMs;
                  if (deviceProcessingMs === null && timing.deviceProcessingMs !== null) {
                    deviceProcessingMs = timing.deviceProcessingMs;
                  }
                  break;
                }
              } catch {
                // Non-fatal: app round-trip is still valid if backend lookup fails
                break;
              }
              await sleepCancellable(150);
            }

            const row: RelayTimingTrialRow = {
              id: cmdId,
              scenario,
              run,
              line,
              targetOn,
              commandAt,
              responseAt,
              appRoundTripMs,
              backendRoundTripMs,
              deviceProcessingMs,
              status: "ok",
            };
            setRows((prev) => [...prev, row]);
          } catch (err) {
            void confirmPromise.catch(() => {});
            const message = err instanceof Error ? err.message : "Relay command failed";

            if (abortRef.current) {
              break;
            }

            const isTimeout = message.toLowerCase().includes("timed out");
            const row: RelayTimingTrialRow = {
              id: cmdId,
              scenario,
              run,
              line,
              targetOn,
              commandAt,
              responseAt: null,
              appRoundTripMs: null,
              backendRoundTripMs: null,
              deviceProcessingMs: null,
              status: isTimeout ? "timeout" : "error",
              errorMessage: message,
            };
            setRows((prev) => [...prev, row]);

            if (!isTimeout) {
              fatalError = message;
              break;
            }
          }

          completedCount += 1;
          setCompletedCommands(completedCount);

          if (abortRef.current || fatalError || overpowered) break;

          const isLastStep = run === totalTrials && targetOn === true;
          if (!isLastStep && gapMs > 0) {
            setProgressLabel(`Waiting ${(gapMs / 1000).toFixed(1)} s before next step...`);
            await sleepCancellable(gapMs);
          }
        }

        if (abortRef.current || fatalError || overpowered || demoDataRef.current) break;
      }
    } finally {
      const wasAborted = abortRef.current;
      runningLineRef.current = null;

      // Always restore the target line ON on stop, error, or incomplete cycle
      // unless demo mode became active or overpower latched the line.
      if (
        !demoDataRef.current &&
        !overpowered &&
        !isTargetLineLatched(relayStateRef.current, line) &&
        (!endedWithOn || wasAborted || fatalError !== null)
      ) {
        setProgressLabel(`Restoring ${lineShortLabel} ON...`);
        try {
          await sendRelayCommand(true, line);
        } catch (restoreErr) {
          const restoreMsg =
            restoreErr instanceof Error ? restoreErr.message : "Failed to restore line ON.";
          setNotice({
            kind: "error",
            text: `Test ended, but restoring ${lineShortLabel} ON failed: ${restoreMsg}`,
          });
        }
      }

      setIsRunning(false);
      setStopping(false);
      setProgressLabel(null);

      if (fatalError) {
        setNotice({ kind: "error", text: fatalError });
      } else if (wasAborted) {
        setNotice({
          kind: "warn",
          text: `Test stopped early. ${lineShortLabel} restored ON.`,
        });
      } else if (!demoDataRef.current) {
        setNotice({
          kind: "info",
          text: `Completed ${totalTrials} trials (${stepsTotal} commands). ${lineShortLabel} is ON.`,
        });
      }
    }
  }, [
    gapMs,
    isLineLatched,
    isOffline,
    lineShortLabel,
    parsedTrials,
    sleepCancellable,
    targetLine,
    waitForRelayConfirmation,
  ]);

  const handleExportCsv = async () => {
    if (rows.length === 0 || isRunning) return;
    setExporting(true);
    try {
      const csv = buildTable425Csv(rows);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const filename = `voltwise_relay_timing_${targetLine}_${stamp}.csv`;
      const result = await saveExport(filename, csv, "csv");
      setLastExport(result);
      setNotice({
        kind: "info",
        text:
          result.outcome === "downloaded"
            ? `Downloaded ${result.filename}.`
            : `Exported ${result.filename}.`,
      });
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to export CSV.",
      });
    } finally {
      setExporting(false);
    }
  };

  const appStats = useMemo(
    () =>
      computeTimingStats(
        rows.map((r) => r.appRoundTripMs).filter((v): v is number => v !== null)
      ),
    [rows]
  );
  const backendStats = useMemo(
    () =>
      computeTimingStats(
        rows.map((r) => r.backendRoundTripMs).filter((v): v is number => v !== null)
      ),
    [rows]
  );
  const deviceStats = useMemo(
    () =>
      computeTimingStats(
        rows.map((r) => r.deviceProcessingMs).filter((v): v is number => v !== null)
      ),
    [rows]
  );

  const progressRatio = totalCommands > 0 ? Math.min(1, completedCommands / totalCommands) : 0;

  return (
    <ScreenContainer edges={["bottom"]}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {/* Disabled / Safety Banners */}
        {demoData && (
          <View style={[styles.banner, { backgroundColor: colors.yellow + "18", borderColor: colors.yellow + "55" }]}>
            <ShieldAlert size={18} color={colors.yellow} />
            <View style={styles.bannerBody}>
              <Text style={[styles.bannerTitle, { color: colors.yellow }]}>
                Sample Data Mode Active
              </Text>
              <Text style={styles.bannerText}>
                Relay Response Test is disabled while sample data is turned on. Turn off Sample Data from the flask button to test real hardware.
              </Text>
            </View>
          </View>
        )}

        {!demoData && isOffline && (
          <View style={[styles.banner, { backgroundColor: colors.red + "18", borderColor: colors.red + "55" }]}>
            <WifiOff size={18} color={colors.red} />
            <View style={styles.bannerBody}>
              <Text style={[styles.bannerTitle, { color: colors.red }]}>
                Device Offline ({health})
              </Text>
              <Text style={styles.bannerText}>
                Live telemetry and MQTT connection are required before running relay timing trials.
              </Text>
            </View>
          </View>
        )}

        {!demoData && !isOffline && isLineLatched && (
          <View style={[styles.banner, { backgroundColor: colors.red + "18", borderColor: colors.red + "55" }]}>
            <AlertTriangle size={18} color={colors.red} />
            <View style={styles.bannerBody}>
              <Text style={[styles.bannerTitle, { color: colors.red }]}>
                Overpower Protection Latched
              </Text>
              <Text style={styles.bannerText}>
                {lineShortLabel} is currently overpower-latched. Clear the overload condition and re-enable the line in Sensor & IoT before testing.
              </Text>
            </View>
          </View>
        )}

        {notice && (
          <View
            style={[
              styles.noticeCard,
              {
                borderColor:
                  notice.kind === "error"
                    ? colors.red + "55"
                    : notice.kind === "warn"
                      ? colors.yellow + "55"
                      : colors.accentBorder,
                backgroundColor:
                  notice.kind === "error"
                    ? colors.red + "14"
                    : notice.kind === "warn"
                      ? colors.yellow + "14"
                      : colors.accentSoft,
              },
            ]}
          >
            <Info
              size={17}
              color={
                notice.kind === "error"
                  ? colors.red
                  : notice.kind === "warn"
                    ? colors.yellow
                    : colors.accent
              }
            />
            <Text style={styles.noticeText}>{notice.text}</Text>
          </View>
        )}

        {/* Configuration Card */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <View style={styles.sectionTitleWrap}>
              <Timer size={18} color={colors.accent} />
              <Text style={styles.sectionTitle}>Test Configuration</Text>
            </View>
            <Text style={styles.sectionMeta}>Table 4.25</Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.fieldLabel}>Target Line (single channel only)</Text>
            <View style={styles.lineRow}>
              {LINE_OPTIONS.map((opt) => {
                const selected = targetLine === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    style={[
                      styles.lineOption,
                      selected && styles.lineOptionActive,
                      (isRunning || demoData) && styles.disabledControl,
                    ]}
                    onPress={() => setTargetLine(opt.id)}
                    disabled={isRunning || demoData}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                  >
                    <Text
                      style={[
                        styles.lineOptionTitle,
                        selected && { color: colors.accent },
                      ]}
                    >
                      {opt.title}
                    </Text>
                    <Text style={styles.lineOptionSub}>{opt.subtitle}</Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.fieldLabel, { marginTop: 16 }]}>
              Number of Trials (each trial = 1 OFF + 1 ON)
            </Text>
            <View style={styles.chipRow}>
              {TRIAL_PRESETS.map((preset) => {
                const active = parsedTrials === preset;
                return (
                  <Pressable
                    key={preset}
                    style={[
                      styles.chip,
                      active && styles.chipActive,
                      (isRunning || demoData) && styles.disabledControl,
                    ]}
                    onPress={() => setTrialsInput(String(preset))}
                    disabled={isRunning || demoData}
                  >
                    <Text style={[styles.chipText, active && styles.chipTextActive]}>
                      {preset}
                    </Text>
                  </Pressable>
                );
              })}
              <TextInput
                style={[styles.trialsInput, (isRunning || demoData) && styles.disabledControl]}
                value={trialsInput}
                onChangeText={(text) => setTrialsInput(text.replace(/[^0-9]/g, ""))}
                keyboardType="number-pad"
                maxLength={3}
                editable={!isRunning && !demoData}
                placeholder="N"
                placeholderTextColor={colors.sub}
                accessibilityLabel="Number of trials"
              />
            </View>

            <Text style={[styles.fieldLabel, { marginTop: 16 }]}>Inter-command Gap</Text>
            <View style={styles.chipRow}>
              {GAP_PRESETS.map((opt) => {
                const active = gapMs === opt.ms;
                return (
                  <Pressable
                    key={opt.ms}
                    style={[
                      styles.chip,
                      active && styles.chipActive,
                      (isRunning || demoData) && styles.disabledControl,
                    ]}
                    onPress={() => setGapMs(opt.ms)}
                    disabled={isRunning || demoData}
                  >
                    <Text style={[styles.chipText, active && styles.chipTextActive]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Primary Action Button */}
            <View style={styles.actionRow}>
              {!isRunning ? (
                <Pressable
                  style={[
                    styles.primaryButton,
                    { backgroundColor: canStart ? colors.accent : colors.inactive },
                  ]}
                  onPress={handlePressStart}
                  disabled={!canStart}
                  accessibilityRole="button"
                >
                  <Play size={16} color={colors.bg} />
                  <Text style={styles.primaryButtonText}>
                    Start {parsedTrials > 0 ? `${parsedTrials}-Trial ` : ""}Test
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  style={[
                    styles.primaryButton,
                    { backgroundColor: colors.red, opacity: stopping ? 0.7 : 1 },
                  ]}
                  onPress={handleStop}
                  disabled={stopping}
                  accessibilityRole="button"
                >
                  {stopping ? (
                    <ActivityIndicator size="small" color={colors.white} />
                  ) : (
                    <Square size={16} color={colors.white} />
                  )}
                  <Text style={[styles.primaryButtonText, { color: colors.white }]}>
                    {stopping ? "Stopping & Restoring ON..." : "Stop Test"}
                  </Text>
                </Pressable>
              )}
            </View>

            {isRunning && (
              <View style={styles.progressWrap}>
                <View style={styles.progressTrack}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${Math.round(progressRatio * 100)}%` },
                    ]}
                  />
                </View>
                <Text style={styles.progressText}>
                  {progressLabel} ({completedCommands}/{totalCommands})
                </Text>
              </View>
            )}
          </View>
        </View>

        {/* Timing Legend */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <View style={styles.sectionTitleWrap}>
              <Activity size={18} color={colors.accent} />
              <Text style={styles.sectionTitle}>How to Read the Timings</Text>
            </View>
          </View>
          <View style={styles.card}>
            <Text style={styles.legendItem}>
              <Text style={styles.legendBold}>App Round Trip: </Text>
              Command request to MQTT confirmation in the app (Table 4.25 Response Time).
            </Text>
            <Text style={styles.legendItem}>
              <Text style={styles.legendBold}>Backend Round Trip: </Text>
              Server publish to broker receipt (network + ESP32).
            </Text>
            <Text style={styles.legendItem}>
              <Text style={styles.legendBold}>Device Processing: </Text>
              ESP32 callback-to-pin-write duration (appliedMs - rxMs).
            </Text>
            <Text style={styles.legendNote}>
              Note: Relay contact mechanical operate time (~10–20 ms per datasheet) is not included in any of these measurements.
            </Text>
          </View>
        </View>

        {/* Summary Statistics */}
        {rows.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={styles.sectionTitle}>Summary Statistics</Text>
              <Pressable
                style={[
                  styles.exportButton,
                  (isRunning || exporting) && styles.disabledControl,
                ]}
                onPress={handleExportCsv}
                disabled={isRunning || exporting}
              >
                {exporting ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Download size={15} color={colors.accent} />
                )}
                <Text style={styles.exportButtonText}>Export CSV</Text>
              </Pressable>
            </View>

            <View style={styles.card}>
              <StatRow label="App Round Trip (Table 4.25)" stats={appStats} styles={styles} accentColor={colors.accent} />
              <View style={styles.statDivider} />
              <StatRow label="Backend Round Trip" stats={backendStats} styles={styles} accentColor={colors.text} />
              <View style={styles.statDivider} />
              <StatRow label="Device Processing (ESP32)" stats={deviceStats} styles={styles} accentColor={colors.green} />
              {lastExport && (
                <Text style={styles.exportCaption}>
                  Saved: {lastExport.filename} ({lastExport.bytes} bytes)
                </Text>
              )}
            </View>
          </View>
        )}

        {/* Live Trial Results */}
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Live Trial Results ({rows.length})</Text>
          </View>

          {rows.length === 0 ? (
            <View style={styles.card}>
              <Text style={styles.emptyText}>
                No trial data yet. Configure a line and press Start to record Table 4.25 measurements.
              </Text>
            </View>
          ) : (
            <View style={styles.card}>
              {[...rows].reverse().map((row, idx) => (
                <View
                  key={row.id}
                  style={[styles.trialRow, idx > 0 && styles.trialRowDivider]}
                >
                  <View style={styles.trialTop}>
                    <View style={styles.trialTitleRow}>
                      {row.status === "ok" ? (
                        <CheckCircle2 size={15} color={colors.green} />
                      ) : (
                        <XCircle size={15} color={colors.red} />
                      )}
                      <Text style={styles.trialScenario}>
                        #{row.run} · {row.scenario}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.trialMainMs,
                        { color: row.status === "ok" ? colors.accent : colors.red },
                      ]}
                    >
                      {row.status === "ok" ? formatMs(row.appRoundTripMs) : row.status.toUpperCase()}
                    </Text>
                  </View>

                  <Text style={styles.trialTimestamp}>
                    Cmd: {formatLocalTimestamp(row.commandAt)}
                  </Text>
                  <Text style={styles.trialTimestamp}>
                    Res: {row.responseAt !== null ? formatLocalTimestamp(row.responseAt) : "—"}
                  </Text>

                  <View style={styles.trialSubMetrics}>
                    <Text style={styles.trialSubMetric}>
                      Backend: {formatMs(row.backendRoundTripMs)}
                    </Text>
                    <Text style={styles.trialSubMetric}>
                      ESP32: {formatMs(row.deviceProcessingMs)}
                    </Text>
                    <Text style={styles.trialSubMetric}>ID: {row.id}</Text>
                  </View>

                  {row.errorMessage && (
                    <Text style={styles.trialError}>{row.errorMessage}</Text>
                  )}
                </View>
              ))}
            </View>
          )}
        </View>

        <View style={{ height: 32 }} />
      </ScrollView>

      <ConfirmModal
        visible={confirmVisible}
        title="Confirm Relay Switching Test"
        message={`This will switch the ${lineShortLabel} line OFF and ON ${parsedTrials} times; unplug sensitive loads.`}
        confirmText="Start Test"
        cancelText="Cancel"
        destructive
        iconNode={<AlertTriangle size={20} color={colors.red} />}
        onConfirm={() => void runTest()}
        onCancel={() => setConfirmVisible(false)}
      />
    </ScreenContainer>
  );
}

function StatRow({
  label,
  stats,
  styles,
  accentColor,
}: {
  label: string;
  stats: ReturnType<typeof computeTimingStats>;
  styles: ReturnType<typeof createStyles>;
  accentColor: string;
}) {
  return (
    <View style={styles.statBlock}>
      <Text style={[styles.statLabel, { color: accentColor }]}>{label}</Text>
      {stats ? (
        <View style={styles.statGrid}>
          <Text style={styles.statCell}>Mean: {Math.round(stats.mean)} ms</Text>
          <Text style={styles.statCell}>Med: {Math.round(stats.median)} ms</Text>
          <Text style={styles.statCell}>Min: {Math.round(stats.min)} ms</Text>
          <Text style={styles.statCell}>Max: {Math.round(stats.max)} ms</Text>
          <Text style={styles.statCell}>P95: {Math.round(stats.p95)} ms</Text>
        </View>
      ) : (
        <Text style={styles.statEmpty}>Pending / unavailable</Text>
      )}
    </View>
  );
}

function createStyles(colors: ThemeColors, fontScale: number) {
  return StyleSheet.create({
    scroll: {
      paddingHorizontal: 20,
      paddingTop: 16,
    },
    banner: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      padding: 14,
      borderRadius: 12,
      borderWidth: 1,
      marginBottom: 14,
    },
    bannerBody: {
      flex: 1,
    },
    bannerTitle: {
      fontSize: 14 * fontScale,
      fontWeight: "700",
      marginBottom: 2,
    },
    bannerText: {
      color: colors.text,
      fontSize: 12.5 * fontScale,
      lineHeight: 18 * fontScale,
    },
    noticeCard: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      padding: 12,
      borderRadius: 12,
      borderWidth: 1,
      marginBottom: 14,
    },
    noticeText: {
      flex: 1,
      color: colors.text,
      fontSize: 13 * fontScale,
      lineHeight: 18 * fontScale,
    },
    section: {
      marginBottom: 20,
    },
    sectionHeaderRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 8,
    },
    sectionTitleWrap: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    sectionTitle: {
      color: colors.text,
      fontSize: 15.5 * fontScale,
      fontWeight: "700",
    },
    sectionMeta: {
      color: colors.sub,
      fontSize: 12 * fontScale,
      fontWeight: "600",
    },
    card: {
      backgroundColor: colors.card,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      padding: 16,
    },
    fieldLabel: {
      color: colors.sub,
      fontSize: 12.5 * fontScale,
      fontWeight: "600",
      marginBottom: 8,
    },
    lineRow: {
      flexDirection: "row",
      gap: 10,
    },
    lineOption: {
      flex: 1,
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      padding: 12,
    },
    lineOptionActive: {
      borderColor: colors.accent,
      backgroundColor: colors.accentSoft,
    },
    lineOptionTitle: {
      color: colors.text,
      fontSize: 13.5 * fontScale,
      fontWeight: "700",
    },
    lineOptionSub: {
      color: colors.sub,
      fontSize: 12 * fontScale,
      marginTop: 2,
    },
    chipRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flexWrap: "wrap",
    },
    chip: {
      paddingHorizontal: 14,
      paddingVertical: 9,
      borderRadius: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    chipActive: {
      backgroundColor: colors.accentSoft,
      borderColor: colors.accent,
    },
    chipText: {
      color: colors.sub,
      fontSize: 13 * fontScale,
      fontWeight: "600",
    },
    chipTextActive: {
      color: colors.accent,
      fontWeight: "700",
    },
    trialsInput: {
      minWidth: 64,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      color: colors.text,
      fontSize: 13.5 * fontScale,
      fontWeight: "600",
      textAlign: "center",
    },
    disabledControl: {
      opacity: 0.5,
    },
    actionRow: {
      marginTop: 18,
    },
    primaryButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      height: 46,
      borderRadius: 12,
    },
    primaryButtonText: {
      color: colors.bg,
      fontSize: 14.5 * fontScale,
      fontWeight: "700",
    },
    progressWrap: {
      marginTop: 12,
    },
    progressTrack: {
      height: 6,
      borderRadius: 3,
      backgroundColor: colors.surface,
      overflow: "hidden",
    },
    progressFill: {
      height: "100%",
      backgroundColor: colors.accent,
    },
    progressText: {
      color: colors.sub,
      fontSize: 12 * fontScale,
      marginTop: 6,
    },
    legendItem: {
      color: colors.text,
      fontSize: 12.5 * fontScale,
      lineHeight: 18 * fontScale,
      marginBottom: 4,
    },
    legendBold: {
      fontWeight: "700",
    },
    legendNote: {
      color: colors.sub,
      fontSize: 12 * fontScale,
      lineHeight: 17 * fontScale,
      marginTop: 4,
    },
    exportButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: colors.accentSoft,
      borderWidth: 1,
      borderColor: colors.accentBorder,
    },
    exportButtonText: {
      color: colors.accent,
      fontSize: 12.5 * fontScale,
      fontWeight: "700",
    },
    exportCaption: {
      color: colors.sub,
      fontSize: 11.5 * fontScale,
      marginTop: 10,
    },
    statBlock: {
      paddingVertical: 4,
    },
    statDivider: {
      height: 1,
      backgroundColor: colors.border,
      marginVertical: 10,
    },
    statLabel: {
      fontSize: 13 * fontScale,
      fontWeight: "700",
      marginBottom: 4,
    },
    statGrid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 12,
    },
    statCell: {
      color: colors.text,
      fontSize: 12.5 * fontScale,
      fontWeight: "500",
    },
    statEmpty: {
      color: colors.sub,
      fontSize: 12 * fontScale,
    },
    emptyText: {
      color: colors.sub,
      fontSize: 13 * fontScale,
      lineHeight: 19 * fontScale,
    },
    trialRow: {
      paddingVertical: 10,
    },
    trialRowDivider: {
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    trialTop: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginBottom: 4,
    },
    trialTitleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    trialScenario: {
      color: colors.text,
      fontSize: 13.5 * fontScale,
      fontWeight: "600",
    },
    trialMainMs: {
      fontSize: 13.5 * fontScale,
      fontWeight: "700",
    },
    trialTimestamp: {
      color: colors.sub,
      fontSize: 11.5 * fontScale,
      fontVariant: ["tabular-nums"],
    },
    trialSubMetrics: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 12,
      marginTop: 4,
    },
    trialSubMetric: {
      color: colors.sub,
      fontSize: 11.5 * fontScale,
    },
    trialError: {
      color: colors.red,
      fontSize: 11.5 * fontScale,
      marginTop: 4,
    },
  });
}
