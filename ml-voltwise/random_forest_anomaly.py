"""
VoltWise Supervised Random Forest Anomaly Classifier & Head-to-Head Benchmark
against the existing Unsupervised K-Means Distance-Threshold Anomaly Detector.

Implements the exact 8-feature specification:
  1. voltage         (V, Volts RMS)
  2. current         (I, Amps RMS)
  3. power           (P, Watts)
  4. power_factor    (PF, 0.0 to 1.0)
  5. frequency       (f, Hz)
  6. delta_power     (Delta P = P_t - P_{t-1})
  7. delta_current   (Delta I = I_t - I_{t-1})
  8. apparent_power  (S = V * I, VA)

Enforces strict chronological block-based 70% Train / 15% Validation / 15% Test
splitting per recording session (with a temporal guard gap between blocks) so
consecutive time-series rows never leak across splits.
"""

from __future__ import annotations

import argparse
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import (
    accuracy_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)

from feature_engineering import COLUMN_MAPPINGS, FEATURE_COLUMNS, clean_raw_data
from nilm_disaggregator import normalize_appliance_name

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_RAW_DIR = BASE_DIR / "data" / "raw"
DEFAULT_RF_MODEL_PATH = BASE_DIR / "artifacts" / "random_forest_anomaly.joblib"
DEFAULT_KMEANS_MODEL_PATH = BASE_DIR / "artifacts" / "kmeans_pipeline.joblib"
DEFAULT_COMPARISON_PATH = BASE_DIR / "artifacts" / "anomaly_model_comparison.json"
DEFAULT_GRAPH_PATH = BASE_DIR / "artifacts" / "graphs" / "rf_vs_kmeans_comparison.png"
DEFAULT_RF_METRICS_DIR = BASE_DIR / "artifacts" / "graphs" / "rf_metrics_graph"

RF_FEATURE_COLUMNS: List[str] = [
    "voltage",
    "current",
    "power",
    "power_factor",
    "frequency",
    "delta_power",
    "delta_current",
    "apparent_power",
]

ANOMALY_SUBTYPES: List[str] = [
    "normal",
    "overcurrent_overload",
    "voltage_sag",
    "voltage_swell",
    "rogue_load",
]

# Electrical thresholds aligned with Philippine residential 220-230V/60Hz grid
# and VoltWise prototype safety limits (Low-Load 10A / High-Load 30A).
VOLTAGE_SAG_THRESHOLD = 200.0
VOLTAGE_SWELL_THRESHOLD = 246.0
OVERLOAD_POWER_THRESHOLD = 2500.0
OVERLOAD_CURRENT_THRESHOLD = 11.5
TRIP_CONFIDENCE_THRESHOLD = 0.85


def extract_rf_features(df: pd.DataFrame) -> pd.DataFrame:
    """Computes the exact 8 Random Forest features from raw/cleaned telemetry."""
    out = pd.DataFrame(index=df.index)
    out["voltage"] = pd.to_numeric(df["voltage"], errors="coerce").fillna(230.0)
    out["current"] = pd.to_numeric(df["current"], errors="coerce").fillna(0.0)
    out["power"] = pd.to_numeric(df["power"], errors="coerce").fillna(0.0)
    out["power_factor"] = pd.to_numeric(df["power_factor"], errors="coerce").fillna(0.9).clip(0.0, 1.0)
    out["frequency"] = pd.to_numeric(df["frequency"], errors="coerce").fillna(60.0)
    out["delta_power"] = out["power"].diff().fillna(0.0)
    out["delta_current"] = out["current"].diff().fillna(0.0)
    out["apparent_power"] = out["voltage"] * out["current"]
    return out[RF_FEATURE_COLUMNS]


def build_rf_single_row(
    voltage: float,
    current: float,
    power: float,
    power_factor: float,
    frequency: float = 60.0,
    prev_power: Optional[float] = None,
    prev_current: Optional[float] = None,
) -> pd.DataFrame:
    """Builds a single-row 8-feature DataFrame for real-time inference."""
    dp = 0.0 if prev_power is None else (power - prev_power)
    di = 0.0 if prev_current is None else (current - prev_current)
    row = {
        "voltage": float(voltage),
        "current": float(current),
        "power": float(power),
        "power_factor": float(max(0.0, min(1.0, power_factor))),
        "frequency": float(frequency),
        "delta_power": float(dp),
        "delta_current": float(di),
        "apparent_power": float(voltage * current),
    }
    return pd.DataFrame([row])[RF_FEATURE_COLUMNS]


def infer_anomaly_subtype(row: Dict[str, float], is_anomaly: bool) -> str:
    """Maps a flagged reading to its human-readable electrical fault subtype."""
    if not is_anomaly:
        return "normal"
    v = row.get("voltage", 230.0)
    i = row.get("current", 0.0)
    p = row.get("power", 0.0)
    if p >= OVERLOAD_POWER_THRESHOLD or i >= OVERLOAD_CURRENT_THRESHOLD:
        return "overcurrent_overload"
    if v < VOLTAGE_SAG_THRESHOLD:
        return "voltage_sag"
    if v > VOLTAGE_SWELL_THRESHOLD:
        return "voltage_swell"
    return "rogue_load"


def load_chronological_splits(
    raw_dir: Path = DEFAULT_RAW_DIR,
    train_ratio: float = 0.70,
    val_ratio: float = 0.15,
    guard_rows: int = 5,
) -> Tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """
    Loads all raw CSV recording sessions and partitions EACH session chronologically
    into 70% Train / 15% Validation / 15% Test with a guard gap between splits.
    This eliminates temporal autocorrelation leakage while ensuring every appliance
    is represented in all three splits.
    """
    csv_files = sorted(Path(raw_dir).glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"No CSV files found in {raw_dir}")

    train_parts: List[pd.DataFrame] = []
    val_parts: List[pd.DataFrame] = []
    test_parts: List[pd.DataFrame] = []

    for csv_path in csv_files:
        if csv_path.stat().st_size == 0:
            continue
        raw = pd.read_csv(csv_path)
        df = clean_raw_data(raw)
        if len(df) < 30:
            continue

        raw_app = str(raw["appliance"].dropna().iloc[0]) if "appliance" in raw.columns and len(raw["appliance"].dropna()) > 0 else csv_path.stem
        app_name = normalize_appliance_name(raw_app)
        df["appliance_norm"] = app_name
        df["session_id"] = csv_path.stem

        # Compute temporal deltas strictly inside the session before splitting
        feats = extract_rf_features(df)
        for col in RF_FEATURE_COLUMNS:
            df[col] = feats[col].values

        n = len(df)
        t_end = int(n * train_ratio)
        v_start = min(n, t_end + guard_rows)
        v_end = int(n * (train_ratio + val_ratio))
        te_start = min(n, v_end + guard_rows)

        if t_end > 5:
            train_parts.append(df.iloc[:t_end].copy())
        if v_end > v_start + 5:
            val_parts.append(df.iloc[v_start:v_end].copy())
        if n > te_start + 5:
            test_parts.append(df.iloc[te_start:].copy())

    train_df = pd.concat(train_parts, ignore_index=True)
    val_df = pd.concat(val_parts, ignore_index=True)
    test_df = pd.concat(test_parts, ignore_index=True)
    return train_df, val_df, test_df


def build_labeled_split(
    base_df: pd.DataFrame,
    seed: int,
    anomaly_ratio: float = 0.45,
) -> pd.DataFrame:
    """
    Constructs a realistic, physics-consistent labeled dataset for one split
    (Train, Validation, or Test independently) containing:
      - Label 0 (normal):
          * Real single-appliance normal readings (excluding >2500W extreme surges)
          * Normal multi-appliance additive combinations (e.g., AC + TV, Fridge + Rice Cooker)
      - Label 1 (abnormal) across the 4 specified fault subtypes:
          * overcurrent_overload  (sustained P in 2550–4800 W, I in 11.5–22 A)
          * voltage_sag           (brownout V in 165–198 V)
          * voltage_swell         (overvoltage V in 248–275 V)
          * rogue_load            (erratic unprofiled load: low PF 0.20–0.50, high dP/dI swings, or frequency drift)

    Also attaches approximate 30 s window-equivalent features so K-Means can be
    benchmarked on the exact same test scenarios.
    """
    rng = np.random.default_rng(seed)

    # Filter real normal readings (treat real voltage <= 245.5V and P < 2500W as normal baseline)
    normal_mask = (
        (base_df["voltage"] >= VOLTAGE_SAG_THRESHOLD)
        & (base_df["voltage"] <= 245.8)
        & (base_df["power"] < OVERLOAD_POWER_THRESHOLD)
        & (base_df["current"] < OVERLOAD_CURRENT_THRESHOLD)
    )
    real_normal = base_df.loc[normal_mask].copy().reset_index(drop=True)
    real_normal["label"] = 0
    real_normal["subtype"] = "normal"
    real_normal["is_synthetic"] = False
    real_normal["power_std_est"] = np.abs(real_normal["delta_power"]).clip(0.0, 80.0) * 0.5

    # Generate realistic normal multi-appliance combinations (Label 0) from real rows in THIS split
    n_combo = max(120, int(len(real_normal) * 0.12))
    idx_a = rng.integers(0, len(real_normal), size=n_combo)
    idx_b = rng.integers(0, len(real_normal), size=n_combo)
    combo_rows: List[Dict[str, Any]] = []
    for a, b in zip(idx_a, idx_b):
        ra = real_normal.iloc[a]
        rb = real_normal.iloc[b]
        p_sum = float(ra["power"] + rb["power"])
        if p_sum >= 2300.0 or p_sum < 10.0:
            continue
        v_val = float(0.5 * (ra["voltage"] + rb["voltage"]))
        i_sum = float(ra["current"] + rb["current"])
        s_val = v_val * i_sum
        pf_val = float(np.clip(p_sum / max(s_val, 1e-3), 0.55, 1.0))
        dp = float(rng.normal(0.0, max(1.0, 0.015 * p_sum)))
        di = dp / max(v_val, 1.0)
        combo_rows.append(
            {
                "voltage": v_val,
                "current": i_sum,
                "power": p_sum,
                "power_factor": pf_val,
                "frequency": float(ra["frequency"]),
                "delta_power": dp,
                "delta_current": di,
                "apparent_power": s_val,
                "power_std_est": abs(dp) * 0.6,
                "label": 0,
                "subtype": "normal",
                "is_synthetic": True,
                "appliance_norm": f"{ra['appliance_norm']} + {rb['appliance_norm']}",
            }
        )
    combo_df = pd.DataFrame(combo_rows)

    normal_all = pd.concat(
        [
            real_normal[RF_FEATURE_COLUMNS + ["power_std_est", "label", "subtype", "is_synthetic", "appliance_norm"]],
            combo_df[RF_FEATURE_COLUMNS + ["power_std_est", "label", "subtype", "is_synthetic", "appliance_norm"]],
        ],
        ignore_index=True,
    )

    # Number of abnormal samples per subtype (balanced across all 4 fault subtypes)
    total_abn = int(len(normal_all) * anomaly_ratio / (1.0 - anomaly_ratio))
    per_subtype = max(80, total_abn // 4)

    abn_rows: List[Dict[str, Any]] = []
    base_indices = rng.integers(0, len(real_normal), size=per_subtype * 4)

    # 1. Overcurrent / Overload (includes realistic borderline 2350-2600W + sustained heavy overloads)
    for idx in base_indices[:per_subtype]:
        r = real_normal.iloc[idx]
        v = float(rng.uniform(208.0, 234.0))
        p = float(rng.uniform(2350.0, 4800.0))
        pf = float(rng.uniform(0.75, 0.99))
        s = p / pf
        i = s / v
        dp = float(rng.normal(0.0, 55.0)) if rng.random() > 0.25 else float(rng.uniform(600.0, 2600.0))
        di = dp / v
        abn_rows.append(
            {
                "voltage": v * float(rng.normal(1.0, 0.008)),
                "current": i * float(rng.normal(1.0, 0.012)),
                "power": p * float(rng.normal(1.0, 0.012)),
                "power_factor": float(np.clip(pf + rng.normal(0.0, 0.015), 0.1, 1.0)),
                "frequency": float(rng.normal(60.0, 0.15)),
                "delta_power": dp,
                "delta_current": di,
                "apparent_power": s,
                "power_std_est": float(rng.uniform(25.0, 140.0)),
                "label": 1,
                "subtype": "overcurrent_overload",
                "is_synthetic": True,
                "appliance_norm": "Overload Fault",
            }
        )

    # 2. Voltage Sag / Undervoltage (< 200 V AC, with realistic ±1.5% PZEM measurement jitter near boundary)
    for idx in base_indices[per_subtype : 2 * per_subtype]:
        r = real_normal.iloc[idx]
        v = float(rng.uniform(168.0, 202.0))
        v_orig = max(float(r["voltage"]), 200.0)
        p = max(5.0, float(r["power"]) * float(rng.uniform(0.86, 1.06)))
        pf = float(np.clip(float(r["power_factor"]) * rng.uniform(0.84, 1.0), 0.35, 1.0))
        s = p / max(pf, 0.35)
        i = s / v
        dp = float(rng.normal(0.0, max(2.5, 0.045 * p)))
        di = float((v_orig / v - 1.0) * float(r["current"]) + dp / v)
        abn_rows.append(
            {
                "voltage": v * float(rng.normal(1.0, 0.010)),
                "current": i * float(rng.normal(1.0, 0.012)),
                "power": p * float(rng.normal(1.0, 0.012)),
                "power_factor": float(np.clip(pf + rng.normal(0.0, 0.015), 0.1, 1.0)),
                "frequency": float(rng.uniform(59.1, 60.2)),
                "delta_power": dp,
                "delta_current": di,
                "apparent_power": s,
                "power_std_est": float(rng.uniform(2.0, 25.0)),
                "label": 1,
                "subtype": "voltage_sag",
                "is_synthetic": True,
                "appliance_norm": str(r["appliance_norm"]),
            }
        )

    # 3. Voltage Swell / Overvoltage (> 245 V AC, with realistic near-boundary jitter overlapping high normal)
    for idx in base_indices[2 * per_subtype : 3 * per_subtype]:
        r = real_normal.iloc[idx]
        v = float(rng.uniform(244.0, 274.0))
        p = max(5.0, float(r["power"]) * float(rng.uniform(1.01, 1.18)))
        pf = float(np.clip(float(r["power_factor"]) * rng.uniform(0.90, 1.0), 0.45, 1.0))
        s = p / max(pf, 0.45)
        i = s / v
        dp = float(rng.normal(0.0, max(2.5, 0.045 * p)))
        di = dp / v
        abn_rows.append(
            {
                "voltage": v * float(rng.normal(1.0, 0.010)),
                "current": i * float(rng.normal(1.0, 0.012)),
                "power": p * float(rng.normal(1.0, 0.012)),
                "power_factor": float(np.clip(pf + rng.normal(0.0, 0.015), 0.1, 1.0)),
                "frequency": float(rng.uniform(59.7, 60.8)),
                "delta_power": dp,
                "delta_current": di,
                "apparent_power": s,
                "power_std_est": float(rng.uniform(2.0, 25.0)),
                "label": 1,
                "subtype": "voltage_swell",
                "is_synthetic": True,
                "appliance_norm": str(r["appliance_norm"]),
            }
        )

    # 4. Rogue / Malfunctioning Load (includes both obvious arcing/PF faults & subtle drifting loads)
    for idx in base_indices[3 * per_subtype : 4 * per_subtype]:
        r = real_normal.iloc[idx]
        mode = int(rng.integers(0, 3))
        v = float(rng.uniform(222.0, 242.0))
        if mode == 0:
            # Degraded PF / failing motor capacitor (borderline PF up to 0.58)
            p = float(rng.uniform(140.0, 1100.0))
            pf = float(rng.uniform(0.20, 0.58))
            freq = float(rng.normal(60.0, 0.18))
            dp = float(rng.choice([-1, 1]) * rng.uniform(45.0, 480.0))
            pstd = float(rng.uniform(50.0, 280.0))
        elif mode == 1:
            # Erratic load chattering / arcing / partial short
            p = float(rng.uniform(180.0, 1950.0))
            pf = float(rng.uniform(0.32, 0.78))
            freq = float(rng.normal(60.0, 0.25))
            dp = float(rng.choice([-1, 1]) * rng.uniform(120.0, 1300.0))
            pstd = float(rng.uniform(110.0, 500.0))
        else:
            # Grid frequency instability + abnormal load behavior
            p = float(rng.uniform(90.0, 1300.0))
            pf = float(rng.uniform(0.28, 0.68))
            freq = float(rng.choice([rng.uniform(56.8, 59.3), rng.uniform(60.7, 63.2)]))
            dp = float(rng.choice([-1, 1]) * rng.uniform(30.0, 360.0))
            pstd = float(rng.uniform(35.0, 220.0))
        s = p / max(pf, 0.15)
        i = s / v
        di = dp / max(v * max(pf, 0.2), 1.0)
        abn_rows.append(
            {
                "voltage": v * float(rng.normal(1.0, 0.008)),
                "current": i * float(rng.normal(1.0, 0.012)),
                "power": p * float(rng.normal(1.0, 0.012)),
                "power_factor": float(np.clip(pf + rng.normal(0.0, 0.015), 0.1, 1.0)),
                "frequency": freq,
                "delta_power": dp,
                "delta_current": di,
                "apparent_power": s,
                "power_std_est": pstd,
                "label": 1,
                "subtype": "rogue_load",
                "is_synthetic": True,
                "appliance_norm": "Rogue / Malfunctioning Load",
            }
        )

    abn_df = pd.DataFrame(abn_rows)
    combined = pd.concat([normal_all, abn_df], ignore_index=True)
    # Shuffle rows within THIS split only (splits remain strictly isolated)
    return combined.sample(frac=1.0, random_state=seed).reset_index(drop=True)


def evaluate_predictions(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    y_score: np.ndarray,
    subtypes: pd.Series,
) -> Dict[str, Any]:
    """Computes binary anomaly metrics + per-subtype recall + confusion matrix."""
    cm = confusion_matrix(y_true, y_pred, labels=[0, 1])
    tn, fp, fn, tp = [int(x) for x in cm.ravel()]
    fpr = fp / max(fp + tn, 1)

    subtype_recall: Dict[str, Dict[str, Any]] = {}
    for st in ANOMALY_SUBTYPES:
        mask = (subtypes == st).values
        n_st = int(mask.sum())
        if n_st == 0:
            continue
        if st == "normal":
            # Specificity / True Negative Rate on normal rows
            correct = int((y_pred[mask] == 0).sum())
            subtype_recall[st] = {
                "count": n_st,
                "correct": correct,
                "specificity": round(correct / n_st, 4),
                "false_positive_rate": round(1.0 - correct / n_st, 4),
            }
        else:
            detected = int((y_pred[mask] == 1).sum())
            subtype_recall[st] = {
                "count": n_st,
                "detected": detected,
                "recall": round(detected / n_st, 4),
            }

    return {
        "accuracy": round(float(accuracy_score(y_true, y_pred)), 4),
        "precision": round(float(precision_score(y_true, y_pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true, y_pred, zero_division=0)), 4),
        "f1_score": round(float(f1_score(y_true, y_pred, zero_division=0)), 4),
        "roc_auc": round(float(roc_auc_score(y_true, y_score)), 4),
        "false_positive_rate": round(float(fpr), 4),
        "confusion_matrix": {"tn": tn, "fp": fp, "fn": fn, "tp": tp},
        "per_subtype": subtype_recall,
    }


def evaluate_kmeans_on_test(
    test_df: pd.DataFrame,
    kmeans_model_path: Path = DEFAULT_KMEANS_MODEL_PATH,
) -> Dict[str, Any]:
    """
    Evaluates the existing trained K-Means Distance-Threshold Anomaly Detector
    on the EXACT same untouched test set for an apples-to-apples comparison.
    Maps each test row into the 10-feature schema expected by kmeans_pipeline.joblib.
    """
    artifact = joblib.load(kmeans_model_path)
    pipeline = artifact["pipeline"]
    threshold = float(artifact["distance_threshold"])

    # Map each test reading to its 30s-equivalent feature vector
    km_df = pd.DataFrame(
        {
            "voltage_mean": test_df["voltage"].values,
            "current_mean": test_df["current"].values,
            "current_max": (test_df["current"] + np.abs(test_df["delta_current"]) * 0.5).values,
            "power_mean": test_df["power"].values,
            "power_max": (test_df["power"] + test_df["power_std_est"]).values,
            "power_min": np.maximum(0.0, test_df["power"] - test_df["power_std_est"]).values,
            "power_std": test_df["power_std_est"].values,
            "energy_delta_wh": (test_df["power"].values * (30.0 / 3600.0)),
            "frequency_mean": test_df["frequency"].values,
            "power_factor_mean": test_df["power_factor"].values,
        }
    )[FEATURE_COLUMNS]

    t0 = time.perf_counter()
    dists = pipeline.transform(km_df).min(axis=1)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    y_true = test_df["label"].values
    y_pred = (dists > threshold).astype(int)

    metrics = evaluate_predictions(y_true, y_pred, dists, test_df["subtype"])
    metrics["threshold"] = round(threshold, 4)
    metrics["best_k"] = int(artifact.get("best_k", 2))
    metrics["batch_inference_ms"] = round(elapsed_ms, 2)
    metrics["ms_per_sample"] = round(elapsed_ms / max(len(test_df), 1), 4)
    return metrics


def _import_pyplot():
    """Lazily imports matplotlib pyplot for headless environments where matplotlib is optional."""
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        return plt
    except ImportError:
        return None


def _draw_overall_performance(
    ax: Any,
    comparison: Dict[str, Any],
    fmt: str = "{:.1f}%",
) -> None:
    """Draws grouped bar chart for Accuracy, Precision, Recall, F1-Score, and ROC-AUC."""
    rf50 = comparison["models"]["random_forest_050"]
    rf85 = comparison["models"]["random_forest_085"]
    km = comparison["models"]["kmeans_distance"]

    metric_names = ["Accuracy", "Precision", "Recall", "F1-Score", "ROC-AUC"]
    metric_keys = ["accuracy", "precision", "recall", "f1_score", "roc_auc"]
    x = np.arange(len(metric_names))
    w = 0.25

    v_rf50 = [rf50[k] * 100 for k in metric_keys]
    v_rf85 = [rf85[k] * 100 for k in metric_keys]
    v_km = [km[k] * 100 for k in metric_keys]

    b1 = ax.bar(x - w, v_rf50, width=w, label="Random Forest (p >= 0.50)", color="#1D4ED8")
    b2 = ax.bar(x, v_rf85, width=w, label="Random Forest (p >= 0.85)", color="#059669")
    b3 = ax.bar(x + w, v_km, width=w, label=f"K-Means Distance (d > {km['threshold']:.2f})", color="#D97706")

    for bars in (b1, b2, b3):
        for bar in bars:
            h = bar.get_height()
            ax.text(
                bar.get_x() + bar.get_width() / 2,
                h + 0.25,
                fmt.format(h),
                ha="center",
                va="bottom",
                fontsize=7.2,
                fontweight="bold",
                rotation=90,
            )

    ax.set_title("Overall Anomaly Detection Performance", fontsize=11, fontweight="bold", pad=10)
    ax.set_xticks(x)
    ax.set_xticklabels(metric_names, fontsize=9.2)
    ax.set_ylim(88, 104.2)
    ax.set_ylabel("Score (%) — Zoomed 88–100%", fontsize=9.2)
    ax.grid(axis="y", linestyle="--", alpha=0.35)
    ax.legend(fontsize=8.0, loc="lower right", frameon=True, framealpha=0.92)


def _draw_condition_detection(
    ax: Any,
    comparison: Dict[str, Any],
    fmt: str = "{:.1f}%",
) -> None:
    """Draws grouped bar chart for Normal Specificity and per-fault subtype Recall."""
    rf50 = comparison["models"]["random_forest_050"]
    rf85 = comparison["models"]["random_forest_085"]
    km = comparison["models"]["kmeans_distance"]

    sub_labels = ["Normal\n(Specificity)", "Overload\n(Recall)", "Voltage Sag\n(Recall)", "Voltage Swell\n(Recall)", "Rogue Load\n(Recall)"]
    sub_keys = ["normal", "overcurrent_overload", "voltage_sag", "voltage_swell", "rogue_load"]

    def get_sub(m: Dict[str, Any], k: str) -> float:
        d = m["per_subtype"].get(k, {})
        return (d.get("specificity", 0.0) if k == "normal" else d.get("recall", 0.0)) * 100

    s_rf50 = [get_sub(rf50, k) for k in sub_keys]
    s_rf85 = [get_sub(rf85, k) for k in sub_keys]
    s_km = [get_sub(km, k) for k in sub_keys]

    x2 = np.arange(len(sub_labels))
    w = 0.25
    b1 = ax.bar(x2 - w, s_rf50, width=w, label="RF (p >= 0.50)", color="#1D4ED8")
    b2 = ax.bar(x2, s_rf85, width=w, label="RF (p >= 0.85)", color="#059669")
    b3 = ax.bar(x2 + w, s_km, width=w, label=f"K-Means (d > {km['threshold']:.2f})", color="#D97706")

    for bars in (b1, b2, b3):
        for bar in bars:
            h = bar.get_height()
            ax.text(
                bar.get_x() + bar.get_width() / 2,
                h + 0.25,
                fmt.format(h),
                ha="center",
                va="bottom",
                fontsize=7.2,
                fontweight="bold",
                rotation=90,
            )

    ax.set_title("Detection Rate by Electrical Condition", fontsize=11, fontweight="bold", pad=10)
    ax.set_xticks(x2)
    ax.set_xticklabels(sub_labels, fontsize=8.5)
    ax.set_ylim(88, 104.2)
    ax.set_ylabel("Rate (%) — Zoomed 88–100%", fontsize=9.2)
    ax.grid(axis="y", linestyle="--", alpha=0.35)
    ax.legend(fontsize=8.0, loc="lower right", frameon=True, framealpha=0.92)


def _draw_feature_importance(ax: Any, comparison: Dict[str, Any]) -> None:
    """Draws horizontal bar chart of Random Forest feature importances."""
    fi = comparison["random_forest_feature_importance"]
    sorted_fi = sorted(fi.items(), key=lambda kv: kv[1])
    names = [k for k, _ in sorted_fi]
    vals = [v * 100 for _, v in sorted_fi]
    bars = ax.barh(names, vals, color="#4338CA", height=0.62)
    for bar, val in zip(bars, vals):
        ax.text(val + 0.6, bar.get_y() + bar.get_height() / 2, f"{val:.1f}%", va="center", fontsize=8.4, fontweight="bold")
    ax.set_title("Random Forest Feature Importance (8 Features)", fontsize=11, fontweight="bold", pad=10)
    ax.set_xlabel("Relative Importance (%)", fontsize=9.5)
    ax.set_xlim(0, max(vals) + 10)
    ax.grid(axis="x", linestyle="--", alpha=0.35)


def plot_comparison(
    comparison: Dict[str, Any],
    graph_path: Path = DEFAULT_GRAPH_PATH,
) -> Optional[Path]:
    """Generates a publication-ready 3-panel comparison chart: RF vs. K-Means."""
    plt = _import_pyplot()
    if plt is None:
        print("[RF] Skipping comparison plot (matplotlib not installed).")
        return None

    graph_path.parent.mkdir(parents=True, exist_ok=True)
    fig, axes = plt.subplots(1, 3, figsize=(17, 5.4), dpi=180)
    fig.patch.set_facecolor("#FFFFFF")

    _draw_overall_performance(axes[0], comparison, fmt="{:.1f}%")
    _draw_condition_detection(axes[1], comparison, fmt="{:.1f}%")
    _draw_feature_importance(axes[2], comparison)

    fig.suptitle(
        "VoltWise Anomaly Detection Benchmark: Supervised Random Forest vs. Unsupervised K-Means Distance",
        fontsize=13,
        fontweight="bold",
        y=0.99,
    )
    plt.tight_layout(rect=[0, 0, 1, 0.94])
    fig.savefig(graph_path, dpi=180, bbox_inches="tight")
    plt.close(fig)
    return graph_path


def plot_individual_rf_metrics(
    comparison: Dict[str, Any],
    out_dir: Path = DEFAULT_RF_METRICS_DIR,
) -> List[Path]:
    """Generates 5 standalone high-resolution (300 DPI) Random Forest evaluation charts."""
    plt = _import_pyplot()
    if plt is None:
        print("[RF] Skipping standalone RF metric plots (matplotlib not installed).")
        return []

    out_dir.mkdir(parents=True, exist_ok=True)
    generated: List[Path] = []

    ds = comparison["dataset_sizes"]
    tc = ds["test_class_counts"]
    sc = ds["test_subtype_counts"]
    rf_cfg = comparison["random_forest_config"]
    bp = rf_cfg["best_params"]
    rf50 = comparison["models"]["random_forest_050"]
    rf85 = comparison["models"]["random_forest_085"]
    km = comparison["models"]["kmeans_distance"]

    # 1. Overall Classification Performance
    fig, ax = plt.subplots(figsize=(9.5, 6.2), dpi=300)
    fig.patch.set_facecolor("#FFFFFF")
    _draw_overall_performance(ax, comparison, fmt="{:.2f}%")
    ax.set_title("")
    fig.suptitle("VoltWise Anomaly Detection — Overall Classification Performance", fontsize=13.5, fontweight="bold", y=0.97)
    fig.text(
        0.5,
        0.915,
        f"Chronological Test Split (N = {ds['test']:,}: {tc['normal']:,} Normal, {tc['abnormal']:,} Abnormal)",
        ha="center",
        fontsize=9.8,
        color="#334155",
    )
    plt.tight_layout(rect=[0, 0, 1, 0.89])
    p1 = out_dir / "rf_1_overall_performance.png"
    fig.savefig(p1, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(p1)

    # 2. Detection Rate by Electrical Condition
    fig, ax = plt.subplots(figsize=(10, 6.2), dpi=300)
    fig.patch.set_facecolor("#FFFFFF")
    _draw_condition_detection(ax, comparison, fmt="{:.2f}%")
    ax.set_title("")
    fig.suptitle("VoltWise Anomaly Detection — Detection Rate by Electrical Condition", fontsize=13.5, fontweight="bold", y=0.97)
    fig.text(
        0.5,
        0.915,
        f"Test Subtypes: Normal ({sc['normal']:,}) | Overload ({sc['overcurrent_overload']:,}) | "
        f"Voltage Sag ({sc['voltage_sag']:,}) | Voltage Swell ({sc['voltage_swell']:,}) | Rogue Load ({sc['rogue_load']:,})",
        ha="center",
        fontsize=9.2,
        color="#334155",
    )
    plt.tight_layout(rect=[0, 0, 1, 0.89])
    p2 = out_dir / "rf_2_condition_detection_rate.png"
    fig.savefig(p2, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(p2)

    # 3. Random Forest Feature Importance
    fig, ax = plt.subplots(figsize=(9.5, 6.0), dpi=300)
    fig.patch.set_facecolor("#FFFFFF")
    _draw_feature_importance(ax, comparison)
    ax.set_title("")
    fig.suptitle("VoltWise Random Forest — Feature Importance (8 Telemetry Features)", fontsize=13.5, fontweight="bold", y=0.97)
    fig.text(
        0.5,
        0.915,
        f"Best Params: n_estimators={bp['n_estimators']}, max_depth={bp['max_depth']}, min_samples_leaf={bp['min_samples_leaf']}  |  Validation F1 = {rf_cfg['validation_f1']:.4f}",
        ha="center",
        fontsize=9.5,
        color="#334155",
    )
    plt.tight_layout(rect=[0, 0, 1, 0.89])
    p3 = out_dir / "rf_3_feature_importance.png"
    fig.savefig(p3, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(p3)

    # 4. Side-by-Side Confusion Matrices
    fig, axes = plt.subplots(1, 3, figsize=(14.5, 4.8), dpi=300)
    fig.patch.set_facecolor("#FFFFFF")
    cm_specs = [
        (f"Random Forest (p >= 0.50)", rf50, "Blues"),
        (f"Random Forest (p >= 0.85, Tier 2 Trip)", rf85, "Greens"),
        (f"K-Means Distance (d > {km['threshold']:.2f})", km, "Oranges"),
    ]
    cell_tags = [["TN", "FP"], ["FN", "TP"]]
    tick_labels = ["Normal", "Abnormal"]
    for ax, (title, m, cmap) in zip(axes, cm_specs):
        cm = m["confusion_matrix"]
        mat = np.array([[cm["tn"], cm["fp"]], [cm["fn"], cm["tp"]]], dtype=float)
        row_sums = mat.sum(axis=1, keepdims=True)
        pct = np.divide(mat, row_sums, out=np.zeros_like(mat), where=row_sums > 0) * 100.0
        ax.imshow(mat, interpolation="nearest", cmap=cmap, vmin=0)
        thresh = mat.max() * 0.5
        for i in range(2):
            for j in range(2):
                val = int(mat[i, j])
                color = "#FFFFFF" if val > thresh else "#0F172A"
                ax.text(
                    j,
                    i,
                    f"{cell_tags[i][j]}: {val:,}\n({pct[i, j]:.2f}%)",
                    ha="center",
                    va="center",
                    color=color,
                    fontsize=9.5,
                    fontweight="bold",
                )
        ax.set_xticks([0, 1])
        ax.set_yticks([0, 1])
        ax.set_xticklabels(tick_labels, fontsize=9.2)
        ax.set_yticklabels(tick_labels, fontsize=9.2)
        ax.set_xlabel("Predicted Label", fontsize=9.5, fontweight="bold")
        ax.set_ylabel("True Label", fontsize=9.5, fontweight="bold")
        ax.set_title(
            f"{title}\nAcc {m['accuracy']*100:.2f}% | F1 {m['f1_score']*100:.2f}% | FPR {m['false_positive_rate']*100:.2f}%",
            fontsize=9.8,
            fontweight="bold",
            pad=8,
        )

    fig.suptitle(f"VoltWise Anomaly Confusion Matrices (Test Split N = {ds['test']:,})", fontsize=13.5, fontweight="bold", y=0.99)
    plt.tight_layout(rect=[0, 0, 1, 0.92])
    p4 = out_dir / "rf_4_confusion_matrices.png"
    fig.savefig(p4, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(p4)

    # 5. False Positive Rate & Inference Latency Trade-off
    fig, (ax_fpr, ax_lat) = plt.subplots(1, 2, figsize=(12, 5.4), dpi=300)
    fig.patch.set_facecolor("#FFFFFF")

    model_labels = ["RF\n(p >= 0.50)", "RF\n(p >= 0.85 Trip)", f"K-Means\n(d > {km['threshold']:.2f})"]
    colors = ["#1D4ED8", "#059669", "#D97706"]

    fpr_vals = [rf50["false_positive_rate"] * 100, rf85["false_positive_rate"] * 100, km["false_positive_rate"] * 100]
    fp_counts = [rf50["confusion_matrix"]["fp"], rf85["confusion_matrix"]["fp"], km["confusion_matrix"]["fp"]]
    bars_fpr = ax_fpr.bar(model_labels, fpr_vals, color=colors, width=0.52)
    for bar, val, fp in zip(bars_fpr, fpr_vals, fp_counts):
        ax_fpr.text(
            bar.get_x() + bar.get_width() / 2,
            val + 0.03,
            f"{val:.2f}%\n({fp} FP)",
            ha="center",
            va="bottom",
            fontsize=8.8,
            fontweight="bold",
        )
    ax_fpr.set_title("False Positive Rate on Normal Telemetry", fontsize=11, fontweight="bold", pad=10)
    ax_fpr.set_ylabel("False Positive Rate (%) — Lower is Better", fontsize=9.2)
    ax_fpr.set_ylim(0, max(fpr_vals) + 0.35)
    ax_fpr.grid(axis="y", linestyle="--", alpha=0.35)

    lat_vals = [rf50["single_sample_latency_ms"], rf85["single_sample_latency_ms"], km["single_sample_latency_ms"]]
    batch_vals = [rf50["batch_inference_ms"], rf85["batch_inference_ms"], km["batch_inference_ms"]]
    bars_lat = ax_lat.bar(model_labels, lat_vals, color=colors, width=0.52)
    for bar, lat, bat in zip(bars_lat, lat_vals, batch_vals):
        ax_lat.text(
            bar.get_x() + bar.get_width() / 2,
            lat + max(lat_vals) * 0.025,
            f"{lat:.2f} ms\n(batch: {bat:.1f} ms)",
            ha="center",
            va="bottom",
            fontsize=8.5,
            fontweight="bold",
        )
    ax_lat.set_title("Inference Latency (Single-Sample vs. Full Test Batch)", fontsize=11, fontweight="bold", pad=10)
    ax_lat.set_ylabel("Single-Sample Latency (ms)", fontsize=9.2)
    ax_lat.set_ylim(0, max(lat_vals) * 1.24)
    ax_lat.grid(axis="y", linestyle="--", alpha=0.35)

    fig.suptitle("VoltWise Anomaly Detection — False Alarm Rate & Inference Latency", fontsize=13.5, fontweight="bold", y=0.98)
    fig.text(
        0.5,
        0.92,
        f"Chronological Splits — Train: {ds['train']:,} | Validation: {ds['validation']:,} | Test: {ds['test']:,} (Batch = {ds['test']:,} rows)",
        ha="center",
        fontsize=9.3,
        color="#334155",
    )
    plt.tight_layout(rect=[0, 0, 1, 0.89])
    p5 = out_dir / "rf_5_fpr_and_latency.png"
    fig.savefig(p5, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(p5)

    return generated


def train_and_compare(
    raw_dir: Path = DEFAULT_RAW_DIR,
    rf_model_path: Path = DEFAULT_RF_MODEL_PATH,
    kmeans_model_path: Path = DEFAULT_KMEANS_MODEL_PATH,
    comparison_path: Path = DEFAULT_COMPARISON_PATH,
    graph_path: Path = DEFAULT_GRAPH_PATH,
) -> Dict[str, Any]:
    """
    Full reproducible pipeline:
      1. Chronological 70/15/15 split per session (zero temporal leakage)
      2. Build labeled Normal + 4 Fault Subtypes independently per split
      3. Tune Random Forest on Validation set
      4. Benchmark RF (p>=0.50 & p>=0.85) vs K-Means Distance on untouched Test set
      5. Save trained RF joblib artifact, JSON comparison report, and PNG chart
    """
    raw_train, raw_val, raw_test = load_chronological_splits(raw_dir)
    train_df = build_labeled_split(raw_train, seed=42)
    val_df = build_labeled_split(raw_val, seed=101)
    test_df = build_labeled_split(raw_test, seed=2026)

    X_train, y_train = train_df[RF_FEATURE_COLUMNS], train_df["label"].values
    X_val, y_val = val_df[RF_FEATURE_COLUMNS], val_df["label"].values
    X_test, y_test = test_df[RF_FEATURE_COLUMNS], test_df["label"].values

    # Select best Random Forest hyperparameters strictly using the Validation split
    candidates = [
        {"n_estimators": 100, "max_depth": 10, "min_samples_leaf": 3},
        {"n_estimators": 150, "max_depth": 14, "min_samples_leaf": 2},
        {"n_estimators": 200, "max_depth": None, "min_samples_leaf": 2},
    ]
    best_model: Optional[RandomForestClassifier] = None
    best_params: Dict[str, Any] = {}
    best_val_f1 = -1.0

    for params in candidates:
        clf = RandomForestClassifier(
            random_state=42,
            class_weight="balanced",
            n_jobs=-1,
            **params,
        )
        clf.fit(X_train, y_train)
        val_probs = clf.predict_proba(X_val)[:, 1]
        val_preds = (val_probs >= 0.50).astype(int)
        score = float(f1_score(y_val, val_preds))
        if score > best_val_f1:
            best_val_f1 = score
            best_model = clf
            best_params = params

    assert best_model is not None

    # Use single-threaded inference to avoid joblib threadpool overhead on 1-row live API calls
    best_model.n_jobs = 1

    # Benchmark Random Forest on untouched Test set
    t0 = time.perf_counter()
    rf_probs = best_model.predict_proba(X_test)[:, 1]
    rf_elapsed_ms = (time.perf_counter() - t0) * 1000.0

    # Measure single-sample real-time inference latency (averaged over 200 calls)
    sample_row = X_test.iloc[[0]]
    t_single = time.perf_counter()
    for _ in range(200):
        best_model.predict_proba(sample_row)
    rf_single_ms = ((time.perf_counter() - t_single) * 1000.0) / 200.0

    rf_metrics_050 = evaluate_predictions(y_test, (rf_probs >= 0.50).astype(int), rf_probs, test_df["subtype"])
    rf_metrics_050["threshold"] = 0.50
    rf_metrics_050["batch_inference_ms"] = round(rf_elapsed_ms, 2)
    rf_metrics_050["ms_per_sample_batch"] = round(rf_elapsed_ms / len(X_test), 4)
    rf_metrics_050["single_sample_latency_ms"] = round(rf_single_ms, 3)

    rf_metrics_085 = evaluate_predictions(
        y_test, (rf_probs >= TRIP_CONFIDENCE_THRESHOLD).astype(int), rf_probs, test_df["subtype"]
    )
    rf_metrics_085["threshold"] = TRIP_CONFIDENCE_THRESHOLD
    rf_metrics_085["batch_inference_ms"] = round(rf_elapsed_ms, 2)
    rf_metrics_085["single_sample_latency_ms"] = round(rf_single_ms, 3)

    # Benchmark existing K-Means Distance-Threshold on the exact same untouched Test set
    km_metrics = evaluate_kmeans_on_test(test_df, kmeans_model_path)

    # Measure K-Means single-sample latency
    km_art = joblib.load(kmeans_model_path)
    km_pipe = km_art["pipeline"]
    km_one = pd.DataFrame(
        [
            {
                "voltage_mean": float(sample_row["voltage"].iloc[0]),
                "current_mean": float(sample_row["current"].iloc[0]),
                "current_max": float(sample_row["current"].iloc[0]),
                "power_mean": float(sample_row["power"].iloc[0]),
                "power_max": float(sample_row["power"].iloc[0]),
                "power_min": float(sample_row["power"].iloc[0]),
                "power_std": 1.0,
                "energy_delta_wh": float(sample_row["power"].iloc[0]) * (30.0 / 3600.0),
                "frequency_mean": float(sample_row["frequency"].iloc[0]),
                "power_factor_mean": float(sample_row["power_factor"].iloc[0]),
            }
        ]
    )[FEATURE_COLUMNS]
    t_km_single = time.perf_counter()
    for _ in range(200):
        km_pipe.transform(km_one)
    km_metrics["single_sample_latency_ms"] = round(((time.perf_counter() - t_km_single) * 1000.0) / 200.0, 3)

    feature_importance = {
        col: round(float(imp), 4)
        for col, imp in zip(RF_FEATURE_COLUMNS, best_model.feature_importances_)
    }

    trained_at = datetime.now(timezone.utc).isoformat()

    # Save trained Random Forest artifact
    rf_model_path.parent.mkdir(parents=True, exist_ok=True)
    rf_artifact = {
        "model": best_model,
        "features": RF_FEATURE_COLUMNS,
        "best_params": best_params,
        "validation_f1": round(best_val_f1, 4),
        "alert_threshold": 0.50,
        "trip_threshold": TRIP_CONFIDENCE_THRESHOLD,
        "feature_importance": feature_importance,
        "trained_at": trained_at,
    }
    joblib.dump(rf_artifact, rf_model_path)

    comparison_report: Dict[str, Any] = {
        "evaluated_at": trained_at,
        "split_protocol": "Chronological block-based 70% Train / 15% Validation / 15% Test per CSV session with 5-row guard gap",
        "dataset_sizes": {
            "train": int(len(train_df)),
            "validation": int(len(val_df)),
            "test": int(len(test_df)),
            "test_class_counts": {
                "normal": int((y_test == 0).sum()),
                "abnormal": int((y_test == 1).sum()),
            },
            "test_subtype_counts": {k: int(v) for k, v in test_df["subtype"].value_counts().items()},
        },
        "random_forest_config": {
            "features": RF_FEATURE_COLUMNS,
            "best_params": best_params,
            "validation_f1": round(best_val_f1, 4),
        },
        "random_forest_feature_importance": feature_importance,
        "models": {
            "random_forest_050": rf_metrics_050,
            "random_forest_085": rf_metrics_085,
            "kmeans_distance": km_metrics,
        },
    }

    comparison_path.parent.mkdir(parents=True, exist_ok=True)
    with open(comparison_path, "w", encoding="utf-8") as f:
        json.dump(comparison_report, f, indent=2)

    plot_comparison(comparison_report, graph_path)
    plot_individual_rf_metrics(comparison_report, DEFAULT_RF_METRICS_DIR)
    return comparison_report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train VoltWise Random Forest Anomaly Classifier & benchmark vs K-Means")
    parser.add_argument("--raw-dir", type=Path, default=DEFAULT_RAW_DIR)
    parser.add_argument("--plot-only", action="store_true", help="Regenerate RF metric graphs from existing comparison JSON without retraining")
    args = parser.parse_args()

    if args.plot_only:
        report = json.loads(DEFAULT_COMPARISON_PATH.read_text(encoding="utf-8"))
        combined = plot_comparison(report, DEFAULT_GRAPH_PATH)
        individual = plot_individual_rf_metrics(report, DEFAULT_RF_METRICS_DIR)
        if combined:
            print(f"Generated combined comparison graph -> {combined}")
        for p in individual:
            print(f"Generated RF metric graph -> {p}")
        raise SystemExit(0)

    report = train_and_compare(raw_dir=args.raw_dir)
    print("\n================ VOLTWISE ANOMALY BENCHMARK ================")
    print("Splits:", report["dataset_sizes"])
    print("RF Best Params:", report["random_forest_config"]["best_params"], "| Val F1:", report["random_forest_config"]["validation_f1"])
    for key, label in [
        ("random_forest_050", "Random Forest (p >= 0.50)"),
        ("random_forest_085", "Random Forest (p >= 0.85 — Tier 2 Trip)"),
        ("kmeans_distance", "K-Means Distance (d > threshold)"),
    ]:
        m = report["models"][key]
        print(f"\n[{label}]")
        print(
            f"  Acc={m['accuracy']*100:.2f}% | Prec={m['precision']*100:.2f}% | "
            f"Rec={m['recall']*100:.2f}% | F1={m['f1_score']*100:.2f}% | "
            f"AUC={m['roc_auc']:.4f} | FPR={m['false_positive_rate']*100:.2f}% | "
            f"Latency={m['single_sample_latency_ms']:.3f} ms/sample"
        )
        print(f"  CM: {m['confusion_matrix']}")
        print(f"  Per-subtype: {m['per_subtype']}")
    print("\nFeature Importance:", report["random_forest_feature_importance"])
    print(f"\nSaved RF artifact -> {DEFAULT_RF_MODEL_PATH}")
    print(f"Saved comparison JSON -> {DEFAULT_COMPARISON_PATH}")
    print(f"Saved comparison graph -> {DEFAULT_GRAPH_PATH}")
