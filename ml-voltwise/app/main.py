from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
import time
from typing import Any, Dict, List, Optional

import joblib
import pandas as pd
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

# Ensure root directory of ml-voltwise is in sys.path
BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from feature_engineering import FEATURE_COLUMNS, build_live_feature_row
from nilm_disaggregator import (
    DEFAULT_CENTROIDS_FILE,
    NILMEventDisaggregator,
    compute_reactive_power,
)
from random_forest_anomaly import (
    DEFAULT_COMPARISON_PATH,
    DEFAULT_RF_MODEL_PATH,
    RF_FEATURE_COLUMNS,
    TRIP_CONFIDENCE_THRESHOLD,
    build_rf_single_row,
    infer_anomaly_subtype,
    train_and_compare as run_rf_training,
)
from train import train as run_training

MODEL_PATH = BASE_DIR / "artifacts" / "kmeans_pipeline.joblib"
PROFILES_PATH = BASE_DIR / "artifacts" / "cluster_profiles.csv"
CENTROIDS_PATH = BASE_DIR / "artifacts" / "nilm_centroids.json"
RF_MODEL_PATH = DEFAULT_RF_MODEL_PATH
COMPARISON_PATH = DEFAULT_COMPARISON_PATH

nilm_engine = NILMEventDisaggregator(centroids_file=CENTROIDS_PATH)

# Global state
model_state: Dict[str, Any] = {
    "loaded": False,
    "pipeline": None,
    "features": FEATURE_COLUMNS,
    "best_k": None,
    "distance_threshold": 1.5,
    "window_seconds": 30,
    "cluster_profiles": [],
    "trained_at": None,
}

rf_state: Dict[str, Any] = {
    "loaded": False,
    "model": None,
    "features": RF_FEATURE_COLUMNS,
    "alert_threshold": 0.50,
    "trip_threshold": TRIP_CONFIDENCE_THRESHOLD,
    "trained_at": None,
    "feature_importance": {},
}

# Live telemetry sliding buffers: { panel_id: [reading_dict, ...] }
telemetry_buffers: Dict[str, List[dict]] = {}
MIN_READINGS_FOR_INFERENCE = 3


def load_model_artifacts() -> bool:
    """Loads the trained model pipeline and cluster metadata."""
    if not MODEL_PATH.exists():
        print(f"[VoltWise ML] Warning: Model artifact not found at {MODEL_PATH}")
        return False

    try:
        artifact = joblib.load(MODEL_PATH)
        model_state["pipeline"] = artifact["pipeline"]
        model_state["features"] = artifact.get("features", FEATURE_COLUMNS)
        model_state["best_k"] = artifact.get("best_k", 0)
        model_state["distance_threshold"] = float(artifact.get("distance_threshold", 1.5))
        model_state["window_seconds"] = int(artifact.get("window_seconds", 30))
        model_state["cluster_profiles"] = artifact.get("cluster_profiles", [])
        model_state["trained_at"] = artifact.get("trained_at")
        model_state["loaded"] = True
        nilm_engine.load_centroids()
        print(f"[VoltWise ML] Successfully loaded model with K={model_state['best_k']} and {len(nilm_engine.centroids)} NILM centroids.")

        if RF_MODEL_PATH.exists():
            rf_art = joblib.load(RF_MODEL_PATH)
            rf_state["model"] = rf_art["model"]
            rf_state["features"] = rf_art.get("features", RF_FEATURE_COLUMNS)
            rf_state["alert_threshold"] = float(rf_art.get("alert_threshold", 0.50))
            rf_state["trip_threshold"] = float(rf_art.get("trip_threshold", TRIP_CONFIDENCE_THRESHOLD))
            rf_state["trained_at"] = rf_art.get("trained_at")
            rf_state["feature_importance"] = rf_art.get("feature_importance", {})
            rf_state["loaded"] = True
            print(f"[VoltWise ML] Loaded Random Forest anomaly classifier (trip_threshold={rf_state['trip_threshold']}).")
        return True
    except Exception as e:
        print(f"[VoltWise ML] Error loading model: {e}")
        return False


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: Load pre-trained model
    load_model_artifacts()
    yield
    # Shutdown: Clean up if needed
    telemetry_buffers.clear()


app = FastAPI(
    title="VoltWise KMeans Clustering ML API",
    description="Machine learning service for smart energy load clustering and anomaly detection using PZEM-004T telemetry.",
    version="1.0.0",
    lifespan=lifespan,
)

# Enable CORS for cross-service communication (backend API / app)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------
# Request / Response Schemas
# ---------------------------------------------------------

class TelemetryReading(BaseModel):
    panel_id: str = Field(default="main-panel", description="ID of the monitored panel or outlet")
    timestamp: Optional[datetime] = Field(default_factory=lambda: datetime.now(timezone.utc))
    voltage: float = Field(..., description="Voltage in Volts (e.g., 230.0)")
    current: float = Field(..., description="Current in Amperes (e.g., 2.5)")
    power: float = Field(..., description="Active power in Watts (e.g., 550.0)")
    energy_kwh: float = Field(..., description="Cumulative energy reading in kWh (e.g., 0.45)")
    frequency: float = Field(default=60.0, description="Grid frequency in Hz (e.g., 60.0)")
    power_factor: float = Field(default=0.9, description="Power factor between 0.0 and 1.0 (e.g., 0.85)")


class FeatureVectorInput(BaseModel):
    voltage_mean: float
    current_mean: float
    current_max: float
    power_mean: float
    power_max: float
    power_min: float
    power_std: float
    energy_delta_wh: float
    frequency_mean: float
    power_factor_mean: float


class TrainRequest(BaseModel):
    window_seconds: int = 30
    min_k: int = 2
    max_k: int = 8
    exact_k: Optional[int] = None


# ---------------------------------------------------------
# Helper Functions
# ---------------------------------------------------------

def get_cluster_meta(cluster_id: int) -> Dict[str, Any]:
    for cp in model_state.get("cluster_profiles", []):
        if cp.get("cluster") == cluster_id:
            return cp
    return {"cluster": cluster_id, "interpretation": f"Cluster {cluster_id}"}


def format_prediction_result(feature_df: pd.DataFrame) -> Dict[str, Any]:
    if not model_state["loaded"] or model_state["pipeline"] is None:
        raise HTTPException(
            status_code=503,
            detail="Model is not loaded. Train the model first via POST /train or python train.py."
        )

    pipeline = model_state["pipeline"]
    cluster = int(pipeline.predict(feature_df)[0])

    distances = pipeline.transform(feature_df)
    nearest_distance = float(distances.min(axis=1)[0])

    threshold = model_state["distance_threshold"]
    is_anomaly = nearest_distance > threshold

    cluster_info = get_cluster_meta(cluster)
    interpretation = cluster_info.get("interpretation", f"Cluster {cluster}")

    if is_anomaly:
        alert_level = "warning"
        message = f"Unusual electrical pattern detected (distance {nearest_distance:.2f} > threshold {threshold:.2f})."
    else:
        alert_level = "normal"
        message = f"Normal electrical pattern aligned with {interpretation}."

    return {
        "cluster": cluster,
        "interpretation": interpretation,
        "dominant_appliance": cluster_info.get("dominant_appliance", "Unknown"),
        "nearest_distance": round(nearest_distance, 4),
        "distance_threshold": round(threshold, 4),
        "is_anomaly": is_anomaly,
        "alert_level": alert_level,
        "message": message,
    }


# ---------------------------------------------------------
# API Routes
# ---------------------------------------------------------

@app.get("/")
def index():
    return {
        "service": "VoltWise ML Clustering Service",
        "model_type": "K-Means Unsupervised Clustering & Anomaly Detection",
        "status": "ready" if model_state["loaded"] else "model_not_trained",
        "clusters_count": model_state["best_k"],
        "trained_at": model_state["trained_at"],
        "docs_url": "/docs",
    }


class RFAnomalyInput(BaseModel):
    voltage: float = Field(..., description="RMS AC Voltage in Volts")
    current: float = Field(..., description="RMS Current in Amperes")
    power: float = Field(..., description="Active Power in Watts")
    power_factor: float = Field(default=0.9, description="Power factor (0.0 to 1.0)")
    frequency: float = Field(default=60.0, description="Line frequency in Hz")
    prev_power: Optional[float] = Field(default=None, description="Previous sample active power (W)")
    prev_current: Optional[float] = Field(default=None, description="Previous sample current (A)")


def predict_rf_anomaly(
    voltage: float,
    current: float,
    power: float,
    power_factor: float,
    frequency: float = 60.0,
    prev_power: Optional[float] = None,
    prev_current: Optional[float] = None,
) -> Optional[Dict[str, Any]]:
    if not rf_state["loaded"] or rf_state["model"] is None:
        return None
    df_row = build_rf_single_row(
        voltage=voltage,
        current=current,
        power=power,
        power_factor=power_factor,
        frequency=frequency,
        prev_power=prev_power,
        prev_current=prev_current,
    )
    t0 = time.perf_counter()
    prob = float(rf_state["model"].predict_proba(df_row)[0, 1])
    latency_ms = (time.perf_counter() - t0) * 1000.0
    is_anomaly = prob >= rf_state["alert_threshold"]
    meets_trip = prob >= rf_state["trip_threshold"]
    subtype = infer_anomaly_subtype(
        {"voltage": voltage, "current": current, "power": power},
        is_anomaly=is_anomaly,
    )
    if meets_trip:
        alert_level = "critical"
    elif is_anomaly:
        alert_level = "warning"
    else:
        alert_level = "normal"
    return {
        "model": "RandomForestClassifier",
        "anomaly_probability": round(prob, 4),
        "is_anomaly": is_anomaly,
        "meets_trip_threshold": meets_trip,
        "trip_threshold": rf_state["trip_threshold"],
        "suspected_subtype": subtype,
        "alert_level": alert_level,
        "latency_ms": round(latency_ms, 3),
    }


@app.get("/health")
def health_check():
    return {
        "status": "ok",
        "model_loaded": model_state["loaded"],
        "rf_model_loaded": rf_state["loaded"],
        "best_k": model_state["best_k"],
        "distance_threshold": model_state["distance_threshold"],
        "rf_trip_threshold": rf_state["trip_threshold"],
        "features": model_state["features"],
        "window_seconds": model_state["window_seconds"],
        "active_panel_buffers": list(telemetry_buffers.keys()),
    }


@app.post("/anomaly/rf")
def predict_rf_endpoint(req: RFAnomalyInput):
    """Runs supervised Random Forest anomaly detection on 8 telemetry features."""
    result = predict_rf_anomaly(
        voltage=req.voltage,
        current=req.current,
        power=req.power,
        power_factor=req.power_factor,
        frequency=req.frequency,
        prev_power=req.prev_power,
        prev_current=req.prev_current,
    )
    if result is None:
        raise HTTPException(
            status_code=503,
            detail="Random Forest model not loaded. Run `python random_forest_anomaly.py` first.",
        )
    return {"status": "success", "prediction": result}


@app.get("/anomaly/comparison")
def get_anomaly_comparison():
    """Returns the head-to-head benchmark comparing Random Forest vs. K-Means distance."""
    if not COMPARISON_PATH.exists():
        raise HTTPException(
            status_code=404,
            detail="Comparison report not found. Run `python random_forest_anomaly.py` first.",
        )
    with open(COMPARISON_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


@app.get("/clusters")
def get_clusters():
    if not model_state["loaded"]:
        raise HTTPException(status_code=503, detail="Model is not yet trained or loaded.")

    return {
        "best_k": model_state["best_k"],
        "distance_threshold": model_state["distance_threshold"],
        "clusters": model_state["cluster_profiles"],
    }


@app.post("/predict")
def predict_features(input_data: FeatureVectorInput):
    """
    Directly predicts the cluster and anomaly status for a pre-computed feature window.
    """
    row_dict = input_data.model_dump()
    feature_df = pd.DataFrame([row_dict])[FEATURE_COLUMNS]
    result = format_prediction_result(feature_df)
    return {
        "status": "success",
        "features": row_dict,
        "prediction": result,
    }


@app.get("/power-plane")
def get_power_plane(panel_id: str = "main-panel"):
    """
    Returns the Power-Plane (delta P vs delta Q) centroids, tolerance ellipses,
    and current active appliances for the interactive cluster map visualization.
    """
    panel_state = nilm_engine.panel_states.get(panel_id, {
        "baseline_p": 0.0,
        "baseline_q": 0.0,
        "active_appliances": [],
        "last_event": None,
    })
    return {
        "panel_id": panel_id,
        "centroids": nilm_engine.centroids,
        "active_appliances": sorted(list(panel_state.get("active_appliances", []))),
        "baseline_p": round(panel_state.get("baseline_p", 0.0), 2),
        "baseline_q": round(panel_state.get("baseline_q", 0.0), 2),
        "last_event": panel_state.get("last_event"),
    }


class DisaggregateRequest(BaseModel):
    panel_id: str = "main-panel"
    voltage: float = 230.0
    current: float = 0.0
    power: float = 0.0
    delta_p: Optional[float] = None
    delta_q: Optional[float] = None


@app.post("/disaggregate")
def disaggregate_endpoint(req: DisaggregateRequest):
    """
    Directly disaggregates a reading or explicit delta P / delta Q step event
    against the Power-Plane cluster map.
    """
    if req.delta_p is not None:
        dp = req.delta_p
        dq = req.delta_q if req.delta_q is not None else 0.0
        # Simulated or pre-calculated step
        abs_dp = abs(dp)
        abs_dq = abs(dq)
        candidates = []
        best_match = None
        min_dist = float("inf")
        for c in nilm_engine.centroids:
            diff_p = abs_dp - c["mu_p"]
            diff_q = abs_dq - c["mu_q"]
            dist = (diff_p * diff_p + diff_q * diff_q) ** 0.5
            status = "Match" if dist <= c["tolerance_radius"] else "Outside r"
            cand = {
                "id": c.get("id", c["appliance"]),
                "appliance": c["appliance"],
                "category": c["category"],
                "centroid_p": c["mu_p"],
                "centroid_q": c["mu_q"],
                "distance": round(dist, 2),
                "tolerance_radius": c["tolerance_radius"],
                "status": status,
                "is_match": dist <= c["tolerance_radius"],
                "formula": f"v(({round(abs_dp, 1)} - {round(c['mu_p'], 1)})² + ({round(abs_dq, 1)} - {round(c['mu_q'], 1)})²)",
            }
            candidates.append(cand)
            if dist < min_dist:
                min_dist = dist
                best_match = cand

        return {
            "status": "success",
            "event": {"delta_p": round(dp, 2), "delta_q": round(dq, 2)},
            "dominant_appliance": best_match["category"] if best_match and best_match["is_match"] else "Unregistered Load",
            "is_match": best_match["is_match"] if best_match else False,
            "candidates": candidates,
        }

    return nilm_engine.process_reading(
        voltage=req.voltage,
        current=req.current,
        power=req.power,
        panel_id=req.panel_id,
    )


@app.post("/telemetry")
def stream_telemetry(reading: TelemetryReading):
    """
    Receives live raw telemetry readings from sensor / MQTT bridge / backend.
    Runs NILM Power-Plane finite differencing (delta P, delta Q) in real-time,
    extracts rolling window statistics, and returns cluster inference and anomaly alerts.
    """
    panel_id = reading.panel_id
    reading_dict = reading.model_dump()
    current_time = reading_dict["timestamp"]

    # 1. Real-time NILM step event detection and Euclidean distance classification
    nilm_res = nilm_engine.process_reading(
        voltage=reading.voltage,
        current=reading.current,
        power=reading.power,
        panel_id=panel_id,
    )

    if panel_id not in telemetry_buffers:
        telemetry_buffers[panel_id] = []

    prev_reading = telemetry_buffers[panel_id][-1] if telemetry_buffers[panel_id] else None
    rf_res = predict_rf_anomaly(
        voltage=reading.voltage,
        current=reading.current,
        power=reading.power,
        power_factor=reading.power_factor,
        frequency=reading.frequency,
        prev_power=prev_reading["power"] if prev_reading else None,
        prev_current=prev_reading["current"] if prev_reading else None,
    )

    # Store incoming reading
    telemetry_buffers[panel_id].append(reading_dict)

    # Prune readings older than the time window
    window_sec = model_state.get("window_seconds", 30)
    cutoff = current_time - timedelta(seconds=window_sec)
    telemetry_buffers[panel_id] = [
        r for r in telemetry_buffers[panel_id]
        if r["timestamp"] >= cutoff
    ]

    buffer_len = len(telemetry_buffers[panel_id])
    if buffer_len < MIN_READINGS_FOR_INFERENCE:
        return {
            "status": "warming_up",
            "panel_id": panel_id,
            "readings_collected": buffer_len,
            "minimum_required": MIN_READINGS_FOR_INFERENCE,
            "message": f"Buffering live readings ({buffer_len}/{MIN_READINGS_FOR_INFERENCE} collected).",
            "nilm_event": nilm_res,
            "rf_anomaly": rf_res,
        }

    # Build feature row from active buffer
    df_buffer = pd.DataFrame(telemetry_buffers[panel_id])
    feature_df = build_live_feature_row(df_buffer)

    prediction = format_prediction_result(feature_df)

    # If NILM detected an exact appliance step event, prioritize NILM's disambiguated appliance label!
    if nilm_res.get("is_event") and nilm_res.get("is_match"):
        dominant = nilm_res.get("dominant_appliance")
        if dominant and dominant not in ("None", "Unregistered Load"):
            prediction["dominant_appliance"] = dominant
            prediction["interpretation"] = f"{dominant} (NILM delta P vs delta Q Event)"
    elif reading.power >= 5.0 and len(nilm_res.get("active_appliances", [])) == 1:
        active_app = nilm_res["active_appliances"][0]
        if active_app not in ("None", "Unregistered Load"):
            prediction["dominant_appliance"] = active_app
            prediction["interpretation"] = f"{active_app} (NILM Active Load)"

    return {
        "status": "predicted",
        "panel_id": panel_id,
        "readings_in_window": buffer_len,
        "features": feature_df.iloc[0].round(3).to_dict(),
        "prediction": prediction,
        "nilm_event": nilm_res,
        "rf_anomaly": rf_res,
    }


@app.post("/train")
def train_model_endpoint(req: TrainRequest):
    """
    Triggers model training using the datasets in data/raw.
    """
    try:
        artifact = run_training(
            raw_dir=BASE_DIR / "data" / "raw",
            processed_path=BASE_DIR / "data" / "processed" / "windows.csv",
            model_path=MODEL_PATH,
            profiles_path=PROFILES_PATH,
            window_seconds=req.window_seconds,
            min_k=req.min_k,
            max_k=req.max_k,
            exact_k=req.exact_k,
        )
        load_model_artifacts()
        return {
            "status": "success",
            "message": "Model trained and reloaded successfully.",
            "best_k": artifact["best_k"],
            "silhouette_score": artifact["silhouette_score"],
            "distance_threshold": artifact["distance_threshold"],
            "n_samples": artifact["n_samples"],
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
