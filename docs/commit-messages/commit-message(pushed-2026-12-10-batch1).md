feat(iot,ml,backend,ui): dual PZEM cutoff and 8-appliance ML model

### Added
- [ML] Added 3 new appliance CSV datasets (`Electric Fan`, `Rice Cooker`, and `Water Kettle` merged into `Electric Kettle`) in `ml-voltwise/data/raw/` and retrained K-Means (`K=7`, 1,314 windows, Silhouette `0.4564`) + NILM artifacts (10 centroids across 8 appliances, 5-fold CV Macro F1 `0.8926`)
- [Backend] Added dedicated `Rice Cooker` profile (`typicalWatts: 540`) in `backend/src/lib/mlService.ts` and unit tests in `backend/test/mlService.test.ts` preventing `Rice Cooker` / `Electric Kettle` cross-matching
- [IoT/Docs] Added Dual PZEM-004T v3.0 architecture (`Serial2` GPIO 16/17 for Low Load, `Serial1` GPIO 32/33 for High Load) with selective `low_overpower` cutoff in `iot-voltwise/src/main.cpp` and `docs/esp32_pzem_relay_iot_build_guide.md`
- [Backend] Added dual-PZEM telemetry fields (`lowWatts`/`highWatts`, `lowValid`/`highValid`), selective `low_overpower` latching, zero-load idle DB sync (`syncIdleDevicesOnZeroLoad`), and unit tests in `backend/test/iot.test.ts`

### Changed
- [ML] Added explicit `Electric Fan` and `Rice Cooker` normalization and cluster labeling in `ml-voltwise/nilm_disaggregator.py` and `ml-voltwise/train.py`
- [Backend] Updated `reconcilePowerState()` in `backend/src/modules/devices/devices.controller.ts` to verify AC input presence via `lowValid`/`highValid` (or voltage >= 50V)
- [UI] Updated `dashboard.tsx`, `devices.tsx`, `iot-settings.tsx`, `PowerControlModal.tsx`, `MqttContext.tsx`, `api.ts`, and `iot-prefs.ts` to surface per-line dual-PZEM telemetry and selective `low_overpower` trip banners, and removed the deprecated `PowerPlaneClusterMap.tsx` component

### Testing & Verification
- Verified backend Jest unit tests (`npm test`): 12/12 suites passed (165/165 tests)
- Verified TypeScript compilation (`npx tsc --noEmit`) in `backend/` and `app-voltwise/`: 0 errors
- Verified Python ML compilation (`py_compile`), retrained & evaluated locally and on Azure VM (`20.255.50.101`)
- Verified live VM deployment (`voltwise-ml` & `voltwise-backend` online, `best_k: 7`, 10 NILM centroids, `/api/health` OK)
