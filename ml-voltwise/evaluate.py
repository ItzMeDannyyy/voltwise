import argparse
import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import joblib
import numpy as np
import pandas as pd
from sklearn.cluster import KMeans
from sklearn.metrics import (
    accuracy_score,
    adjusted_rand_score,
    calinski_harabasz_score,
    davies_bouldin_score,
    f1_score,
    homogeneity_completeness_v_measure,
    normalized_mutual_info_score,
    precision_score,
    recall_score,
    silhouette_samples,
    silhouette_score,
)
from sklearn.model_selection import StratifiedKFold
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from feature_engineering import (  # noqa: E402
    FEATURE_COLUMNS,
    build_training_windows_from_folder,
)
from nilm_disaggregator import (  # noqa: E402
    compute_reactive_power,
    normalize_appliance_name,
)

DEFAULT_MODEL_FILE = BASE_DIR / "artifacts/kmeans_pipeline.joblib"
DEFAULT_CENTROIDS_FILE = BASE_DIR / "artifacts/nilm_centroids.json"
DEFAULT_PROCESSED_FILE = BASE_DIR / "data/processed/windows.csv"
DEFAULT_RAW_DIR = BASE_DIR / "data/raw"
DEFAULT_OUTPUT_FILE = BASE_DIR / "artifacts/evaluation_metrics.json"


def _round_float(val: float, digits: int = 4) -> float:
    return round(float(val), digits)


def _aggregate_fold_metrics(folds: List[Dict[str, Any]], keys: List[str]) -> Dict[str, Dict[str, Optional[float]]]:
    summary: Dict[str, Dict[str, Optional[float]]] = {}
    for key in keys:
        vals = [f[key] for f in folds if f.get(key) is not None]
        if vals:
            summary[key] = {
                "mean": _round_float(float(np.mean(vals))),
                "std": _round_float(float(np.std(vals))),
            }
        else:
            summary[key] = {"mean": None, "std": None}
    return summary


def _safe_internal_scores(X_scaled: np.ndarray, labels: np.ndarray) -> Dict[str, Optional[float]]:
    n_unique = len(set(labels.tolist()))
    if n_unique < 2 or n_unique >= len(labels):
        return {
            "silhouette_score": None,
            "davies_bouldin_score": None,
            "calinski_harabasz_score": None,
        }
    return {
        "silhouette_score": _round_float(silhouette_score(X_scaled, labels)),
        "davies_bouldin_score": _round_float(davies_bouldin_score(X_scaled, labels)),
        "calinski_harabasz_score": _round_float(calinski_harabasz_score(X_scaled, labels)),
    }


def evaluate_kmeans_artifact(
    artifact: Dict[str, Any],
    windows_df: pd.DataFrame,
    min_k: int = 2,
    max_k: int = 8,
) -> Dict[str, Any]:
    """Evaluates the saved K-Means pipeline on windowed telemetry data."""
    pipeline: Pipeline = artifact["pipeline"]
    features: List[str] = artifact.get("features", FEATURE_COLUMNS)
    scaler: StandardScaler = pipeline.named_steps["scaler"]
    km: KMeans = pipeline.named_steps["kmeans"]

    X = windows_df[features]
    X_scaled = scaler.transform(X)
    labels = pipeline.predict(X)
    n_clusters = int(artifact.get("best_k", km.n_clusters))

    internal = _safe_internal_scores(X_scaled, labels)
    internal["inertia"] = _round_float(km.inertia_)
    internal["n_iter"] = int(km.n_iter_)

    # K-sweep across [min_k, max_k]
    n_samples = len(X_scaled)
    eff_max_k = min(max_k, n_samples - 1)
    eff_min_k = min(min_k, eff_max_k)
    k_sweep: List[Dict[str, Any]] = []
    if eff_max_k >= 2:
        for k in range(eff_min_k, eff_max_k + 1):
            km_k = KMeans(n_clusters=k, random_state=42, n_init="auto")
            lbl_k = km_k.fit_predict(X_scaled)
            scores_k = _safe_internal_scores(X_scaled, lbl_k)
            k_sweep.append({
                "k": int(k),
                "silhouette_score": scores_k["silhouette_score"],
                "davies_bouldin_score": scores_k["davies_bouldin_score"],
                "calinski_harabasz_score": scores_k["calinski_harabasz_score"],
                "inertia": _round_float(km_k.inertia_),
            })

    # Distance & anomaly distribution
    min_dists = pipeline.transform(X).min(axis=1)
    threshold = float(artifact["distance_threshold"])
    anomalies = min_dists > threshold
    anomaly_stats = {
        "threshold": _round_float(threshold),
        "flagged_count": int(anomalies.sum()),
        "total_count": int(len(anomalies)),
        "flagged_rate": _round_float(float(anomalies.mean())),
        "distance_mean": _round_float(float(min_dists.mean())),
        "distance_std": _round_float(float(min_dists.std())),
        "distance_min": _round_float(float(np.min(min_dists))),
        "distance_p50": _round_float(float(np.median(min_dists))),
        "distance_p90": _round_float(float(np.percentile(min_dists, 90))),
        "distance_p95": _round_float(float(np.percentile(min_dists, 95))),
        "distance_p99": _round_float(float(np.percentile(min_dists, 99))),
        "distance_max": _round_float(float(np.max(min_dists))),
    }

    # Per-cluster stats
    sil_samples = silhouette_samples(X_scaled, labels) if len(set(labels.tolist())) >= 2 else np.zeros(len(labels))
    has_labels = "source_appliance" in windows_df.columns
    y_norm = windows_df["source_appliance"].astype(str).apply(normalize_appliance_name) if has_labels else None

    profile_lookup = {int(p["cluster"]): p for p in artifact.get("cluster_profiles", []) if "cluster" in p}
    per_cluster: List[Dict[str, Any]] = []
    for c in sorted(set(labels.tolist())):
        mask = labels == c
        c_dists = min_dists[mask]
        c_anoms = anomalies[mask]
        c_sil = sil_samples[mask]
        dom_app = profile_lookup.get(int(c), {}).get("dominant_appliance")
        if dom_app is None and y_norm is not None:
            dom_app = str(y_norm[mask].value_counts().index[0])
        per_cluster.append({
            "cluster": int(c),
            "count": int(mask.sum()),
            "silhouette_mean": _round_float(float(c_sil.mean())),
            "silhouette_min": _round_float(float(c_sil.min())),
            "distance_mean": _round_float(float(c_dists.mean())),
            "distance_max": _round_float(float(c_dists.max())),
            "anomaly_count": int(c_anoms.sum()),
            "anomaly_rate": _round_float(float(c_anoms.mean())),
            "dominant_appliance": dom_app,
        })

    # External clustering metrics
    external: Optional[Dict[str, Any]] = None
    if y_norm is not None and not y_norm.empty:
        ct = pd.crosstab(labels, y_norm)
        purity = float(ct.max(axis=1).sum() / ct.values.sum())
        hom, comp, v_meas = homogeneity_completeness_v_measure(y_norm, labels)
        external = {
            "cluster_purity": _round_float(purity),
            "adjusted_rand_score": _round_float(adjusted_rand_score(y_norm, labels)),
            "normalized_mutual_info_score": _round_float(normalized_mutual_info_score(y_norm, labels)),
            "homogeneity": _round_float(hom),
            "completeness": _round_float(comp),
            "v_measure": _round_float(v_meas),
            "contingency_table": {
                str(cluster_id): {str(app): int(cnt) for app, cnt in row.items()}
                for cluster_id, row in ct.to_dict(orient="index").items()
            },
        }

    return {
        "n_samples": int(len(windows_df)),
        "n_clusters": n_clusters,
        "window_seconds": int(artifact.get("window_seconds", 30)),
        "trained_at": artifact.get("trained_at"),
        "internal_metrics": internal,
        "k_sweep": k_sweep,
        "per_cluster": per_cluster,
        "external_metrics": external,
        "anomaly_stats": anomaly_stats,
    }


def cross_validate_kmeans(
    windows_df: pd.DataFrame,
    features: List[str],
    n_clusters: int,
    cv_splits: int = 5,
    random_state: int = 42,
) -> Dict[str, Any]:
    """Runs Stratified K-Fold CV on the K-Means clustering and distance-threshold pipeline."""
    if "source_appliance" not in windows_df.columns:
        return {"skipped": True, "reason": "source_appliance column missing from windowed dataset"}

    y_norm = windows_df["source_appliance"].astype(str).apply(normalize_appliance_name)
    min_class_count = int(y_norm.value_counts().min())
    effective_splits = min(cv_splits, min_class_count)
    if effective_splits < 2:
        return {
            "skipped": True,
            "reason": f"Insufficient samples per class for CV (min_class_count={min_class_count})",
        }

    X = windows_df[features].reset_index(drop=True)
    y = y_norm.reset_index(drop=True)
    skf = StratifiedKFold(n_splits=effective_splits, shuffle=True, random_state=random_state)

    folds: List[Dict[str, Any]] = []
    for fold_idx, (train_idx, test_idx) in enumerate(skf.split(X, y), start=1):
        X_train, X_test = X.iloc[train_idx], X.iloc[test_idx]
        y_test = y.iloc[test_idx]

        pipe = Pipeline([
            ("scaler", StandardScaler()),
            ("kmeans", KMeans(n_clusters=n_clusters, random_state=random_state, n_init="auto")),
        ])
        pipe.fit(X_train)

        train_dists = pipe.transform(X_train).min(axis=1)
        train_threshold = float(np.percentile(train_dists, 95))

        X_test_scaled = pipe.named_steps["scaler"].transform(X_test)
        test_labels = pipe.predict(X_test)
        test_dists = pipe.transform(X_test).min(axis=1)
        test_anom_rate = float((test_dists > train_threshold).mean())

        internal = _safe_internal_scores(X_test_scaled, test_labels)
        _, _, v_meas = homogeneity_completeness_v_measure(y_test, test_labels)

        folds.append({
            "fold": fold_idx,
            "train_size": int(len(X_train)),
            "test_size": int(len(X_test)),
            "train_threshold": _round_float(train_threshold),
            "silhouette_score": internal["silhouette_score"],
            "davies_bouldin_score": internal["davies_bouldin_score"],
            "calinski_harabasz_score": internal["calinski_harabasz_score"],
            "adjusted_rand_score": _round_float(adjusted_rand_score(y_test, test_labels)),
            "normalized_mutual_info_score": _round_float(normalized_mutual_info_score(y_test, test_labels)),
            "v_measure": _round_float(v_meas),
            "heldout_anomaly_rate": _round_float(test_anom_rate),
        })

    metric_keys = [
        "silhouette_score",
        "davies_bouldin_score",
        "calinski_harabasz_score",
        "adjusted_rand_score",
        "normalized_mutual_info_score",
        "v_measure",
        "heldout_anomaly_rate",
    ]
    return {
        "skipped": False,
        "n_splits": int(effective_splits),
        "n_clusters": int(n_clusters),
        "summary": _aggregate_fold_metrics(folds, metric_keys),
        "folds": folds,
    }


def _load_active_raw_samples(raw_dir: Path, min_power_w: float = 5.0) -> pd.DataFrame:
    """Loads active raw telemetry samples (>= min_power_w) with normalized appliance labels and Q."""
    csv_files = sorted(raw_dir.glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"No CSV files found in {raw_dir.resolve()}")

    rows: List[pd.DataFrame] = []
    for file_path in csv_files:
        if file_path.stat().st_size == 0:
            continue
        df = pd.read_csv(file_path)
        if "appliance" in df.columns and len(df["appliance"].dropna()) > 0:
            raw_app = str(df["appliance"].dropna().iloc[0])
        else:
            stem = file_path.stem.replace("voltwise_", "").split("_202")[0]
            raw_app = stem.replace("_", " ").title()
        app_name = normalize_appliance_name(raw_app)

        v_col = "voltage_v" if "voltage_v" in df.columns else ("voltage" if "voltage" in df.columns else None)
        i_col = "current_a" if "current_a" in df.columns else ("current" if "current" in df.columns else None)
        p_col = "power_watts" if "power_watts" in df.columns else ("power" if "power" in df.columns else None)
        if not (v_col and i_col and p_col):
            continue

        sub = pd.DataFrame({
            "appliance": app_name,
            "voltage": df[v_col].astype(float),
            "current": df[i_col].astype(float),
            "power": df[p_col].astype(float),
        })
        sub = sub[sub["power"] >= min_power_w].copy()
        if sub.empty:
            continue
        sub["q_var"] = [
            compute_reactive_power(v, i, p)
            for v, i, p in zip(sub["voltage"], sub["current"], sub["power"])
        ]
        rows.append(sub[["appliance", "power", "q_var"]])

    if not rows:
        raise ValueError(f"No active samples (>= {min_power_w} W) found in {raw_dir.resolve()}")
    return pd.concat(rows, ignore_index=True)


def _fit_nilm_centroids_from_df(df: pd.DataFrame) -> List[Dict[str, Any]]:
    """Fits Power-Plane (P, Q) centroids from an active telemetry DataFrame (mirrors extract_nilm_centroids)."""
    centroids: List[Dict[str, Any]] = []
    for app_name, active in df.groupby("appliance", sort=True):
        n_states = 2 if app_name in ("Refrigerator", "Laptop", "Smart TV", "Electric Iron") else 1
        if n_states > 1 and len(active) >= 30:
            km = KMeans(n_clusters=n_states, random_state=42, n_init="auto")
            labels = km.fit_predict(active[["power", "q_var"]])
            for k in range(n_states):
                sub = active[labels == k]
                std_p = float(sub["power"].std()) if len(sub) > 1 else 1.0
                std_q = float(sub["q_var"].std()) if len(sub) > 1 else 1.0
                r_max = float(max(10.0, 2.5 * math.sqrt(std_p**2 + std_q**2)))
                centroids.append({
                    "id": f"{app_name.lower().replace(' ', '_')}_mode_{k+1}",
                    "appliance": f"{app_name} (Mode {k+1})",
                    "category": app_name,
                    "mu_p": float(sub["power"].mean()),
                    "mu_q": float(sub["q_var"].mean()),
                    "tolerance_radius": r_max,
                })
        else:
            std_p = float(active["power"].std()) if len(active) > 1 else 0.5
            std_q = float(active["q_var"].std()) if len(active) > 1 else 0.5
            app_lower = str(app_name).lower()
            if "phone" in app_lower:
                r_max = float(max(2.5, 2.5 * math.sqrt(std_p**2 + std_q**2)))
            elif "bulb" in app_lower or "light" in app_lower:
                r_max = float(max(1.8, 2.5 * math.sqrt(std_p**2 + std_q**2)))
            else:
                r_max = float(max(15.0, 2.5 * math.sqrt(std_p**2 + std_q**2)))
            centroids.append({
                "id": str(app_name).lower().replace(" ", "_"),
                "appliance": app_name,
                "category": app_name,
                "mu_p": float(active["power"].mean()),
                "mu_q": float(active["q_var"].mean()),
                "tolerance_radius": r_max,
            })
    return centroids


def _predict_nilm(
    df: pd.DataFrame,
    centroids: List[Dict[str, Any]],
) -> Tuple[List[str], List[str]]:
    """Classifies (power, q_var) rows against centroids, returning (unbounded, with_tolerance) predictions."""
    mu_p = np.array([c["mu_p"] for c in centroids], dtype=float)
    mu_q = np.array([c["mu_q"] for c in centroids], dtype=float)
    radii = np.array([c["tolerance_radius"] for c in centroids], dtype=float)
    cats = [c["category"] for c in centroids]

    p_vals = df["power"].to_numpy(dtype=float)[:, None]
    q_vals = df["q_var"].to_numpy(dtype=float)[:, None]
    dists = np.sqrt((p_vals - mu_p[None, :]) ** 2 + (q_vals - mu_q[None, :]) ** 2)

    best_idx = np.argmin(dists, axis=1)
    best_dist = dists[np.arange(len(df)), best_idx]
    best_radius = radii[best_idx]

    pred_unbounded = [cats[i] for i in best_idx]
    pred_tol = [
        cats[i] if d <= r else "Unregistered Load"
        for i, d, r in zip(best_idx, best_dist, best_radius)
    ]
    return pred_unbounded, pred_tol


def _classification_summary(
    y_true: List[str],
    y_pred: List[str],
    classes: List[str],
    include_unregistered_col: bool = False,
) -> Dict[str, Any]:
    """Computes overall, macro (across true classes), weighted, per-class metrics, and confusion matrix."""
    p_per = precision_score(y_true, y_pred, labels=classes, average=None, zero_division=0)
    r_per = recall_score(y_true, y_pred, labels=classes, average=None, zero_division=0)
    f_per = f1_score(y_true, y_pred, labels=classes, average=None, zero_division=0)

    true_series = pd.Series(y_true, name="True")
    pred_series = pd.Series(y_pred, name="Pred")
    supports = true_series.value_counts().to_dict()

    per_class = {}
    for cls, p_v, r_v, f_v in zip(classes, p_per, r_per, f_per):
        per_class[cls] = {
            "precision": _round_float(p_v),
            "recall": _round_float(r_v),
            "f1": _round_float(f_v),
            "support": int(supports.get(cls, 0)),
        }

    cols = classes + (["Unregistered Load"] if include_unregistered_col else [])
    cm = pd.crosstab(true_series, pred_series).reindex(index=classes, columns=cols, fill_value=0)
    unreg_count = sum(1 for x in y_pred if x == "Unregistered Load")

    return {
        "accuracy": _round_float(accuracy_score(y_true, y_pred)),
        "macro_precision": _round_float(precision_score(y_true, y_pred, labels=classes, average="macro", zero_division=0)),
        "macro_recall": _round_float(recall_score(y_true, y_pred, labels=classes, average="macro", zero_division=0)),
        "macro_f1": _round_float(f1_score(y_true, y_pred, labels=classes, average="macro", zero_division=0)),
        "weighted_precision": _round_float(precision_score(y_true, y_pred, labels=classes, average="weighted", zero_division=0)),
        "weighted_recall": _round_float(recall_score(y_true, y_pred, labels=classes, average="weighted", zero_division=0)),
        "weighted_f1": _round_float(f1_score(y_true, y_pred, labels=classes, average="weighted", zero_division=0)),
        "unregistered_count": int(unreg_count),
        "unregistered_rate": _round_float(unreg_count / len(y_pred)) if y_pred else 0.0,
        "per_class": per_class,
        "confusion_matrix": {
            str(t_cls): {str(p_cls): int(cnt) for p_cls, cnt in row.items()}
            for t_cls, row in cm.to_dict(orient="index").items()
        },
    }


def evaluate_nilm_centroids(
    raw_dir: Path,
    centroids_path: Path,
    cv_splits: int = 5,
    random_state: int = 42,
) -> Dict[str, Any]:
    """Evaluates NILM Power-Plane centroids both in-sample and via Stratified K-Fold CV."""
    df = _load_active_raw_samples(raw_dir)
    classes = sorted(df["appliance"].unique().tolist())
    y_true = df["appliance"].tolist()

    with open(centroids_path, "r", encoding="utf-8") as f:
        saved_centroids = json.load(f)

    pred_u, pred_r = _predict_nilm(df, saved_centroids)
    in_sample = {
        "n_centroids": int(len(saved_centroids)),
        "with_tolerance": _classification_summary(y_true, pred_r, classes, include_unregistered_col=True),
        "unbounded": _classification_summary(y_true, pred_u, classes, include_unregistered_col=False),
    }

    min_class_count = int(df["appliance"].value_counts().min())
    effective_splits = min(cv_splits, min_class_count)
    if effective_splits < 2:
        cv_result: Dict[str, Any] = {
            "skipped": True,
            "reason": f"Insufficient samples per class for CV (min_class_count={min_class_count})",
        }
    else:
        skf = StratifiedKFold(n_splits=effective_splits, shuffle=True, random_state=random_state)
        folds_tol: List[Dict[str, Any]] = []
        folds_unb: List[Dict[str, Any]] = []
        oof_true: List[str] = []
        oof_pred_tol: List[str] = []
        oof_pred_unb: List[str] = []

        for fold_idx, (train_idx, test_idx) in enumerate(skf.split(df, df["appliance"]), start=1):
            train_df = df.iloc[train_idx]
            test_df = df.iloc[test_idx]
            fold_centroids = _fit_nilm_centroids_from_df(train_df)
            f_pred_u, f_pred_r = _predict_nilm(test_df, fold_centroids)
            f_true = test_df["appliance"].tolist()

            oof_true.extend(f_true)
            oof_pred_tol.extend(f_pred_r)
            oof_pred_unb.extend(f_pred_u)

            tol_m = _classification_summary(f_true, f_pred_r, classes, include_unregistered_col=True)
            unb_m = _classification_summary(f_true, f_pred_u, classes, include_unregistered_col=False)
            folds_tol.append({
                "fold": fold_idx,
                "accuracy": tol_m["accuracy"],
                "macro_precision": tol_m["macro_precision"],
                "macro_recall": tol_m["macro_recall"],
                "macro_f1": tol_m["macro_f1"],
                "weighted_f1": tol_m["weighted_f1"],
                "unregistered_rate": tol_m["unregistered_rate"],
            })
            folds_unb.append({
                "fold": fold_idx,
                "accuracy": unb_m["accuracy"],
                "macro_precision": unb_m["macro_precision"],
                "macro_recall": unb_m["macro_recall"],
                "macro_f1": unb_m["macro_f1"],
                "weighted_f1": unb_m["weighted_f1"],
            })

        cv_result = {
            "skipped": False,
            "n_splits": int(effective_splits),
            "with_tolerance": {
                "summary": _aggregate_fold_metrics(
                    folds_tol,
                    ["accuracy", "macro_precision", "macro_recall", "macro_f1", "weighted_f1", "unregistered_rate"],
                ),
                "oof_overall": _classification_summary(oof_true, oof_pred_tol, classes, include_unregistered_col=True),
                "folds": folds_tol,
            },
            "unbounded": {
                "summary": _aggregate_fold_metrics(
                    folds_unb,
                    ["accuracy", "macro_precision", "macro_recall", "macro_f1", "weighted_f1"],
                ),
                "oof_overall": _classification_summary(oof_true, oof_pred_unb, classes, include_unregistered_col=False),
                "folds": folds_unb,
            },
        }

    return {
        "n_active_samples": int(len(df)),
        "classes": classes,
        "in_sample": in_sample,
        "cross_validation": cv_result,
    }


def _fmt_mean_std(entry: Dict[str, Optional[float]]) -> str:
    if entry.get("mean") is None:
        return "N/A"
    return f"{entry['mean']:.4f} +/- {entry['std']:.4f}"


def print_summary(report: Dict[str, Any]) -> None:
    """Prints a clean ASCII summary of all evaluation metrics."""
    print("=" * 72)
    print("VoltWise ML Evaluation Report")
    print("=" * 72)

    km = report["kmeans"]
    im = km["internal_metrics"]
    print(f"\n[1] K-Means Clustering (K={km['n_clusters']}, samples={km['n_samples']}, window={km['window_seconds']}s)")
    print("-" * 72)
    print(
        f"  In-Sample Internal: Silhouette={im['silhouette_score']:.4f} | "
        f"Davies-Bouldin={im['davies_bouldin_score']:.4f} | "
        f"Calinski-Harabasz={im['calinski_harabasz_score']:.2f} | "
        f"Inertia={im['inertia']:.2f}"
    )

    ext = km.get("external_metrics")
    if ext:
        print(
            f"  In-Sample External: Purity={ext['cluster_purity']:.4f} | "
            f"ARI={ext['adjusted_rand_score']:.4f} | "
            f"NMI={ext['normalized_mutual_info_score']:.4f} | "
            f"V-Measure={ext['v_measure']:.4f} "
            f"(H={ext['homogeneity']:.4f}, C={ext['completeness']:.4f})"
        )

    anom = km["anomaly_stats"]
    print(
        f"  Anomaly Distance:   Threshold(P95)={anom['threshold']:.4f} | "
        f"Flagged={anom['flagged_count']}/{anom['total_count']} ({100 * anom['flagged_rate']:.2f}%) | "
        f"Mean={anom['distance_mean']:.4f} +/- {anom['distance_std']:.4f} | Max={anom['distance_max']:.4f}"
    )

    print("\n  Per-Cluster Summary:")
    print(f"  {'Cluster':>7} | {'Count':>5} | {'SilMean':>7} | {'DistMean':>8} | {'Anomalies':>9} | Dominant Appliance")
    for row in km["per_cluster"]:
        anom_str = f"{row['anomaly_count']} ({100 * row['anomaly_rate']:.1f}%)"
        print(
            f"  {row['cluster']:>7} | {row['count']:>5} | {row['silhouette_mean']:>7.4f} | "
            f"{row['distance_mean']:>8.4f} | {anom_str:>9} | {row['dominant_appliance']}"
        )

    km_cv = report["kmeans_cv"]
    print("\n  K-Means Out-of-Sample Cross-Validation:")
    if km_cv.get("skipped"):
        print(f"    Skipped: {km_cv.get('reason')}")
    else:
        s = km_cv["summary"]
        print(f"    {km_cv['n_splits']}-Fold Stratified CV (K={km_cv['n_clusters']}):")
        print(f"      Silhouette:        {_fmt_mean_std(s['silhouette_score'])}")
        print(f"      Davies-Bouldin:    {_fmt_mean_std(s['davies_bouldin_score'])}")
        print(f"      Calinski-Harabasz: {_fmt_mean_std(s['calinski_harabasz_score'])}")
        print(f"      ARI / NMI / V:     {_fmt_mean_std(s['adjusted_rand_score'])} | {_fmt_mean_std(s['normalized_mutual_info_score'])} | {_fmt_mean_std(s['v_measure'])}")
        print(f"      Held-out AnomRate: {_fmt_mean_std(s['heldout_anomaly_rate'])}")

    nilm = report["nilm"]
    print(f"\n[2] NILM Power-Plane Centroids (active samples >= 5W: {nilm['n_active_samples']})")
    print("-" * 72)
    for mode_key, label in [("with_tolerance", "With tolerance_radius"), ("unbounded", "Nearest centroid (unbounded)")]:
        m = nilm["in_sample"][mode_key]
        print(
            f"  In-Sample [{label}]: Acc={m['accuracy']:.4f} | "
            f"Macro P/R/F1={m['macro_precision']:.4f}/{m['macro_recall']:.4f}/{m['macro_f1']:.4f} | "
            f"Weighted F1={m['weighted_f1']:.4f} | Unreg={m['unregistered_count']}"
        )

    print("\n  In-Sample Per-Appliance (with tolerance_radius):")
    print(f"  {'Appliance':<18} | {'Precision':>9} | {'Recall':>8} | {'F1':>8} | {'Support':>7}")
    for cls, stats in nilm["in_sample"]["with_tolerance"]["per_class"].items():
        print(
            f"  {cls:<18} | {stats['precision']:>9.4f} | {stats['recall']:>8.4f} | "
            f"{stats['f1']:>8.4f} | {stats['support']:>7}"
        )

    nilm_cv = nilm["cross_validation"]
    print("\n  NILM Out-of-Sample Cross-Validation:")
    if nilm_cv.get("skipped"):
        print(f"    Skipped: {nilm_cv.get('reason')}")
    else:
        print(f"    {nilm_cv['n_splits']}-Fold Stratified CV:")
        for mode_key, label in [("with_tolerance", "With tolerance_radius"), ("unbounded", "Unbounded")]:
            s = nilm_cv[mode_key]["summary"]
            print(
                f"      [{label}] Acc={_fmt_mean_std(s['accuracy'])} | "
                f"Macro F1={_fmt_mean_std(s['macro_f1'])} | "
                f"Weighted F1={_fmt_mean_std(s['weighted_f1'])}"
            )
    print("=" * 72)


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluate VoltWise K-Means and NILM models")
    parser.add_argument("--model-path", type=Path, default=DEFAULT_MODEL_FILE, help="Path to kmeans_pipeline.joblib")
    parser.add_argument("--centroids-path", type=Path, default=DEFAULT_CENTROIDS_FILE, help="Path to nilm_centroids.json")
    parser.add_argument("--processed-path", type=Path, default=DEFAULT_PROCESSED_FILE, help="Path to processed windows.csv")
    parser.add_argument("--raw-dir", type=Path, default=DEFAULT_RAW_DIR, help="Directory with raw sensor CSVs")
    parser.add_argument("--cv-splits", type=int, default=5, help="Number of Stratified K-Fold CV splits")
    parser.add_argument("--min-k", type=int, default=2, help="Minimum K for K-sweep")
    parser.add_argument("--max-k", type=int, default=8, help="Maximum K for K-sweep")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT_FILE, help="Output JSON report path")
    parser.add_argument("--no-save", action="store_true", help="Do not write JSON report to disk")
    args = parser.parse_args()

    artifact = joblib.load(args.model_path)
    if args.processed_path.exists():
        windows_df = pd.read_csv(args.processed_path)
    else:
        windows_df = build_training_windows_from_folder(
            args.raw_dir,
            window_seconds=int(artifact.get("window_seconds", 30)),
        )

    features = artifact.get("features", FEATURE_COLUMNS)
    n_clusters = int(artifact.get("best_k", artifact["pipeline"].named_steps["kmeans"].n_clusters))

    kmeans_eval = evaluate_kmeans_artifact(artifact, windows_df, min_k=args.min_k, max_k=args.max_k)
    kmeans_cv = cross_validate_kmeans(windows_df, features, n_clusters=n_clusters, cv_splits=args.cv_splits)
    nilm_eval = evaluate_nilm_centroids(args.raw_dir, args.centroids_path, cv_splits=args.cv_splits)

    report: Dict[str, Any] = {
        "evaluated_at": datetime.now(timezone.utc).isoformat(),
        "kmeans": kmeans_eval,
        "kmeans_cv": kmeans_cv,
        "nilm": nilm_eval,
    }

    print_summary(report)

    if not args.no_save:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"Saved evaluation report to: {args.output}")


if __name__ == "__main__":
    main()
