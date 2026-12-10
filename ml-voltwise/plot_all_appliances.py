import argparse
from itertools import combinations
import json
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import joblib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Circle
from matplotlib.ticker import FuncFormatter
import numpy as np
import pandas as pd
from sklearn.decomposition import PCA

from nilm_disaggregator import compute_reactive_power, normalize_appliance_name

BASE_DIR = Path(__file__).resolve().parent
RAW_DIR = BASE_DIR / "data" / "raw"
WINDOWS_PATH = BASE_DIR / "data" / "processed" / "windows.csv"
MODEL_PATH = BASE_DIR / "artifacts" / "kmeans_pipeline.joblib"
PROFILES_PATH = BASE_DIR / "artifacts" / "cluster_profiles.csv"
EVAL_PATH = BASE_DIR / "artifacts" / "evaluation_metrics.json"
CENTROIDS_PATH = BASE_DIR / "artifacts" / "nilm_centroids.json"
GRAPHS_DIR = BASE_DIR / "artifacts" / "graphs"
APPLIANCE_GRAPHS_DIR = GRAPHS_DIR / "appliance_graphs"
COMPARISON_DIR = GRAPHS_DIR / "appliances_comparison_graph"
EVAL_METRICS_DIR = GRAPHS_DIR / "evaluation_metrics_graph"

CLUSTER_COLORS: List[str] = [
    "#1f77b4",
    "#17becf",
    "#2ca02c",
    "#ff7f0e",
    "#d62728",
    "#9467bd",
    "#8c564b",
    "#e377c2",
]

APPLIANCE_COLORS: Dict[str, str] = {
    "Air Conditioner": "#1f77b4",
    "Electric Fan": "#17becf",
    "Electric Iron": "#0f766e",
    "Electric Kettle": "#d62728",
    "Laptop": "#9467bd",
    "Light Bulb": "#bcbd22",
    "Phone Charger": "#e377c2",
    "Refrigerator": "#ff7f0e",
    "Rice Cooker": "#2ca02c",
    "Smart TV": "#8c564b",
}

SESSION_SECONDARY_COLORS: Dict[str, str] = {
    "Air Conditioner": "#5da5da",
    "Electric Fan": "#6dd5ed",
    "Electric Iron": "#2dd4bf",
    "Electric Kettle": "#f15854",
    "Laptop": "#b276b2",
    "Light Bulb": "#d4d44d",
    "Phone Charger": "#f17cb0",
    "Refrigerator": "#faa43a",
    "Rice Cooker": "#60bd68",
    "Smart TV": "#c49c94",
}


def load_grouped_datasets() -> Dict[str, List[Tuple[str, pd.DataFrame]]]:
    """Loads all raw CSVs and groups cleaned DataFrames by canonical appliance name."""
    csv_files = sorted(RAW_DIR.glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"No raw CSVs found in {RAW_DIR}")

    grouped: Dict[str, List[Tuple[str, pd.DataFrame]]] = {}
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

        df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True, errors="coerce")
        df = df.dropna(subset=["timestamp"]).sort_values("timestamp").reset_index(drop=True)
        if df.empty:
            continue

        df["elapsed_sec"] = (df["timestamp"] - df["timestamp"].iloc[0]).dt.total_seconds()
        df["elapsed_min"] = df["elapsed_sec"] / 60.0
        total_sec = df["elapsed_sec"].iloc[-1]
        df["progress_pct"] = (df["elapsed_sec"] / total_sec * 100.0) if total_sec > 0 else 0.0
        df["q_var"] = [
            compute_reactive_power(v, i, p)
            for v, i, p in zip(df["voltage_v"], df["current_a"], df["power_watts"])
        ]

        grouped.setdefault(app_name, []).append((file_path.name, df))

    return dict(sorted(grouped.items()))


def plot_individual_appliance(
    app_name: str,
    sessions: List[Tuple[str, pd.DataFrame]],
    out_dir: Path,
) -> Path:
    """Generates a 4-panel telemetry figure for a single canonical appliance."""
    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    fig, axes = plt.subplots(4, 1, figsize=(14, 15), sharex=True)

    primary_color = APPLIANCE_COLORS.get(app_name, "#1f77b4")
    secondary_color = SESSION_SECONDARY_COLORS.get(app_name, "#5da5da")
    line_styles = ["-", "--", "-."]

    combined_df = pd.concat([df for _, df in sessions], ignore_index=True)
    active_df = combined_df[combined_df["power_watts"] >= 5.0]
    if active_df.empty:
        active_df = combined_df

    mean_w = active_df["power_watts"].mean()
    peak_w = combined_df["power_watts"].max()
    mean_a = active_df["current_a"].mean()
    mean_pf = active_df["power_factor"].mean()

    fig.suptitle(
        f"VoltWise Telemetry Profile: {app_name}",
        fontsize=16,
        fontweight="bold",
        y=0.985,
    )
    fig.text(
        0.5,
        0.957,
        f"Active Mean: {mean_w:.1f} W  |  Peak: {peak_w:.1f} W  |  Mean Current: {mean_a:.3f} A  |  "
        f"Mean PF: {mean_pf:.2f}  |  Active Samples (>=5W): {len(active_df)} / {len(combined_df)}",
        ha="center",
        fontsize=10.5,
        color="#334155",
    )

    max_elapsed_min = max(df["elapsed_min"].max() for _, df in sessions)

    for idx, (fname, df) in enumerate(sessions):
        color = primary_color if idx == 0 else secondary_color
        ls = line_styles[idx % len(line_styles)]
        dur_min = df["elapsed_min"].iloc[-1]
        raw_tag = df["appliance"].iloc[0] if "appliance" in df.columns else app_name
        label = f"Run {idx + 1}: {raw_tag} ({dur_min:.1f} min, {len(df)} rows)"

        axes[0].plot(df["elapsed_min"], df["power_watts"], label=label, color=color, linestyle=ls, linewidth=1.5, alpha=0.9)
        axes[1].plot(df["elapsed_min"], df["current_a"], label=label, color=color, linestyle=ls, linewidth=1.5, alpha=0.9)
        axes[2].plot(df["elapsed_min"], df["power_factor"], label=label, color=color, linestyle=ls, linewidth=1.4, alpha=0.88)
        axes[3].plot(df["elapsed_min"], df["voltage_v"], label=label, color=color, linestyle=ls, linewidth=1.2, alpha=0.85)

    # Annotate global peak power safely inside axis bounds
    peak_session_idx = max(range(len(sessions)), key=lambda i: sessions[i][1]["power_watts"].max())
    peak_df = sessions[peak_session_idx][1]
    peak_row = peak_df.loc[peak_df["power_watts"].idxmax()]
    peak_x = float(peak_row["elapsed_min"])
    peak_y = float(peak_row["power_watts"])

    x_offset = -max_elapsed_min * 0.16 if peak_x > max_elapsed_min * 0.65 else max_elapsed_min * 0.05
    y_span = max(peak_y, 1.0)
    axes[0].set_ylim(-0.05 * y_span, y_span * 1.18)
    axes[0].annotate(
        f"Peak: {peak_y:.1f} W ({float(peak_row['current_a']):.2f} A)",
        xy=(peak_x, peak_y),
        xytext=(max(0.0, peak_x + x_offset), peak_y * 1.05),
        arrowprops=dict(facecolor=primary_color, edgecolor=primary_color, shrink=0.05, width=1.2, headwidth=7),
        fontsize=9.5,
        fontweight="bold",
        color="#0f172a",
        bbox=dict(boxstyle="round,pad=0.25", fc="white", ec=primary_color, alpha=0.88),
    )

    axes[0].set_ylabel("Power (Watts)", fontsize=11, fontweight="bold")
    axes[0].set_title("Active Power Consumption (Watts)", fontsize=12, fontweight="bold")
    axes[0].legend(loc="upper right", frameon=True, fontsize=9)
    axes[0].grid(True, linestyle="--", alpha=0.55)

    axes[1].set_ylabel("Current (Amps)", fontsize=11, fontweight="bold")
    axes[1].set_title("Load Current (Amperes)", fontsize=12, fontweight="bold")
    axes[1].legend(loc="upper right", frameon=True, fontsize=9)
    axes[1].grid(True, linestyle="--", alpha=0.55)

    axes[2].set_ylabel("Power Factor", fontsize=11, fontweight="bold")
    axes[2].set_title("Power Factor (0 to 1)", fontsize=12, fontweight="bold")
    axes[2].set_ylim(-0.05, 1.08)
    axes[2].legend(loc="lower right", frameon=True, fontsize=9)
    axes[2].grid(True, linestyle="--", alpha=0.55)

    axes[3].set_xlabel("Elapsed Recording Time (Minutes)", fontsize=11, fontweight="bold")
    axes[3].set_ylabel("Voltage (Volts)", fontsize=11, fontweight="bold")
    axes[3].set_title("AC Line Voltage Stability (Volts)", fontsize=12, fontweight="bold")
    axes[3].legend(loc="lower right", frameon=True, fontsize=9)
    axes[3].grid(True, linestyle="--", alpha=0.55)

    plt.tight_layout(rect=[0, 0.01, 1, 0.945])

    slug = app_name.lower().replace(" ", "_")
    out_path = out_dir / f"appliance_{slug}.png"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    plt.savefig(out_path, dpi=300, bbox_inches="tight")
    plt.close(fig)
    return out_path


def _pick_representative_session(
    app_name: str,
    sessions: List[Tuple[str, pd.DataFrame]],
) -> Tuple[str, pd.DataFrame]:
    """Selects the longest session (or the session capturing peak inrush for AC)."""
    if app_name == "Air Conditioner":
        return max(sessions, key=lambda item: item[1]["power_watts"].max())
    return max(sessions, key=lambda item: len(item[1]))


def plot_combined_telemetry(
    grouped: Dict[str, List[Tuple[str, pd.DataFrame]]],
    out_dir: Path,
) -> Path:
    """Generates a 4-panel combined comparison across all trained appliances."""
    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    fig, axes = plt.subplots(4, 1, figsize=(15, 16), sharex=True)
    fig.suptitle(
        f"VoltWise All-Appliances Electrical Telemetry Comparison ({len(grouped)} Appliances)",
        fontsize=16,
        fontweight="bold",
        y=0.985,
    )

    handles = []
    labels = []

    for app_name, sessions in grouped.items():
        _, df = _pick_representative_session(app_name, sessions)
        color = APPLIANCE_COLORS.get(app_name, "#333333")
        dur_min = df["elapsed_min"].iloc[-1]
        active = df[df["power_watts"] >= 5.0]
        mean_w = active["power_watts"].mean() if not active.empty else df["power_watts"].mean()
        label = f"{app_name} (~{mean_w:.0f} W, {dur_min:.1f}m)"

        line, = axes[0].plot(df["progress_pct"], df["power_watts"], label=label, color=color, linewidth=1.6, alpha=0.88)
        axes[1].plot(df["progress_pct"], df["current_a"], color=color, linewidth=1.5, alpha=0.88)
        axes[2].plot(df["progress_pct"], df["power_factor"], color=color, linewidth=1.35, alpha=0.82)
        axes[3].plot(df["progress_pct"], df["voltage_v"], color=color, linewidth=1.15, alpha=0.75)

        handles.append(line)
        labels.append(label)

    num_fmt = FuncFormatter(lambda x, _: f"{x:g}")

    axes[0].set_yscale("symlog", linthresh=10)
    axes[0].set_yticks([0, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 4000])
    axes[0].yaxis.set_major_formatter(num_fmt)
    axes[0].set_ylim(-0.5, 4800)
    axes[0].set_ylabel("Power (W, symlog)", fontsize=11, fontweight="bold")
    axes[0].set_title("Active Power Consumption (Watts — Symlog Scale)", fontsize=12, fontweight="bold")
    axes[0].grid(True, linestyle="--", alpha=0.55)

    axes[1].set_yscale("symlog", linthresh=0.1)
    axes[1].set_yticks([0, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20])
    axes[1].yaxis.set_major_formatter(num_fmt)
    axes[1].set_ylim(-0.02, 24)
    axes[1].set_ylabel("Current (A, symlog)", fontsize=11, fontweight="bold")
    axes[1].set_title("Load Current (Amperes — Symlog Scale)", fontsize=12, fontweight="bold")
    axes[1].grid(True, linestyle="--", alpha=0.55)

    axes[2].set_ylim(-0.05, 1.08)
    axes[2].set_ylabel("Power Factor", fontsize=11, fontweight="bold")
    axes[2].set_title("Power Factor (0 to 1)", fontsize=12, fontweight="bold")
    axes[2].grid(True, linestyle="--", alpha=0.55)

    axes[3].set_xlabel("Normalized Recording Progress (% of Session Duration)", fontsize=11, fontweight="bold")
    axes[3].set_ylabel("Voltage (Volts)", fontsize=11, fontweight="bold")
    axes[3].set_title("AC Line Voltage Stability (Volts)", fontsize=12, fontweight="bold")
    axes[3].set_xlim(0, 100)
    axes[3].grid(True, linestyle="--", alpha=0.55)

    fig.legend(
        handles,
        labels,
        loc="upper center",
        bbox_to_anchor=(0.5, 0.962),
        ncol=3 if len(grouped) > 8 else 4,
        frameon=True,
        fontsize=9.3,
    )

    plt.tight_layout(rect=[0, 0.01, 1, 0.895 if len(grouped) > 8 else 0.91])
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "all_appliances_combined.png"
    plt.savefig(out_path, dpi=300, bbox_inches="tight")
    plt.close(fig)
    return out_path


def plot_nilm_power_plane(
    grouped: Dict[str, List[Tuple[str, pd.DataFrame]]],
    centroids_path: Path,
    out_dir: Path,
) -> Path:
    """Generates the NILM P-vs-Q Power-Plane cluster map (full + zoomed low-power view)."""
    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    fig, (ax_full, ax_zoom) = plt.subplots(1, 2, figsize=(16, 7.5))
    fig.suptitle(
        "VoltWise NILM Power-Plane Map: Active Power (P) vs Reactive Power (Q) & Centroid Radii",
        fontsize=15,
        fontweight="bold",
        y=0.98,
    )

    centroids = json.loads(centroids_path.read_text(encoding="utf-8"))

    # Scatter active raw samples (>= 5W) for every appliance
    for app_name, sessions in grouped.items():
        combined = pd.concat([df for _, df in sessions], ignore_index=True)
        active = combined[combined["power_watts"] >= 5.0]
        if active.empty:
            continue
        color = APPLIANCE_COLORS.get(app_name, "#333333")

        ax_full.scatter(
            active["power_watts"],
            active["q_var"],
            s=10,
            alpha=0.22,
            color=color,
            label=f"{app_name} ({len(active)})",
            edgecolors="none",
        )
        low_mask = (active["power_watts"] <= 125) & (active["q_var"] <= 115)
        if low_mask.any():
            low_pts = active[low_mask]
            ax_zoom.scatter(
                low_pts["power_watts"],
                low_pts["q_var"],
                s=12,
                alpha=0.25,
                color=color,
                edgecolors="none",
            )

    # Label offsets tuned for readability
    full_label_offsets = {
        "Air Conditioner": (-120, 95),
        "Electric Iron (Mode 1)": (65, 115),
        "Electric Iron (Mode 2)": (-55, 125),
        "Electric Kettle": (-220, 75),
        "Rice Cooker": (35, 55),
        "Refrigerator (Mode 2)": (45, -75),
    }
    zoom_label_offsets = {
        "Phone Charger": (6, -7),
        "Light Bulb": (-4, 8),
        "Electric Fan": (5, -4),
        "Laptop (Mode 1)": (5, 7),
        "Laptop (Mode 2)": (-13, 12),
        "Refrigerator (Mode 1)": (-2, -14),
        "Smart TV (Mode 1)": (4, 15),
        "Smart TV (Mode 2)": (-28, 22),
    }

    for c in centroids:
        cat = c["category"]
        name = c["appliance"]
        mu_p = c["mu_p"]
        mu_q = c["mu_q"]
        r_max = c["tolerance_radius"]
        color = APPLIANCE_COLORS.get(cat, "#111111")

        # Full plane
        ax_full.scatter([mu_p], [mu_q], marker="*", s=180, color=color, edgecolors="#0f172a", linewidths=0.8, zorder=6)
        ax_full.add_patch(
            Circle((mu_p, mu_q), r_max, fill=False, edgecolor=color, linestyle="--", linewidth=1.3, alpha=0.85, zorder=5)
        )
        if name in full_label_offsets:
            dx, dy = full_label_offsets[name]
            ax_full.annotate(
                f"{name}\n({mu_p:.0f}W, {mu_q:.0f} VAR)",
                xy=(mu_p, mu_q),
                xytext=(mu_p + dx, mu_q + dy),
                arrowprops=dict(arrowstyle="-", color="#475569", lw=0.8),
                fontsize=8.5,
                fontweight="bold",
                color="#0f172a",
                bbox=dict(boxstyle="round,pad=0.2", fc="white", ec=color, alpha=0.88),
                zorder=7,
            )

        # Zoomed low-power plane
        if mu_p <= 125 and mu_q <= 115:
            ax_zoom.scatter([mu_p], [mu_q], marker="*", s=190, color=color, edgecolors="#0f172a", linewidths=0.8, zorder=6)
            ax_zoom.add_patch(
                Circle((mu_p, mu_q), r_max, fill=False, edgecolor=color, linestyle="--", linewidth=1.3, alpha=0.85, zorder=5)
            )
            dx, dy = zoom_label_offsets.get(name, (4, 5))
            ax_zoom.annotate(
                f"{name} ({mu_p:.1f}W, {mu_q:.1f} VAR)",
                xy=(mu_p, mu_q),
                xytext=(max(1.0, mu_p + dx), max(0.5, mu_q + dy)),
                arrowprops=dict(arrowstyle="-", color="#475569", lw=0.8),
                fontsize=8.5,
                fontweight="bold",
                color="#0f172a",
                bbox=dict(boxstyle="round,pad=0.2", fc="white", ec=color, alpha=0.88),
                zorder=7,
            )

    ax_full.set_xlim(-50, 2350)
    ax_full.set_ylim(-40, 620)
    ax_full.set_xlabel("Active Power P (Watts)", fontsize=11, fontweight="bold")
    ax_full.set_ylabel("Reactive Power Q (VAR)", fontsize=11, fontweight="bold")
    ax_full.set_title(f"Full Power Plane (All {len(centroids)} Centroids & Tolerance Radii)", fontsize=12, fontweight="bold")
    leg = ax_full.legend(loc="upper right", frameon=True, fontsize=8.5, markerscale=1.8)
    for lh in leg.legend_handles:
        lh.set_alpha(0.95)
    ax_full.grid(True, linestyle="--", alpha=0.55)

    ax_zoom.set_xlim(-3, 128)
    ax_zoom.set_ylim(-3, 115)
    ax_zoom.set_xlabel("Active Power P (Watts)", fontsize=11, fontweight="bold")
    ax_zoom.set_ylabel("Reactive Power Q (VAR)", fontsize=11, fontweight="bold")
    ax_zoom.set_title("Zoomed Low-Power Region (0–125 W, 0–110 VAR)", fontsize=12, fontweight="bold")
    ax_zoom.grid(True, linestyle="--", alpha=0.55)

    plt.tight_layout(rect=[0, 0.01, 1, 0.93])
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "all_appliances_power_plane_nilm.png"
    plt.savefig(out_path, dpi=300, bbox_inches="tight")
    plt.close(fig)
    return out_path


def _active_summary(df: pd.DataFrame) -> Tuple[float, float, float, float, float]:
    """Returns (active_mean_w, peak_w, active_mean_a, active_mean_pf, duration_min)."""
    active = df[df["power_watts"] >= 5.0]
    if active.empty:
        active = df
    return (
        float(active["power_watts"].mean()),
        float(df["power_watts"].max()),
        float(active["current_a"].mean()),
        float(active["power_factor"].mean()),
        float(df["elapsed_min"].iloc[-1]),
    )


def plot_pairwise_comparison(
    app_a: str,
    df_a: pd.DataFrame,
    app_b: str,
    df_b: pd.DataFrame,
    out_dir: Path,
) -> Path:
    """Generates a 4-panel pairwise telemetry comparison graph for two appliances."""
    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    fig, axes = plt.subplots(4, 1, figsize=(14, 15), sharex=True)

    color_a = APPLIANCE_COLORS.get(app_a, "#1f77b4")
    color_b = APPLIANCE_COLORS.get(app_b, "#ff7f0e")

    mean_wa, peak_wa, mean_aa, mean_pfa, dur_a = _active_summary(df_a)
    mean_wb, peak_wb, mean_ab, mean_pfb, dur_b = _active_summary(df_b)

    use_progress = max(dur_a, dur_b) / max(min(dur_a, dur_b), 0.1) > 2.5
    x_col = "progress_pct" if use_progress else "elapsed_min"
    x_label = (
        "Normalized Recording Progress (% of Session Duration)"
        if use_progress
        else "Elapsed Recording Time (Minutes)"
    )

    use_symlog = max(peak_wa, peak_wb) / max(min(mean_wa, mean_wb), 1.0) > 10.0

    label_a = f"{app_a} (~{mean_wa:.1f} W, {dur_a:.1f}m)"
    label_b = f"{app_b} (~{mean_wb:.1f} W, {dur_b:.1f}m)"

    fig.suptitle(
        f"VoltWise Comparison: {app_a} vs {app_b}",
        fontsize=16,
        fontweight="bold",
        y=0.985,
    )
    fig.text(
        0.5,
        0.957,
        f"{app_a}: Mean {mean_wa:.1f} W | Peak {peak_wa:.1f} W | PF {mean_pfa:.2f}   ||   "
        f"{app_b}: Mean {mean_wb:.1f} W | Peak {peak_wb:.1f} W | PF {mean_pfb:.2f}",
        ha="center",
        fontsize=10.5,
        color="#334155",
    )

    axes[0].plot(df_a[x_col], df_a["power_watts"], label=label_a, color=color_a, linewidth=1.6, alpha=0.9)
    axes[0].plot(df_b[x_col], df_b["power_watts"], label=label_b, color=color_b, linewidth=1.6, alpha=0.9)

    axes[1].plot(df_a[x_col], df_a["current_a"], label=label_a, color=color_a, linewidth=1.5, alpha=0.9)
    axes[1].plot(df_b[x_col], df_b["current_a"], label=label_b, color=color_b, linewidth=1.5, alpha=0.9)

    axes[2].plot(df_a[x_col], df_a["power_factor"], label=label_a, color=color_a, linewidth=1.4, alpha=0.88)
    axes[2].plot(df_b[x_col], df_b["power_factor"], label=label_b, color=color_b, linewidth=1.4, alpha=0.88)

    axes[3].plot(df_a[x_col], df_a["voltage_v"], label=label_a, color=color_a, linewidth=1.2, alpha=0.85)
    axes[3].plot(df_b[x_col], df_b["voltage_v"], label=label_b, color=color_b, linewidth=1.2, alpha=0.85)

    num_fmt = FuncFormatter(lambda x, _: f"{x:g}")

    if use_symlog:
        axes[0].set_yscale("symlog", linthresh=10)
        axes[0].set_yticks([0, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 4000])
        axes[0].yaxis.set_major_formatter(num_fmt)
        axes[0].set_ylim(-0.5, max(4800, max(peak_wa, peak_wb) * 1.25))
        axes[0].set_ylabel("Power (W, symlog)", fontsize=11, fontweight="bold")
        axes[0].set_title("Active Power Consumption (Watts — Symlog Scale)", fontsize=12, fontweight="bold")

        axes[1].set_yscale("symlog", linthresh=0.1)
        axes[1].set_yticks([0, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20])
        axes[1].yaxis.set_major_formatter(num_fmt)
        axes[1].set_ylim(-0.02, 24)
        axes[1].set_ylabel("Current (A, symlog)", fontsize=11, fontweight="bold")
        axes[1].set_title("Load Current (Amperes — Symlog Scale)", fontsize=12, fontweight="bold")
    else:
        max_p = max(peak_wa, peak_wb, 1.0)
        axes[0].set_ylim(-0.05 * max_p, max_p * 1.22)
        axes[0].set_ylabel("Power (Watts)", fontsize=11, fontweight="bold")
        axes[0].set_title("Active Power Consumption (Watts)", fontsize=12, fontweight="bold")

        max_c = max(float(df_a["current_a"].max()), float(df_b["current_a"].max()), 0.05)
        axes[1].set_ylim(-0.05 * max_c, max_c * 1.2)
        axes[1].set_ylabel("Current (Amps)", fontsize=11, fontweight="bold")
        axes[1].set_title("Load Current (Amperes)", fontsize=12, fontweight="bold")

    # Annotate peaks with staggered offsets so boxes don't collide
    max_x = 100.0 if use_progress else max(dur_a, dur_b, 1.0)
    peak_items = [
        (app_a, df_a, color_a, 0.04, 1.06),
        (app_b, df_b, color_b, 0.08, 0.85 if abs(peak_wa - peak_wb) / max(peak_wa, peak_wb, 1.0) < 0.25 else 1.06),
    ]
    for app_label, df_item, col, frac_shift, y_mult in peak_items:
        row = df_item.loc[df_item["power_watts"].idxmax()]
        px = float(row[x_col])
        py = float(row["power_watts"])
        tx = px - max_x * (0.18 + frac_shift * 0.5) if px > max_x * 0.62 else px + max_x * frac_shift
        tx = max(0.0, min(max_x * 0.85, tx))
        ty = py * y_mult if not use_symlog else max(py * y_mult, 1.0)
        axes[0].annotate(
            f"{app_label} Peak: {py:.1f} W",
            xy=(px, py),
            xytext=(tx, ty),
            arrowprops=dict(facecolor=col, edgecolor=col, shrink=0.05, width=1.1, headwidth=6),
            fontsize=8.5,
            fontweight="bold",
            color="#0f172a",
            bbox=dict(boxstyle="round,pad=0.22", fc="white", ec=col, alpha=0.88),
        )

    axes[0].legend(loc="upper right", frameon=True, fontsize=9)
    axes[0].grid(True, linestyle="--", alpha=0.55)

    axes[1].legend(loc="upper right", frameon=True, fontsize=9)
    axes[1].grid(True, linestyle="--", alpha=0.55)

    axes[2].set_ylabel("Power Factor", fontsize=11, fontweight="bold")
    axes[2].set_title("Power Factor (0 to 1)", fontsize=12, fontweight="bold")
    axes[2].set_ylim(-0.05, 1.08)
    axes[2].legend(loc="lower right", frameon=True, fontsize=9)
    axes[2].grid(True, linestyle="--", alpha=0.55)

    axes[3].set_xlabel(x_label, fontsize=11, fontweight="bold")
    axes[3].set_ylabel("Voltage (Volts)", fontsize=11, fontweight="bold")
    axes[3].set_title("AC Line Voltage Stability (Volts)", fontsize=12, fontweight="bold")
    if use_progress:
        axes[3].set_xlim(0, 100)
    axes[3].legend(loc="lower right", frameon=True, fontsize=9)
    axes[3].grid(True, linestyle="--", alpha=0.55)

    plt.tight_layout(rect=[0, 0.01, 1, 0.945])

    slug_a = app_a.lower().replace(" ", "_")
    slug_b = app_b.lower().replace(" ", "_")
    out_path = out_dir / f"{slug_a}_vs_{slug_b}.png"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    plt.savefig(out_path, dpi=200, bbox_inches="tight")
    plt.close(fig)
    return out_path


def plot_all_pairwise_comparisons(
    grouped: Dict[str, List[Tuple[str, pd.DataFrame]]],
    out_dir: Path,
    only_appliance: Optional[str] = None,
) -> List[Path]:
    """Generates unique pairwise comparison graphs (all pairs, or filtered to one appliance)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    reps = {
        app_name: _pick_representative_session(app_name, sessions)[1]
        for app_name, sessions in grouped.items()
    }
    generated: List[Path] = []
    for app_a, app_b in combinations(sorted(reps.keys()), 2):
        if only_appliance and only_appliance not in (app_a, app_b):
            continue
        path = plot_pairwise_comparison(app_a, reps[app_a], app_b, reps[app_b], out_dir)
        generated.append(path)
        print(f"Generated pairwise comparison: {path.name}")
    return generated


def plot_kmeans_clusters(out_dir: Path) -> Path:
    """Generates a 4-panel K-Means clustering & anomaly visualization."""
    artifact = joblib.load(MODEL_PATH)
    windows = pd.read_csv(WINDOWS_PATH)
    profiles = pd.read_csv(PROFILES_PATH).set_index("cluster")
    eval_metrics = json.loads(EVAL_PATH.read_text(encoding="utf-8"))

    pipeline = artifact["pipeline"]
    features = artifact["features"]
    best_k = int(artifact["best_k"])
    threshold = float(artifact["distance_threshold"])
    sil_score = float(artifact["silhouette_score"])

    X_scaled = pipeline.named_steps["scaler"].transform(windows[features])
    centers_scaled = pipeline.named_steps["kmeans"].cluster_centers_

    pca = PCA(n_components=2, random_state=42)
    X_pca = pca.fit_transform(X_scaled)
    centers_pca = pca.transform(centers_scaled)
    var1, var2 = pca.explained_variance_ratio_ * 100.0

    is_anom = windows["is_anomaly"].astype(str).str.lower() == "true"
    clusters = windows["cluster"].astype(int).to_numpy()

    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    fig, axes = plt.subplots(2, 2, figsize=(16, 13))
    ax_pca, ax_elec = axes[0, 0], axes[0, 1]
    ax_sweep, ax_dist = axes[1, 0], axes[1, 1]

    fig.suptitle(
        f"VoltWise K-Means Clustering & Anomaly Analysis (K = {best_k}, N = {len(windows)} Windows, Silhouette = {sil_score:.4f})",
        fontsize=15.5,
        fontweight="bold",
        y=0.985,
    )

    legend_handles = []
    legend_labels = []

    for c in range(best_k):
        mask = clusters == c
        color = CLUSTER_COLORS[c % len(CLUSTER_COLORS)]
        dom_app = str(profiles.loc[c, "dominant_appliance"]) if c in profiles.index else f"Cluster {c}"
        cnt = int(mask.sum())
        lbl = f"C{c}: {dom_app} (n={cnt})"

        sc = ax_pca.scatter(
            X_pca[mask, 0],
            X_pca[mask, 1],
            s=22,
            alpha=0.68,
            color=color,
            edgecolors="none",
            label=lbl,
            zorder=3,
        )
        legend_handles.append(sc)
        legend_labels.append(lbl)

        ax_elec.scatter(
            windows.loc[mask, "power_mean"],
            windows.loc[mask, "power_factor_mean"],
            s=22,
            alpha=0.68,
            color=color,
            edgecolors="none",
            zorder=3,
        )

    # Overlay anomaly rings (> P95 distance)
    anom_sc = ax_pca.scatter(
        X_pca[is_anom, 0],
        X_pca[is_anom, 1],
        s=62,
        facecolors="none",
        edgecolors="#dc2626",
        linewidths=1.15,
        label=f"Anomaly > P95 ({int(is_anom.sum())})",
        zorder=5,
    )
    legend_handles.append(anom_sc)
    legend_labels.append(f"Anomaly > P95 ({int(is_anom.sum())})")

    ax_elec.scatter(
        windows.loc[is_anom, "power_mean"],
        windows.loc[is_anom, "power_factor_mean"],
        s=62,
        facecolors="none",
        edgecolors="#dc2626",
        linewidths=1.15,
        zorder=5,
    )

    # Plot cluster centroids & crisp tags
    for c in range(best_k):
        color = CLUSTER_COLORS[c % len(CLUSTER_COLORS)]
        cx, cy = float(centers_pca[c, 0]), float(centers_pca[c, 1])
        ax_pca.scatter([cx], [cy], marker="*", s=240, color=color, edgecolors="#0f172a", linewidths=0.9, zorder=7)
        ax_pca.annotate(
            f"C{c}",
            xy=(cx, cy),
            xytext=(6, 6),
            textcoords="offset points",
            fontsize=9,
            fontweight="bold",
            color="#0f172a",
            bbox=dict(boxstyle="round,pad=0.16", fc="white", ec=color, alpha=0.88),
            zorder=8,
        )

        if c in profiles.index:
            px = float(profiles.loc[c, "power_mean"])
            py = float(profiles.loc[c, "power_factor_mean"])
            ax_elec.scatter([px], [py], marker="*", s=240, color=color, edgecolors="#0f172a", linewidths=0.9, zorder=7)
            y_off = -14 if py > 0.94 else 7
            ax_elec.annotate(
                f"C{c}",
                xy=(px, py),
                xytext=(6, y_off),
                textcoords="offset points",
                fontsize=9,
                fontweight="bold",
                color="#0f172a",
                bbox=dict(boxstyle="round,pad=0.16", fc="white", ec=color, alpha=0.88),
                zorder=8,
            )

    ax_pca.set_xlabel(f"PCA Component 1 ({var1:.1f}% variance)", fontsize=11, fontweight="bold")
    ax_pca.set_ylabel(f"PCA Component 2 ({var2:.1f}% variance)", fontsize=11, fontweight="bold")
    ax_pca.set_title("2D PCA Projection of 10-Feature Scaled Windows", fontsize=12, fontweight="bold")
    ax_pca.grid(True, linestyle="--", alpha=0.55)

    num_fmt = FuncFormatter(lambda x, _: f"{x:g}")
    ax_elec.set_xscale("symlog", linthresh=10)
    ax_elec.set_xticks([0, 5, 10, 25, 50, 100, 250, 500, 1000, 2000])
    ax_elec.xaxis.set_major_formatter(num_fmt)
    ax_elec.set_xlim(-0.5, 2500)
    ax_elec.set_ylim(-0.05, 1.08)
    ax_elec.set_xlabel("Mean Active Power (W, symlog)", fontsize=11, fontweight="bold")
    ax_elec.set_ylabel("Mean Power Factor", fontsize=11, fontweight="bold")
    ax_elec.set_title("Electrical Feature Space: Power vs Power Factor", fontsize=12, fontweight="bold")
    ax_elec.grid(True, linestyle="--", alpha=0.55)

    # Panel 3: K-Sweep Silhouette & Inertia (Elbow)
    k_sweep = eval_metrics["kmeans"]["k_sweep"]
    ks = [item["k"] for item in k_sweep]
    sils = [item["silhouette_score"] for item in k_sweep]
    inertias = [item["inertia"] for item in k_sweep]

    l1, = ax_sweep.plot(ks, sils, marker="o", color="#1f77b4", linewidth=2.0, label="Silhouette Score (higher = better)")
    ax_sweep.axvline(best_k, color="#dc2626", linestyle=":", linewidth=1.6, alpha=0.85)
    ax_sweep.scatter([best_k], [sil_score], marker="*", s=240, color="#dc2626", zorder=6)
    ax_sweep.annotate(
        f"Selected K={best_k}\n(Sil={sil_score:.4f})",
        xy=(best_k, sil_score),
        xytext=(-78, -28),
        textcoords="offset points",
        arrowprops=dict(arrowstyle="->", color="#dc2626", lw=1.1),
        fontsize=9,
        fontweight="bold",
        color="#991b1b",
        bbox=dict(boxstyle="round,pad=0.22", fc="white", ec="#dc2626", alpha=0.9),
    )
    ax_sweep.set_xlabel("Number of Clusters (K)", fontsize=11, fontweight="bold")
    ax_sweep.set_ylabel("Silhouette Score", fontsize=11, fontweight="bold", color="#1f77b4")
    ax_sweep.tick_params(axis="y", labelcolor="#1f77b4")
    ax_sweep.set_xticks(ks)
    ax_sweep.set_title("Model Selection: Silhouette Analysis & Elbow Curve", fontsize=12, fontweight="bold")
    ax_sweep.grid(True, linestyle="--", alpha=0.55)

    ax_inertia = ax_sweep.twinx()
    l2, = ax_inertia.plot(ks, inertias, marker="s", linestyle="--", color="#ff7f0e", linewidth=1.8, label="Inertia / SSE (Elbow)")
    ax_inertia.set_ylabel("Inertia (Within-Cluster SSE)", fontsize=11, fontweight="bold", color="#ff7f0e")
    ax_inertia.tick_params(axis="y", labelcolor="#ff7f0e")
    ax_inertia.grid(False)
    ax_sweep.legend([l1, l2], [l1.get_label(), l2.get_label()], loc="lower left", frameon=True, fontsize=8.8)

    # Panel 4: Anomaly Distance Distribution
    dists = windows["anomaly_distance"].astype(float).to_numpy()
    bins = np.linspace(0.0, float(dists.max()) * 1.02, 42)
    ax_dist.hist(dists[~is_anom], bins=bins, color="#3b82f6", alpha=0.78, edgecolor="white", label=f"Normal ({int((~is_anom).sum())})")
    ax_dist.hist(dists[is_anom], bins=bins, color="#dc2626", alpha=0.85, edgecolor="white", label=f"Anomaly ({int(is_anom.sum())})")
    ax_dist.axvline(threshold, color="#991b1b", linestyle="--", linewidth=2.0, label=f"P95 Threshold = {threshold:.4f}")
    ax_dist.axvspan(threshold, float(dists.max()) * 1.05, color="#fecaca", alpha=0.25, zorder=1)
    ax_dist.set_xlim(0.0, float(dists.max()) * 1.03)
    ax_dist.set_xlabel("Euclidean Distance to Nearest Centroid (Scaled Space)", fontsize=11, fontweight="bold")
    ax_dist.set_ylabel("Window Count", fontsize=11, fontweight="bold")
    ax_dist.set_title(
        f"Anomaly Distance Distribution ({int(is_anom.sum())}/{len(windows)} = {is_anom.mean() * 100:.2f}% Flagged)",
        fontsize=12,
        fontweight="bold",
    )
    ax_dist.legend(loc="upper right", frameon=True, fontsize=9)
    ax_dist.grid(True, linestyle="--", alpha=0.55)

    fig.legend(
        legend_handles,
        legend_labels,
        loc="upper center",
        bbox_to_anchor=(0.5, 0.958),
        ncol=2,
        frameon=True,
        fontsize=9,
        markerscale=1.4,
    )

    plt.tight_layout(rect=[0, 0.01, 1, 0.875])
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "kmeans_clusters.png"
    plt.savefig(out_path, dpi=300, bbox_inches="tight")
    plt.close(fig)
    return out_path


def _draw_eval_per_appliance(ax, d: Dict) -> None:
    """Draws NILM per-appliance Precision, Recall, and F1 horizontal bars."""
    nilm = d["nilm"]
    nilm_bounded_in = nilm["in_sample"]["with_tolerance"]
    per_class = nilm_bounded_in["per_class"]
    sorted_apps = sorted(per_class.keys(), key=lambda k: per_class[k]["f1"], reverse=True)
    y_pos = np.arange(len(sorted_apps))
    bar_h = 0.26

    prec_vals = [per_class[a]["precision"] for a in sorted_apps]
    rec_vals = [per_class[a]["recall"] for a in sorted_apps]
    f1_vals = [per_class[a]["f1"] for a in sorted_apps]
    y_labels = [f"{a}\n(n={per_class[a]['support']})" for a in sorted_apps]

    b_p = ax.barh(y_pos - bar_h, prec_vals, height=bar_h, color="#2563eb", label="Precision")
    b_r = ax.barh(y_pos, rec_vals, height=bar_h, color="#10b981", label="Recall")
    b_f = ax.barh(y_pos + bar_h, f1_vals, height=bar_h, color="#f59e0b", label="F1-Score")

    for bars in (b_p, b_r, b_f):
        for bar in bars:
            w = bar.get_width()
            ax.text(w + 0.012, bar.get_y() + bar.get_height() / 2, f"{w:.2f}", va="center", fontsize=7.5, color="#0f172a")

    ax.set_yticks(y_pos)
    ax.set_yticklabels(y_labels, fontsize=9, fontweight="bold")
    ax.set_ylim(len(sorted_apps) + 0.35, -0.6)
    ax.set_xlim(0.0, 1.15)
    ax.set_xlabel("Score (0.00 to 1.00)", fontsize=11, fontweight="bold")
    ax.set_title(
        f"NILM Per-Appliance Performance (Bounded, N={nilm['n_active_samples']}, {nilm_bounded_in['unregistered_count']} Unreg)",
        fontsize=11.5,
        fontweight="bold",
    )
    ax.legend(loc="lower right", ncol=3, frameon=True, fontsize=8.8)
    ax.grid(True, axis="x", linestyle="--", alpha=0.55)


def _draw_eval_confusion_matrix(fig, ax, d: Dict) -> None:
    """Draws NILM 5-fold out-of-sample confusion matrix heatmap."""
    nilm = d["nilm"]
    classes = nilm["classes"]
    cm_dict = nilm["cross_validation"]["unbounded"]["oof_overall"]["confusion_matrix"]
    M = np.array([[cm_dict[t][p] for p in classes] for t in classes], dtype=float)
    row_sums = np.maximum(M.sum(axis=1, keepdims=True), 1.0)
    M_pct = (M / row_sums) * 100.0

    ax.grid(False)
    im = ax.imshow(M_pct, cmap="Blues", vmin=0, vmax=100, aspect="auto")
    cbar = fig.colorbar(im, ax=ax, fraction=0.046, pad=0.03)
    cbar.set_label("% of True Class", fontsize=9.5, fontweight="bold")

    short_labels = [c.replace("Air Conditioner", "Aircon").replace("Electric Kettle", "Kettle").replace("Electric Fan", "Fan").replace("Phone Charger", "Charger") for c in classes]
    ax.set_xticks(np.arange(len(classes)))
    ax.set_yticks(np.arange(len(classes)))
    ax.set_xticklabels(short_labels, rotation=32, ha="right", fontsize=8.8, fontweight="bold")
    ax.set_yticklabels(short_labels, fontsize=8.8, fontweight="bold")

    for i in range(len(classes)):
        for j in range(len(classes)):
            cnt = int(M[i, j])
            pct = M_pct[i, j]
            if cnt == 0:
                ax.text(j, i, "0", ha="center", va="center", fontsize=7.8, color="#94a3b8")
            else:
                txt_col = "white" if pct >= 55.0 else "#0f172a"
                ax.text(j, i, f"{cnt}\n({pct:.1f}%)", ha="center", va="center", fontsize=7.2, fontweight="bold", color=txt_col)

    ax.set_xlabel("Predicted Appliance", fontsize=11, fontweight="bold")
    ax.set_ylabel("True Appliance", fontsize=11, fontweight="bold")
    ax.set_title("NILM 5-Fold Out-of-Sample Confusion Matrix (Unbounded OOF)", fontsize=11.5, fontweight="bold")


def _draw_eval_cv_stability(ax, d: Dict) -> None:
    """Draws NILM 5-fold cross-validation accuracy and macro F1 stability."""
    nilm_bounded_cv = d["nilm"]["cross_validation"]["with_tolerance"]
    nilm_unbounded_cv = d["nilm"]["cross_validation"]["unbounded"]
    b_sum = nilm_bounded_cv["summary"]
    u_sum = nilm_unbounded_cv["summary"]
    b_folds = nilm_bounded_cv["folds"]
    u_folds = nilm_unbounded_cv["folds"]
    fold_nums = [f["fold"] for f in b_folds]

    ax.plot(
        fold_nums,
        [f["accuracy"] * 100 for f in b_folds],
        marker="o",
        linewidth=2.0,
        color="#2563eb",
        label=f"Bounded Accuracy ({b_sum['accuracy']['mean']*100:.2f}% ± {b_sum['accuracy']['std']*100:.2f}%)",
    )
    ax.plot(
        fold_nums,
        [f["macro_f1"] * 100 for f in b_folds],
        marker="s",
        linewidth=2.0,
        color="#10b981",
        label=f"Bounded Macro F1 ({b_sum['macro_f1']['mean']*100:.2f}% ± {b_sum['macro_f1']['std']*100:.2f}%)",
    )
    ax.plot(
        fold_nums,
        [f["accuracy"] * 100 for f in u_folds],
        marker="^",
        linestyle="--",
        linewidth=1.8,
        color="#06b6d4",
        label=f"Unbounded Accuracy ({u_sum['accuracy']['mean']*100:.2f}% ± {u_sum['accuracy']['std']*100:.2f}%)",
    )
    ax.plot(
        fold_nums,
        [f["macro_f1"] * 100 for f in u_folds],
        marker="D",
        linestyle="--",
        linewidth=1.8,
        color="#f97316",
        label=f"Unbounded Macro F1 ({u_sum['macro_f1']['mean']*100:.2f}% ± {u_sum['macro_f1']['std']*100:.2f}%)",
    )

    ax.set_xticks(fold_nums)
    ax.set_xticklabels([f"Fold {n}" for n in fold_nums], fontsize=9.5, fontweight="bold")
    ax.set_ylim(76, 96)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda y, _: f"{y:.0f}%"))
    ax.set_xlabel("Cross-Validation Fold", fontsize=11, fontweight="bold")
    ax.set_ylabel("Score (%)", fontsize=11, fontweight="bold")
    ax.set_title("NILM 5-Fold Stratified Cross-Validation Stability", fontsize=11.5, fontweight="bold")
    ax.legend(loc="lower right", frameon=True, fontsize=8.5)
    ax.grid(True, linestyle="--", alpha=0.55)


def _draw_eval_kmeans_quality(ax, d: Dict) -> None:
    """Draws K-Means in-sample vs 5-fold CV quality bars and summary info box."""
    km = d["kmeans"]
    km_int = km["internal_metrics"]
    km_ext = km["external_metrics"]
    km_anom = km["anomaly_stats"]
    km_cv = d["kmeans_cv"]["summary"]

    metric_names = ["Silhouette", "Davies-Bouldin\n(lower = better)", "Purity", "ARI", "NMI / V-Meas"]
    in_vals = [
        km_int["silhouette_score"],
        km_int["davies_bouldin_score"],
        km_ext["cluster_purity"],
        km_ext["adjusted_rand_score"],
        km_ext["normalized_mutual_info_score"],
    ]
    cv_means = [
        km_cv["silhouette_score"]["mean"],
        km_cv["davies_bouldin_score"]["mean"],
        np.nan,
        km_cv["adjusted_rand_score"]["mean"],
        km_cv["normalized_mutual_info_score"]["mean"],
    ]
    cv_stds = [
        km_cv["silhouette_score"]["std"],
        km_cv["davies_bouldin_score"]["std"],
        0.0,
        km_cv["adjusted_rand_score"]["std"],
        km_cv["normalized_mutual_info_score"]["std"],
    ]

    x_idx = np.arange(len(metric_names))
    bar_w = 0.34
    bars_in = ax.bar(x_idx - bar_w / 2, in_vals, width=bar_w, color="#1f77b4", label=f"In-Sample (N={km['n_samples']:,})")

    cv_plot_x = [x for x, m in zip(x_idx, cv_means) if not np.isnan(m)]
    cv_plot_m = [m for m in cv_means if not np.isnan(m)]
    cv_plot_s = [s for m, s in zip(cv_means, cv_stds) if not np.isnan(m)]
    bars_cv = ax.bar(
        np.array(cv_plot_x) + bar_w / 2,
        cv_plot_m,
        yerr=cv_plot_s,
        capsize=4,
        width=bar_w,
        color="#ff7f0e",
        alpha=0.9,
        label="5-Fold CV Mean ± Std",
    )

    max_bar_top = max(max(in_vals), max(m + s for m, s in zip(cv_plot_m, cv_plot_s)))
    y_top = max(0.96, max_bar_top * 1.24)
    label_pad = y_top * 0.015

    for bar in bars_in:
        h = bar.get_height()
        ax.text(bar.get_x() + bar.get_width() / 2, h + label_pad, f"{h:.3f}", ha="center", va="bottom", fontsize=8, fontweight="bold")
    for bar, std_v in zip(bars_cv, cv_plot_s):
        h = bar.get_height()
        ax.text(bar.get_x() + bar.get_width() / 2, h + std_v + label_pad, f"{h:.3f}", ha="center", va="bottom", fontsize=8, fontweight="bold")

    ax.set_xticks(x_idx)
    ax.set_xticklabels(metric_names, fontsize=9, fontweight="bold")
    ax.set_ylim(0, y_top)
    ax.set_ylabel("Metric Value", fontsize=11, fontweight="bold")
    ax.set_title(f"K-Means Clustering Quality (K={km['n_clusters']}): In-Sample vs 5-Fold CV", fontsize=11.5, fontweight="bold")
    ax.legend(loc="upper left", frameon=True, fontsize=8.8)
    ax.grid(True, axis="y", linestyle="--", alpha=0.55)

    info_text = (
        f"K = {km['n_clusters']}  |  Windows = {km['n_samples']}\n"
        f"Inertia = {km_int['inertia']:.1f}\n"
        f"Calinski-Harabasz = {km_int['calinski_harabasz_score']:.1f}\n"
        f"P95 Anomaly Cutoff = {km_anom['threshold']:.4f}\n"
        f"Flagged: {km_anom['flagged_count']}/{km_anom['total_count']} ({km_anom['flagged_rate']*100:.2f}% | CV {km_cv['heldout_anomaly_rate']['mean']*100:.2f}%)"
    )
    ax.text(
        0.98,
        0.97,
        info_text,
        transform=ax.transAxes,
        ha="right",
        va="top",
        fontsize=8.3,
        color="#0f172a",
        bbox=dict(boxstyle="round,pad=0.35", fc="#f8fafc", ec="#cbd5e1", alpha=0.95),
    )


def plot_evaluation_metrics(out_dir: Path) -> List[Path]:
    """Generates the 4-panel evaluation dashboard plus 4 individual standalone metric PNGs."""
    d = json.loads(EVAL_PATH.read_text(encoding="utf-8"))
    b_sum = d["nilm"]["cross_validation"]["with_tolerance"]["summary"]
    u_sum = d["nilm"]["cross_validation"]["unbounded"]["summary"]
    km = d["kmeans"]
    km_int = km["internal_metrics"]
    km_ext = km["external_metrics"]

    plt.style.use("seaborn-v0_8-whitegrid" if "seaborn-v0_8-whitegrid" in plt.style.available else "default")
    generated: List[Path] = []

    # 1. Combined 2x2 dashboard
    fig, axes = plt.subplots(2, 2, figsize=(17, 14))
    fig.suptitle(
        "VoltWise ML Evaluation Metrics Dashboard (K-Means + NILM 5-Fold Cross-Validation)",
        fontsize=16,
        fontweight="bold",
        y=0.985,
    )
    fig.text(
        0.5,
        0.958,
        f"NILM 5-Fold CV Bounded: Acc {b_sum['accuracy']['mean']*100:.2f}% ± {b_sum['accuracy']['std']*100:.2f}%, "
        f"Macro F1 {b_sum['macro_f1']['mean']*100:.2f}% ± {b_sum['macro_f1']['std']*100:.2f}%  |  "
        f"Unbounded: Acc {u_sum['accuracy']['mean']*100:.2f}% ± {u_sum['accuracy']['std']*100:.2f}%, "
        f"Macro F1 {u_sum['macro_f1']['mean']*100:.2f}% ± {u_sum['macro_f1']['std']*100:.2f}%  |  "
        f"K-Means K={km['n_clusters']}: Sil {km_int['silhouette_score']:.4f}, Purity {km_ext['cluster_purity']:.4f}",
        ha="center",
        fontsize=10.2,
        color="#334155",
    )

    _draw_eval_per_appliance(axes[0, 0], d)
    _draw_eval_confusion_matrix(fig, axes[0, 1], d)
    _draw_eval_cv_stability(axes[1, 0], d)
    _draw_eval_kmeans_quality(axes[1, 1], d)

    plt.tight_layout(rect=[0, 0.01, 1, 0.945])
    out_dir.mkdir(parents=True, exist_ok=True)
    combined_path = out_dir / "evaluation_metrics_report.png"
    plt.savefig(combined_path, dpi=300, bbox_inches="tight")
    plt.close(fig)
    generated.append(combined_path)

    # 2. Individual standalone metric PNGs
    standalone_specs = [
        ("eval_1_nilm_per_appliance.png", (10, 7.2), "VoltWise NILM Evaluation — Per-Appliance Precision, Recall & F1", lambda f, a: _draw_eval_per_appliance(a, d)),
        ("eval_2_nilm_confusion_matrix.png", (9.5, 8), "VoltWise NILM Evaluation — 5-Fold Out-of-Sample Confusion Matrix", lambda f, a: _draw_eval_confusion_matrix(f, a, d)),
        ("eval_3_nilm_cv_stability.png", (9.5, 6.5), "VoltWise NILM Evaluation — 5-Fold Cross-Validation Stability", lambda f, a: _draw_eval_cv_stability(a, d)),
        ("eval_4_kmeans_quality.png", (9.5, 6.8), "VoltWise K-Means Evaluation — Clustering Quality & Anomaly Stats", lambda f, a: _draw_eval_kmeans_quality(a, d)),
    ]

    for filename, figsize, suptitle, drawer in standalone_specs:
        fig_s, ax_s = plt.subplots(1, 1, figsize=figsize)
        fig_s.suptitle(suptitle, fontsize=13.5, fontweight="bold", y=0.98)
        drawer(fig_s, ax_s)
        plt.tight_layout(rect=[0, 0.01, 1, 0.94])
        path_s = out_dir / filename
        plt.savefig(path_s, dpi=300, bbox_inches="tight")
        plt.close(fig_s)
        generated.append(path_s)

    return generated


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate VoltWise appliance telemetry and comparison graphs")
    parser.add_argument(
        "--pairwise-only",
        action="store_true",
        help="Generate only the pairwise comparison graphs in artifacts/graphs/appliances_comparison_graph/",
    )
    parser.add_argument(
        "--only-appliance",
        type=str,
        default=None,
        help="When set, generate individual plot + pairwise comparisons only for this appliance (alongside updated combined/eval plots unless --pairwise-only).",
    )
    parser.add_argument(
        "--kmeans-only",
        action="store_true",
        help="Generate only the K-Means cluster visualization in artifacts/graphs/evaluation_metrics_graph/kmeans_clusters.png",
    )
    parser.add_argument(
        "--eval-only",
        action="store_true",
        help="Generate only the evaluation metrics graphs in artifacts/graphs/evaluation_metrics_graph/",
    )
    args = parser.parse_args()

    GRAPHS_DIR.mkdir(parents=True, exist_ok=True)
    APPLIANCE_GRAPHS_DIR.mkdir(parents=True, exist_ok=True)
    COMPARISON_DIR.mkdir(parents=True, exist_ok=True)
    EVAL_METRICS_DIR.mkdir(parents=True, exist_ok=True)
    generated: List[Path] = []

    if args.kmeans_only:
        kmeans_path = plot_kmeans_clusters(EVAL_METRICS_DIR)
        generated.append(kmeans_path)
        print(f"Generated K-Means plot:    {kmeans_path}")
        print(f"\nDone! Generated {len(generated)} graph in {EVAL_METRICS_DIR}")
        return

    if args.eval_only:
        eval_paths = plot_evaluation_metrics(EVAL_METRICS_DIR)
        generated.extend(eval_paths)
        for p in eval_paths:
            print(f"Generated Eval plot:       {p}")
        print(f"\nDone! Generated {len(generated)} graphs in {EVAL_METRICS_DIR}")
        return

    grouped = load_grouped_datasets()

    if not args.pairwise_only:
        for app_name, sessions in grouped.items():
            if args.only_appliance and app_name != args.only_appliance:
                continue
            path = plot_individual_appliance(app_name, sessions, APPLIANCE_GRAPHS_DIR)
            generated.append(path)
            print(f"Generated individual plot: {path}")

        combined_path = plot_combined_telemetry(grouped, APPLIANCE_GRAPHS_DIR)
        generated.append(combined_path)
        print(f"Generated combined plot:   {combined_path}")

        if CENTROIDS_PATH.exists():
            plane_path = plot_nilm_power_plane(grouped, CENTROIDS_PATH, EVAL_METRICS_DIR)
            generated.append(plane_path)
            print(f"Generated NILM plane plot: {plane_path}")

        if MODEL_PATH.exists() and WINDOWS_PATH.exists() and PROFILES_PATH.exists() and EVAL_PATH.exists():
            kmeans_path = plot_kmeans_clusters(EVAL_METRICS_DIR)
            generated.append(kmeans_path)
            print(f"Generated K-Means plot:    {kmeans_path}")

        if EVAL_PATH.exists():
            eval_paths = plot_evaluation_metrics(EVAL_METRICS_DIR)
            generated.extend(eval_paths)
            for p in eval_paths:
                print(f"Generated Eval plot:       {p}")

    pairwise_paths = plot_all_pairwise_comparisons(grouped, COMPARISON_DIR, only_appliance=args.only_appliance)
    generated.extend(pairwise_paths)

    print(f"\nDone! Generated {len(generated)} graphs ({len(pairwise_paths)} pairwise comparisons in {COMPARISON_DIR})")


if __name__ == "__main__":
    main()
