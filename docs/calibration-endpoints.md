# Calibration endpoints

What this skin drives against Decaid's calibration routes
(`lib/src/services/webserver/de1handler.dart`, repo-local `rest_v1.yml`),
and what each one is wired to.

## 1. Load-cell wizard — `GET|PUT /api/v1/machine/scaleCalibration`

Bengle only. `calibrateScale()` in `src/modules/api.js` PUTs
`zero` / `latch` / `abort`, then polls the state register until the step
leaves `zeroing`/`calLatch`/`taring`; `classifyCalState()` in
`src/modules/loadcell-cal.js` turns a state into keep-polling / done /
failed. Note that `status` is the result of the last **latch**, not of the
step just run — it survives a zero, so it is only read back on a latch.

## 2. DE1 sensor calibration — `GET|PUT /api/v1/machine/calibration/{target}`

Temperature and pressure rows of de1app's calibration page
(`de1plus/binary.tcl:calibrate_spec`, `de1_comms.tcl:de1_send_calibration`).
Lives under Calibration → Sensor Calibration
(`renderSensorCalSettings()` in `src/settings/settings.js`, arithmetic in
`src/modules/sensor-cal.js`).

The page is de1app's calibration table: one row per sensor, **Saved** and
**Factory** readable at a glance, a **DE1 reads** column with a Capture
button, and one number for the user to type.

**`de1ReportedValue` is what the DE1's own sensor reported — never a frame
setpoint.** The reading comes from the snapshot socket's `groupTemperature`
and `pressure` (`readingKey` in `SENSOR_CAL_TARGETS`). The matching
`target*` fields are the frame's setpoints, decoded straight off the
ShotSample (`unified_de1.parsing.dart:40-41`), and in a frame that controls
the other variable they carry that frame's **limiter**: a flow-controlled
step reports its pressure maximum in `targetPressure` while the group sits
well below it. Correcting against 10 bar of limiter with a gauge reading the
6.1 bar the group actually held writes a 0.61x multiplier — a calibration
the sensor error never justified, applied again on every repeat. de1app
sidesteps this by using a static setpoint the user is told to hold
(`::settings(espresso_pressure)` at `de1_skin_settings.tcl:2279`) rather
than a live target.

**Capture happens while the machine runs, not at Apply time.** The pair is
one observation: the user reads their instrument during the shot, then walks
back to Settings, by which point the machine reports 0 for pressure. So Capture latches the reading at the moment it is pressed, averaged
over `SENSOR_CAL_SAMPLE_WINDOW_MS` (5 s of 1 Hz frames) so one tick of pump
noise cannot set the correction, and that captured number stays on screen
until the write clears it.

The socket is opened by `ensureMachineSnapshotSocket()` when nothing else
has: booting straight onto a sub-page (a reload while in Settings) skips
`initMainPageOnce()`, which is the only other thing that opens it — without
that call the live column reads `—` forever.

de1app drives flow through the machine's `calFlowEst` multiplier rather than
the A012 flow calibration (its flow entry field is commented out at
`:2287`). This page does the same: the table has no flow row, and flow is set
with the Flow calibration multiplier above it.

What has to stay true of any change here:

- **A write is a correction, not a set.** Flow and pressure multiply the
  stored calibration by `measuredValue / de1ReportedValue`; temperature adds
  `measuredValue - de1ReportedValue`. The page therefore previews the result
  before writing and clears both inputs after a successful one — the two
  numbers are a single observation, and re-sending them corrects twice.
- To land on an absolute value X, read the current value C and write
  `{de1ReportedValue: C, measuredValue: X}`. That is exactly what
  "Reset to factory" does with the `?source=factory` read, and repeating it
  is a no-op — which is why that button is safe to press twice and Apply is
  not.
- Reads answer with the calibration in `measuredValue`; `de1ReportedValue`
  is 1.0 for pressure and 0.0 for temperature.
- Both values are clamped to the signed **Q16.16 range,
  -32768..32767.9999**; outside it the PUT is a 400
  (`de1handler.dart:549-559`), so `parseSensorCalInput()` stops it at the
  input box.
- The PUT answers 202 only after the machine acknowledges, 504 if it does
  not. That ack is the BLE write ack, not an A012 notification
  (`unified_de1.dart:486-493`), so the page re-reads rather than painting
  its own preview as fact.
- Temperature is entered in the display unit and converted with
  `fromDisplayTemp()`; the stored **offset** is always shown in °C, because
  an offset converts by scale and not by the absolute °C↔°F conversion.
- A ratio correction divides by `de1ReportedValue` and scales the stored
  calibration by `measuredValue`, so `correctionBlocked()` refuses a zero on
  either side for pressure, and a zero capture for every target — an
  idle machine reports nothing, and correcting against that is either a
  division by zero or the whole reading shoved into the offset.
- Ratio corrections are held to a sanity band,
  `SENSOR_CAL_RATIO_MIN..MAX` (0.75..1.33). A DE1 pressure sensor
  out by a third is broken hardware or a mis-capture, and the arithmetic
  would write the number regardless. Widen the band if a real sensor is ever
  found outside it; do not remove it.

## 3. The machine's flow multiplier — `GET|POST /api/v1/machine/calibration`

```
GET  /api/v1/machine/calibration          -> {"flowMultiplier": 1.0}
POST /api/v1/machine/calibration          {"flowMultiplier": 1.05}
```

This is de1app's `calibration_flow_multiplier`, stored on the machine (the
`calFlowEst` MMR; `de1app/de1plus/bluetooth.tcl:2096-2102`). The skin owns it:
`sensorCalFlowCard()` in `src/settings/settings.js` renders a **Flow
calibration** stepper at the top of Calibration → Sensor Calibration, reading
through `getMachineCalibration()` and writing through `setMachineCalibration()`
(`src/modules/api.js:545,554`). Bounds and rounding are
`clampFlowMultiplier()` (`src/modules/sensor-cal.js:159-184`): 0.13–2.0 at
0.01 steps, the MMR's 130..2000 at 0.001 scale.

Unlike the A012 corrections in §2 this is an **absolute set** — POSTing 1.0
twice lands on 1.0 twice, so the stepper sends the value it shows and does not
preview a correction.

That POST answers 202 for **any** JSON object and ignores keys it does not
recognise (`de1handler.dart:481-489`). A misspelled key is a silent no-op with
a success code — read the value back to confirm a write landed.

When the Auto Flow Calibration plugin manages the value, the row is read-only
(label, hint and stepper dimmed) and offers a jump to the plugin's own
settings.

The Quick Adjustments page that used to be called "Flow Multiplier" is now
**Shot control** (`src/settings/settings-tree.js:8`), with **Weight
Look-ahead** and **Volume Look-ahead** as its two rows. It edits
`weightFlowMultiplier` / `volumeFlowMultiplier` through
`POST /api/v1/settings` — app-side settings in Decaid's
`settings_service.dart`, a different knob that was wearing the same name.

Those two multipliers are **global only**. Builds up to v0.2.x also let a
profile carry its own pair, pushed into the global setting while that profile
was active; per-profile flow calibration now belongs to the Auto Flow
Calibration plugin, which keeps a manual multiplier per profile content hash
per DE1 and writes the machine-side `flowMultiplier` instead. What is left in
`src/modules/flow-calibration.js` is the restore: every profile switch calls
`restoreFlowCalibrationBaseline()`, which puts the baseline in
`streamlineFlowCalibration` back on a machine an older build left on some
profile's numbers, and re-captures the baseline whenever the live value stops
matching what it last wrote. The old per-profile numbers stay in
`streamlineProfileOverrides` and are never read again (`OVERRIDE_KEYS` no
longer lists them). The profile editor's row for this is a link that opens the
plugin's own panel, drawn only for the profile the machine has loaded.

## 4. Everything else checks out

- `getReaSettings` / `setReaSettings` → `GET|POST /api/v1/settings`
- `getDe1Settings` / `setDe1Settings` → `GET|POST /api/v1/machine/settings`
  (`fan`, `usb`, `flushTemp`, `flushFlow`, `tankTemp`, `steamPurgeMode`)
- `setDe1AdvancedSettings` → `POST /api/v1/machine/settings/advanced`
  (`heaterIdleTemp`, `heaterVoltage`, `refillKitSetting`)
- `resetDe1Settings` → `DELETE /api/v1/machine/settings/reset`
- `tareScale` → `PUT /api/v1/scale/tare`

The basic/advanced split matches which handler actually parses each key.
