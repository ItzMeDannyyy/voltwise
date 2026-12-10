feat(iot,backend,app): add relay response-time test for Table 4.25

### Added
- [Backend] Pure bounded 200-entry ring tracker (`backend/src/lib/relayTimingTracker.ts`) correlating outbound `relay/set` commands with live `relay/state` confirmations
- [Backend] Protected `GET /api/iot/relay-timing?id=` endpoint returning matched round-trip & ESP32 device-processing metrics or `pending`
- [Backend] Unit & integration Jest suite (`backend/test/relayTiming.test.ts`) covering ring eviction, non-retained matching, duplicate protection, and validation
- [Backend] Standalone PC benchmark script (`backend/scripts/relay-timing.mjs`, `npm run relay:timing`) printing Table 4.25 Markdown + summary stats (mean/median/min/max/p95), writing CSV, and restoring line ON on completion or Ctrl+C
- [App] Settings → Relay Response Test screen (`app-voltwise/app/relay-timing.tsx`) and pure Table 4.25 helper (`app-voltwise/lib/relay-timing.ts`) with Low/High selector, ConfirmModal, DemoData/offline/overpower-latch guards, keep-awake, live stats, CSV export, and automatic restore-ON

### Changed
- [Firmware] Extended `iot-voltwise/src/main.cpp` `relay/set` handler to accept optional `id` (<= 32 chars) and echo `cmdId`, `rxMs`, and `appliedMs` in `relay/state` (buffer enlarged to 384 B; backward-compatible when omitted)
- [Backend] Extended `POST /api/iot/relay` and `publishRelayCommand()` to accept optional `id` and return `sentAt`, while ignoring retained `relay/state` messages
- [App] Extended `MqttContext` (`subscribeRelayState`, `cmdId`, `rxMs`, `appliedMs`, `receivedAt`, `retained`, `highOverpowerLatched`), `lib/api.ts` (`sendRelayCommand`, `getRelayTiming`), `app/settings.tsx`, and `app/_layout.tsx`
- [Docs] Updated `CLAUDE.md` with the correlated MQTT topic contract, `/api/iot/relay-timing`, Settings screen, and PC script

### Testing & Verification
- Local backend Jest (`npm test`): 14/14 suites passed (180/180 tests); `npx tsc --noEmit`: 0 errors
- App ESLint on all new/modified files: 0 errors, 0 warnings
- ESP32 firmware build (`pio run`): SUCCESS (RAM 14.6%, Flash 78.4%)
- Deployed backend to Azure VM (`20.255.50.101`): 14/14 VM test suites passed, `voltwise-backend` online, HTTPS `/api/health` 200 and `/api/iot/relay-timing` 401
- Published EAS OTA `preview` update (Group ID `0bf7435d-9861-4e1a-a9ec-e3b9a18cbdd8`, Android `01a261b8-c485-7ae3-8195-2436e4511443`, iOS `01a261b8-c485-71dc-9bae-21529633e80f`)
