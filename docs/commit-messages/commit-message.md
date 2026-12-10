feat(iot,ml): add high-load cutoff, Smart TV model, and ML plot suite

### Added
- [IoT] Added independent High Load overload cutoff (`maxAllowedHighPowerWatts = 5500 W`, `highLineOverpowerLatched`, `high_overpower` reason) in `iot-voltwise/src/main.cpp`, tripping only Pin 26 after 2 consecutive reads while keeping Pin 25 active
- [ML] Added `Smart TV` raw telemetry dataset (`ml-voltwise/data/raw/voltwise_smart_tv_2026-12-05T07-13-04.csv`) as the 9th trained appliance
- [ML] Added `ml-voltwise/plot_all_appliances.py` and generated structured visualization suites under `ml-voltwise/artifacts/graphs/` (`appliance_graphs/`, `appliances_comparison_graph/`, `evaluation_metrics_graph/`)
- [Docs] Added Conceptual Framework (IPO Model) diagram (`diagram_1.png`)

### Changed
- [IoT] Extended MQTT `safety/set` & `safety/state` with `highThresholdWatts`, added `highOverpowerLatched` to `relay/state`, cleared high-line latch on remote `high`/`all` ON commands, and updated the TFT High Load card in `updateOledDisplay()` to show `OVERLOAD TRIP`
- [ML] Added `Smart TV` normalization, 2-mode (`n_states = 2`) NILM centroid extraction/evaluation, and cluster labeling in `ml-voltwise/nilm_disaggregator.py`, `ml-voltwise/evaluate.py`, and `ml-voltwise/train.py`
- [ML] Retrained K-Means (`K=2`, 1,696 windows, Silhouette `0.6673`) and NILM Power-Plane artifacts (`12` centroids across `9` appliances, 5-fold CV Macro F1 `0.8970`, accuracy `0.8757`), updating `windows.csv`, `kmeans_pipeline.joblib`, `cluster_profiles.csv`, `nilm_centroids.json`, and `evaluation_metrics.json`, and replaced legacy `ml-voltwise/artifacts/graphs/ac_vs_refrigerator_comparison.png`

### Testing & Verification
- Verified backend Jest unit tests (`npm test`): 12/12 suites passed (165/165 tests)
- Verified TypeScript compilation (`npx tsc --noEmit`) in `backend/` and `app-voltwise/`: 0 errors
- Verified Python ML compilation (`python -m py_compile`) on `train.py`, `evaluate.py`, `nilm_disaggregator.py`, and `plot_all_appliances.py`: exit 0
- Verified ESP32 firmware build (`pio run` for `esp32dev`): SUCCESS (RAM 14.6%, Flash 78.3%)
