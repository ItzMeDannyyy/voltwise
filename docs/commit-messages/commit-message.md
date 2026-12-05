feat(ml,backend,ui,iot): add laptop model and device-first matching

### Added
- [ML] Added recovered Laptop dataset (`ml-voltwise/data/raw/voltwise_laptop_recovered_2026-12-05T02-43-44.csv`) and retrained K-Means + NILM artifacts (`K=3`, Silhouette `0.6412`, 8 NILM centroids including `laptop_mode_1` & `laptop_mode_2`)
- [ML] Added model evaluation script (`ml-voltwise/evaluate.py`), metrics output (`ml-voltwise/artifacts/evaluation_metrics.json`), and README evaluation documentation
- [Backend] Added comprehensive appliance search-string/synonym/brand/typo-tolerant matching engine (`APPLIANCE_PROFILES`, `scoreDeviceMatch`, `findBestMatchingDevice`) in `backend/src/lib/mlService.ts`
- [Docs] Added IoT wiring schematic exports (`docs/VoltWise_IoT_Wiring_Schematic.pdf`, `docs/iot-wiring-schematic.png`, `docs/iot-wiring-schematic.svg`)

### Changed
- [Backend] Updated `matchOrTagDevice()` in `backend/src/lib/mlService.ts` to check all user-associated devices first (regardless of `enabled`/`status`), activate & monitor matching devices, and never auto-create `"Unregistered Load"` rows for unmatched loads
- [Backend] Updated `backend/src/lib/mqtt.ts` to track active appliance state by resolved device identity and include `deviceId` in `appliance_detected` events
- [ML] Enabled 2-mode NILM centroid clustering for Laptop, word-boundary `"ac"` normalization, idle active-appliance clearing in `ml-voltwise/nilm_disaggregator.py`, and steady-state active-appliance tracking in `ml-voltwise/app/main.py`
- [UI] Added Laptop icon, clean naming, category mapping, and alert parsing in `app-voltwise/app/(tabs)/_layout.tsx` and `app-voltwise/app/(tabs)/alerts.tsx`
- [Firmware] Updated PZEM-004T idle deadband to `2.5W` without active-load parasitic subtraction in `iot-voltwise/src/main.cpp`

### Testing & Verification
- Verified backend Jest unit tests: 12/12 suites passed (161/161 tests) including expanded Laptop, word-boundary, disabled-device activation, and no-auto-create tests in `backend/test/mlService.test.ts`
- Verified backend TypeScript compilation (`npx tsc --noEmit`): 0 errors
- Verified Python ML syntax check (`py_compile`) and retrained model locally and on Azure VM (`20.255.50.101`)
- Verified live VM deployment (`voltwise-ml` & `voltwise-backend` online, `/health`, `/power-plane`, and HTTPS `/api/health`)
