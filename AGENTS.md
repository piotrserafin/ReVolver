---
alwaysApply: true
---

## Project Overview

ReVolver — **Re**mote **Vol**vo controll**er**. A Pebble smartwatch application that remote-controls a Volvo car via the Volvo Connected Vehicle API. Written in C using the Pebble SDK, with a PebbleKit JS layer for Bluetooth communication and OAuth2 token management.

## Supported Platforms

- aplite (Pebble Classic)
- basalt (Pebble Time)
- chalk (Pebble Time Round)
- diorite (Pebble 2)
- emery (Pebble Time 2)
- flint (Pebble 2 Duo)
- gabbro (Pebble Round 2)

## Commands

```bash
pebble build                             # Build for all platforms
pebble clean                             # Clean build artifacts
npm test                                 # JS tests (Node, no build or SDK needed)
python3 -m unittest discover -s infra/lambda -p 'test_*.py'   # Lambda pairing tests (no AWS)
pebble install --emulator basalt         # Install on emulator
pebble screenshot --scale 6 --no-open screenshot.png  # Screenshot
```

If you need more information on the `pebble` command or a sub-command, append `--help`.

### Dev Environment

Build-time switch. A plain `pebble build` is always prod; the dev URL never ships in a release `.pbw`.

```bash
REVOLVER_ENV=dev pebble build            # dev Lambda + auth page /dev/ + "DEV" tag on watch
pebble build                             # prod (default; CI release builds this)
cdk deploy -c stage=dev                  # dev stack (manual only; CI deploys prod)
```

- `wscript` generates `src/pkjs/env.js` (gitignored) with `ENV`, `LAMBDA_URL`, `AUTH_URL`, and adds `-DREVOLVER_DEV` for C in dev builds. URLs live in `ENVIRONMENTS` in `wscript`.
- `src/pkjs/config.json` has a `{{AUTH_URL}}` placeholder in the login link; `index.js` fills it from `env.js` before creating Clay.
- Auth page: two separate deployments of `auth/` to the ReVolverAuth repo.
  - Prod (`ReVolverAuth` repo → `ReVolverAuth/`): `deploy-auth.yml`, on push to `main`.
  - Dev (`ReVolverAuth-dev` repo → `ReVolverAuth-dev/`): `deploy-auth-dev.yml`, on push to **any other branch** that changes `auth/**` (or manual run once the workflow is on `main`). Rewrites `LAMBDA_URL` to the dev Lambda, adds `[DEV]` markers and `noindex`, writes `version.txt` (branch@sha). Deploy key secret: `REVOLVERAUTH_DEV_DEPLOY_KEY`.
  - Test auth page changes on a branch first: they reach dev without affecting prod users.
- Switching env: sideloading clears PebbleKit JS localStorage, so log in again after switching.
- Dev stack setup: `infra/lambda/README.md` → "Dev Stack".

### Headless Environments

Add `--vnc` to all emulator commands (installs, screenshots, button presses):

```bash
pebble install --emulator basalt --vnc
pebble screenshot --vnc --scale 6 --no-open screenshot.png
pebble emu-button --emulator basalt --vnc click select
```

## Project Structure

```
src/c/
  main.c                    - Init, event loop
  modules/
    messaging.h/.c          - AppMessage handlers, vibration
    commands.h/.c           - Command table, bitmask, ActionMenu
    quick_launch.h/.c       - Runs the configured action on Quick Launch
  windows/
    main_window.h/.c        - Main window UI, persisted display data
    find_window.h/.c        - Find car screen (direction, distance, position age)
src/pkjs/
  index.js                  - Volvo API, token management, command execution
  config.json               - Clay settings (VIN, vibration toggle)
doc/
  api.md                    - Volvo API endpoint reference
  scopes.md                 - Volvo OAuth scopes
  features.md               - Feature plans and status (Quick Launch, Keycloak, dev env, browser login, Find my car)
  connected-vehicle-c3-specification.json - Volvo Connected Vehicle API OpenAPI spec (v2)
  energy-api-specification.json - Volvo Energy API OpenAPI spec (v2)
  location-specification.json   - Volvo Location API OpenAPI spec
auth/
  index.html                - ReVolverAuth login page (synced to ReVolverAuth repo by CI)
  setup.html, license.html, style.css
test/
  harness.js                - Loads index.js in Node with fake Pebble/XHR/Clay
  *.test.js                 - node:test tests (status, token refresh, settings)
.github/workflows/
  ci.yml                    - PRs + main: JS tests, dev + prod build, prod .pbw check (7 platforms, no dev URLs)
  deploy-auth.yml           - push to main (auth/**) → sync to ReVolverAuth (GitHub Pages)
  deploy-lambda.yml         - push to main (infra/**) → cdk deploy (no approval)
  release.yml               - tag v* → pebble build → GitHub release (.pbw); tag must equal "v" + package.json version
infra/
  lambda/token_exchange.py  - Lambda handler (OAuth proxy)
  lambda/README.md          - Lambda documentation
  lib/revolver_auth_stack.py - CDK stack definition
  app.py                    - CDK entry point
```

## App Flow

No sequence diagrams yet. Main flows:
- First launch: no tokens → settings → browser login (pairing) → code from the browser typed into the settings page → "Logged in!" → ready
- Subsequent launch: cached data shown at once, token refreshed if needed (see Token Refresh)
- Command execution: see Command Flow; 401 → refresh + retry once

## App Architecture

### Main Window
- Title: "ReVolver" (28pt bold)
- VIN (24pt bold) — persisted on watch
- Car info: model + year (18pt) — persisted on watch
- Car status rows: doors (Locked/Unlocked), engine (Running/Off), windows (Closed or open list, e.g. "FL RT"), Fuel/Battery with range (e.g. "45L (520km)", "80% (60km)") — persisted on watch
- Connection status (24pt bold): "Ready", "Car offline", "Connecting...", "Refreshing..."
- Hint: "SELECT → commands"
- **UP button** — manual refresh of car status

### ActionMenu (triggered by SELECT button)
- "Find car" first (always shown; opens the Find car window after the menu closes)
- Dynamic list based on vehicle capabilities (bitmask from `/commands` API)
- Confirmation sub-menu for Unlock and Engine Start
- Engine Start: time selection (1/3/5/10/15 min) → Confirm
- Blue background on color watches (GColorCobaltBlue)

### Command Flow
```
SELECT → ActionMenu → pick command → status shows "Sending..."
→ JS calls Volvo API → friendly result (e.g., "Locked!") shown 3s + vibration
→ status reverts to "Ready"
```
- HTTP 200 with a failed `invokeStatus` (e.g. `UNABLE_TO_LOCK_DOOR_OPEN`, `CAR_IN_SLEEP_MODE`) → error result (`INVOKE_FAILED` in `index.js`).
- Volvo reports the old door/engine state for some seconds after a command. Lock / Unlock / Engine start / stop: the expected state is shown at once (`EXPECTED`), then only `/doors` or `/engine-status` is checked at 3, 6, 10, 15, 25, 40, 60 s until Volvo reports the expected value (a newer report can still carry the old value, so timestamps don't confirm); then a full status refresh. Never confirmed → after 60 s the reported state is shown.

### Quick Launch
Settings → Quick Launch picks one action (no Unlock). Opened from a Quick Launch button, the app sends it as soon as PebbleKit JS is up (first inbox message), with no confirmation; "Phone not ready" after 10 s. Launch `STATUS_MSG`s are ignored until the result has been shown. BACK closes the app before the send.

### Find Car
Window opens → `find:start`. JS fetches the car position once (`GET https://api.volvocars.com/location/v1/vehicles/{vin}/location`, scope `location:read`; 403 → "Log in again to enable") and watches phone GPS (`navigator.geolocation.watchPosition`, `Location` permission in `usesPermissions`). Haversine distance + bearing, sent at most every 2 s, only on change. Within max(30 m, GPS accuracy) → "You're close". Window closes → `find:stop` → `clearWatch`. Locations never leave the phone, except when the user taps "Walk to car in Maps".

Walking directions (phase 3): the car's last position is saved in `revolver_car_location`; with it, the settings page gets a "Find car" section whose button calls `Pebble.openUrl` (Google Maps, `travelmode=walking`) from a Clay custom function (`clayCustomFn`, data via `clay.meta.userData`). The watch can't open anything on the phone: `Pebble.openURL` from PebbleKit JS is dropped by the Core Devices app unless the settings page is being opened (checked in its source 2026-11-23). SELECT in the Find car window shows where to tap instead.
Compass (`#if defined(PBL_COMPASS)`, not diorite): arrow rotated by `bearing + magnetic_heading` (`magnetic_heading` grows counter-clockwise; magnetic north, declination ignored), 5° heading filter, subscribed only while the window is open. Uncalibrated (`CompassStatusDataInvalid`) → direction text + "Move your wrist". Emulator: `pebble emu-compass --calibrated --heading N` delivers only the first event after subscribe.

### Vibration Feedback (configurable via Clay)
- Success: single short pulse (100ms)
- Error: double pulse (100ms-100ms-100ms)
- Result text prefixed with `+` (success) or `-` (error) in AppMessage

### Persisted Watch Data
VIN, car info, and car status are persisted on watch flash storage — displayed immediately on launch with no "Not set" flash.

## JS Command Registry

Single `COMMANDS` object holds all command metadata (mirrors C-side `COMMANDS[]` array):

```js
var COMMANDS = {
  'flash':          { bit: 0x01, success: 'Flashed!' },
  'honk':           { bit: 0x02, success: 'Honked!' },
  'lock':           { bit: 0x08, success: 'Locked!' },
  'unlock':         { bit: 0x10, success: 'Unlocked!' },
  'engine-start':   { bit: 0x80, success: 'Started!',
    body: function(p) { return JSON.stringify({runtimeMinutes: parseInt(p, 10)}); }
  },
  ...
};
```

## Message Keys

| Key | ID | Direction | Type | Purpose |
|-----|----|-----------|------|---------|
| `VIN` | 10000 | JS → Watch | string | Vehicle VIN |
| `STATUS_MSG` | 10001 | JS → Watch | string | Connection status |
| `COMMAND` | 10002 | Watch → JS | string | Command to execute (e.g., "flash", "engine-start:10", "refresh") |
| `COMMAND_RESULT` | 10003 | JS → Watch | string | `+text` or `-text` (prefix = success/error) |
| `VIBRATE` | 10004 | JS → Watch | int | Settings: 1=on, 0=off. Persisted on watch. |
| `CAR_STATUS` | 10005 | JS → Watch | string | Live car state `lock\|engine\|energy\|range\|windows\|type` (type `F`=fuel, `B`=battery), e.g. "Locked\|Off\|45L\|520km\|OK\|F" |
| `CAR_INFO` | 10006 | JS → Watch | string | Model + year ("XC60 2024"). Cached. |
| `AVAILABLE_CMDS` | 10007 | JS → Watch | int | Bitmask of supported commands |
| `QUICK_ACTION` | 10008 | JS → Watch | string | `COMMAND` string to run on Quick Launch; `none` = off. Persisted on watch. |
| `QUICK_EXIT` | 10009 | JS → Watch | int | 1 = close the app 3 s after the quick action result. Persisted on watch. |
| `FIND_CAR` | 10010 | JS → Watch | string | `distance\|bearing\|note` (e.g. "350 m\|45\|seen 5 min ago", bearing -1 = none) or `!message`. Started/stopped by `COMMAND` `find:start` / `find:stop`; `find:phone` (SELECT) → phone toast pointing to the settings button. |

### Command Bit Flags (C defines, must match JS COMMANDS[].bit)

```c
#define CMD_FLASH         (1 << 0)  // 0x01
#define CMD_HONK          (1 << 1)  // 0x02
#define CMD_HONK_FLASH    (1 << 2)  // 0x04
#define CMD_LOCK          (1 << 3)  // 0x08
#define CMD_UNLOCK        (1 << 4)  // 0x10
#define CMD_CLIMATE_START (1 << 5)  // 0x20
#define CMD_CLIMATE_STOP  (1 << 6)  // 0x40
#define CMD_ENGINE_START  (1 << 7)  // 0x80
#define CMD_ENGINE_STOP   (1 << 8)  // 0x100
#define CMD_LOCK_REDUCED  (1 << 9)  // 0x200 lock-reduced-guard ("Lock (pet mode)")
```

## Auth Architecture

OAuth2 PKCE flow with Volvo ID on Volvo's Keycloak (`auth.volvocars.com`, `vid-dc-` clients, no `offline_access`). Lambda required because Volvo needs both PKCE AND `client_secret`.

See `infra/lambda/README.md` for why Lambda is required.

**Current:** GitHub Pages frontend (source in `auth/`, synced to the `ReVolverAuth` repo by `deploy-auth.yml`) + Lambda proxy. Default login runs in the phone's browser and hands tokens to PebbleKit JS through a DynamoDB pairing item (`doc/features.md` #4), released only after the user types the 6-character code shown in the browser into the settings page (`pair_confirm`). Keycloak migration done 2026-11-17 (#2); old Volvo ID endpoints stay as a rollback until 2027-01-31. Device flow is disabled for `vid-dc-` clients.

**Deploys are automatic:** merging to `main` deploys the Lambda (`infra/**`) and the auth page (`auth/**`). Treat a merge touching those paths as a deploy.

### SSM Parameters (`/revolver` prefix)

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `/revolver/client-id` | SecureString | ✅ | Volvo app client ID |
| `/revolver/client-secret` | SecureString | ✅ | Volvo app client secret |
| `/revolver/vcc-api-key` | SecureString | ✅ | Volvo Connected Cars API key |
| `/revolver/redirect-uri` | String | ✅ | OAuth redirect URI |
| `/revolver/allowed-origins` | String | ✅ | Comma-separated CORS origins |
| `/revolver/scopes` | String | ✅ (auth page rejects config without it) | OAuth scopes (space-separated) |
| `/revolver/auth-endpoint` | String | Optional | Volvo auth URL |
| `/revolver/token-endpoint` | String | Optional | Volvo token URL |

Dev stack uses the same names under `/revolver-dev/*` (own Volvo app, extended `scopes`).

### Token Refresh

- Auto-refresh on launch if token expires in < 60s or API key missing
- Auto-refresh before each command if expired
- Retry on 401 from Volvo (refresh + retry once), for commands and status GETs (`volvoGet`)
- Refresh lock prevents concurrent requests (Volvo refresh tokens are single-use)
- Lambda returns `vcc_api_key` alongside tokens

### Key URLs

- Auth frontend: `https://piotrserafin.github.io/ReVolverAuth/`
- Volvo API: `https://api.volvocars.com/connected-vehicle/v2`
- Lambda (prod): `https://tpl5qhrn75bxzps77pdqllhxuy0mckgw.lambda-url.eu-central-1.on.aws/`
- Lambda (dev): `https://ckcflhkgzt3p6lsxad5uvxom740fkwbr.lambda-url.eu-central-1.on.aws/`
- Auth frontend (dev): `https://piotrserafin.github.io/ReVolverAuth-dev/` (deployed version: `version.txt`)

## Volvo Connected Vehicle API

See `doc/api.md` for full endpoint reference. The complete Connected Vehicle API OpenAPI (v2) spec is in `doc/connected-vehicle-c3-specification.json`, and the Energy API (v2) spec is in `doc/energy-api-specification.json`.

### API Calls on Launch

1. `GET /vehicles/{vin}/command-accessibility` — is car online? (`UNAVAILABLE` → "Driving")
2. `GET /vehicles/{vin}/commands` — available commands (cached, sent as bitmask)
3. `GET /vehicles/{vin}` — model, year (cached)
4. `GET /vehicles/{vin}/doors` — lock status (Unlocked if central lock or any door/tailgate/hood/tank lid is UNLOCKED)
5. `GET /vehicles/{vin}/engine-status` — engine running/off
6. `GET /vehicles/{vin}/fuel` — fuel level
7. `GET /vehicles/{vin}/statistics` — distance to empty (fuel range)
8. `GET /vehicles/{vin}/windows` — open windows/sunroof
9. `GET /energy/v2/vehicles/{vin}/capabilities` — once per VIN, checks `getEnergyState.isSupported` (cached); gates the `/state` call
10. `GET /energy/v2/vehicles/{vin}/state` — EV battery % + electric range (only if capable; shows "Battery" label; needs `energy:state:read` scope)

### Cached Data

| Storage | Data | Cache Policy |
|---------|------|-------------|
| JS localStorage | `car_info`, `commands`, `energy_capable`, tokens | Cleared on VIN change or re-login |
| Watch persist | VIN, car info, car status | Updated on every message, instant on launch |

## Known Issues

- Clay returns numeric message keys on real hardware — use `require('message_keys')` for lookup
- `setTimeout` in PebbleKit JS may be killed by phone OS — avoid for critical sends
- AppMessage requires queue pattern (only one message in flight at a time)
- **Never call `compass_service_peek()` before `compass_service_subscribe()`.** Unsubscribed, peek subscribes by itself; the second subscribe registers the same event entry twice and corrupts the firmware event list → firmware App fault on a later screen (e.g. opening the ActionMenu). Real-watch only; the emulator has no magnetometer. Also call `compass_service_set_heading_filter()` after subscribe (subscribe resets the config).
- ActionMenu: free the hierarchy in `did_close` (`action_menu_hierarchy_destroy`) and push other windows via `app_timer_register(0, …)`, not from inside `did_close`.
- Sideloading clears PebbleKit JS localStorage — requires re-login during development
- Volvo access tokens last ~5 min; refresh threshold is 60s before expiry
- Volvo login is blank inside the Pebble settings webview on Android with the plugins preview: `realm_guard.js` deletes `customElements` ([coredevices/mobileapp#507](https://github.com/coredevices/mobileapp/issues/507), fixed in the next Pebble app release). Browser login (#4) works around it. Core Devices plans a `Pebble.oauth()` API; `Pebble.webSignIn` is limited to their own store apps.
- **Network domains must be declared** in `package.json` → `pebble.usesPermissions` (`Internet` + `domains`, each covering its subdomains). The Core Devices Pebble app treats `manifestVersion >= 2` apps (SDK 4.44 builds) as permission-declaring: PebbleKit JS and the settings webview may only reach declared/approved domains. The settings webview never prompts; undeclared hosts get a silent 403 (blank Volvo login page, `Failed to fetch`). Adding a new host (new Lambda URL, auth page domain, Volvo host) means adding it here and releasing a new version. Diagnose with `ReVolverAuth-dev/diag.html` (linked as "Diagnostics" in the auth page footer).

## Configuration

Watchapp (not watchface): `"watchface": false` in `package.json`.

Declared permissions (`pebble.usesPermissions`): `Internet` for `volvocars.com`, `piotrserafin.github.io`, `piotrserafin.dev`, and the prod + dev Lambda hosts. The SDK copies this into `appinfo.json` as-is; it can't vary per `REVOLVER_ENV`, so both Lambda hosts are always listed.

## SDK Documentation

Full Pebble SDK docs: https://developer.repebble.com (append `.md` for Markdown version).

Index: https://developer.repebble.com/llms.txt

Key references:
- https://developer.repebble.com/docs/c/User_Interface/Window/ActionMenu/index — ActionMenu API
- https://developer.repebble.com/guides/best-practices/modular-app-architecture — Modular architecture

## Emulator Button Control

```bash
pebble emu-button click select                    # Normal click
pebble emu-button click back --duration 2000      # Long press
pebble emu-button click down --repeat 5           # Scroll
```

**Buttons:** `back`, `up` (refresh), `select` (commands), `down`

## AI Interaction Guidelines

- **NEVER execute destructive or side-effecting actions without explicit user confirmation.** This includes: `cdk deploy`, `git commit`, `git push`, `aws ssm put-parameter`, `pebble install`, or any command that modifies remote state.
- **Ask before making code changes.** If the user asks for modifications, describe the planned changes and wait for approval before editing files.
- Only read files, run builds (`pebble build`), run `cdk synth`, and take screenshots without asking.

## AI Code Review Guidelines

- Once you think you've fulfilled the user's request, ask yourself if you see any issues with the current screenshot, and if there are any differences between the screenshot and the reference image or the user's description. If so, fix them.
