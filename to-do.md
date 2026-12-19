# DFU Bundled Files - Next Steps

1. Confirm naming alignment between bundled file names and DFU filename parsing in `dfu/dfu.js`. (Done)
2. Decide if we should auto-generate `assets/dfu/manifest.json` from `assets/dfu/releases/` (script or manual). (Done: manifest regenerated from releases)
3. Add device-aware filtering so the bundled selector only shows matching `hwType` + `hwVersion`. (Done, includes v5 migration gating for v6+)
4. Update DFU UI copy if needed. (Done: “bundled” became “built‑in update”; since 2026-12-04 the manual upload accepts `.bin` only, a `.zip` was let through by name and then failed the MCUboot image check.)
5. Test service worker caching with offline mode and verify bundled DFU selection works end-to-end. (Done)
6. Treat `rangeredge_airq_nrf52840` as `rangeredge_nrf52840` for DFU selection and file checks. (Done)

Additional changes completed:
- Single source of truth for hardware types and versions via `hardware-types.js`.
- DFU mode hides every card but the DFU ones (one CSS rule on body-level page sections since
  2026-10-23; the earlier id list missed the LP0 offload card); Firmware Notes moved under
  Connected device in DFU mode.
- DFU disconnect behavior: block only during active DFU upload; reload after disconnect in DFU mode.

Notes:
- Bundled files live in `assets/dfu/releases/` and the manifest is `assets/dfu/manifest.json`.
- The deploy stamps the service worker cache name with the commit (`app-cache-<sha>`).

Firmware v8 support completed:
- Bundled the official v8.0.0 settings schema.
- Added family-aware settings/value lookup, BLE reads/writes, and HEX composition.
- Preserved legacy firmware support and setting-name-based JSON profiles.
- Updated v8 BLE scan filter choices and added protocol regression tests.
- Physical-device verification remains to be performed on v8 hardware.

# Settings import/export verification (must work perfectly)

Import and export are the way profiles move between devices and firmware versions, so every
settings-UI change must be checked against them. Open items:

1. (Done) Export refuses while changes are pending and exports the values the device reported.
2. (Done) Import refuses while changes are pending and previews against device values.
3. (Done) Import uses the same ordered, write-then-read-back apply path as "Review and apply".
4. (Bug fixed 2026-10-20) Exports from 2026-09-25 to 2026-10-20 wrote every enabled boolean as
   false: the device reports booleans as real booleans and the export compared them with the
   string "true". Reported by a user whose fresh export showed unexpected changes on import
   while a months-old export was fine. Exports now use exportSettingValue (Node test), leave
   out settings the device has not sent, and the device values are cleared on disconnect.
   Verify on SP051307: export, import on the same collar -> zero changes, with LED enabled on.
5. Round trip on hardware: export on a v8.0.1 device, import the same file on the same device ->
   zero changes; import a v7.2.0 profile on v8.0.1 -> only settings present in both schemas,
   keyed by name, credentials skipped unless the checkbox is set.
6. (Done in Node) Byte-array, PIN, MAC and coordinate values re-import as equal; every setting in
   both schema generations survives an encode/decode round trip (tests/settings-protocol.test.cjs).
7. (Done) Node tests exist; extend them when export/import code changes.
8. After the guided panels land, re-run the full checklist on hardware: SP051307.
9. One-tap Apply (2026-09-26): on hardware, apply a single panel edit and confirm the bar shows
   progress, a toast confirms, and no dialog opens; then apply an edit the device rejects and
   confirm the outcome dialog opens and its Close button is reachable on a phone.

10. tracker_type and ble_adv in profiles (2026-11-27): export on SP051307 and check that the
   file has `tracker_type` and `ble_adv: true`; import it on the same collar -> zero changes.
   Edit the file to `ble_adv: false` and a different tracker type, import: the ble_adv row is
   unticked with the Bluetooth warning, the tracker type is written and the device card's icon
   follows after the next status. Only on a bench collar with a working LoRaWAN downlink: tick
   ble_adv, import, disconnect, and confirm the collar no longer advertises until the downlink
   switches it back on. Profiles exported before this date lack both keys and import as before.
   In the All settings list, switch "BLE advertising enabled" off and tap Apply: the question
   names the collar, Cancel writes nothing.

## Offline first (added 2026-10-28, field test pending)

Tim reported that the app took very long to open offline or on a bad connection in Namibia.
Cause: the service worker was network first and only used the cache when the network failed,
so a slow link that still delivered bytes was waited on for every file; a version change also
wiped the cache (DFU binaries included) after every deploy. The worker is now cache first, a
deploy is a new worker (the workflow stamps the commit into CACHE_NAME), DFU binaries are
carried over between workers and filled one by one in the background. Node and headless checks
pass; verify in the field, on a phone that has opened the app online once:

1. Flight mode, open the app: it opens within a few seconds, the version badge shows a
   version, a collar connects and its settings load; the DFU page lists the built-in updates
   and a DFU runs from the cached binary.
2. On a 2G or congested link: the same, no slower than in flight mode; the map tiles may stay
   blank, nothing else waits for them.
3. After a deploy, open the app on a good link: it reloads once by itself (not while a collar
   is connected; then a toast announces the reload), the badge names the new version, and the
   Debug log line "Built-in DFU files available offline: n of n" is complete without a long
   download.
4. Open the app on a good link right after a deploy and switch the link off while the new
   worker is still installing: the old version keeps opening until the install completes.
5. On the MTC network (where updates only arrived over a VPN): tap the version line in the
   footer. "Up to date" or "Update found" means the network is fine and the old install (which
   waited for 34 MB of DFU binaries) was the cause; "Update check failed: ..." names what MTC
   does to the connection. Note the text; a QUIC block is one candidate (test with QUIC off
   under chrome://flags).

## Firmware 8.2.0 pre-release, LP0 offload and transfers by delivery state (beta; added 2026-10-20, updated 2026-11-06, hardware test pending)

The app bundles the 8.2.0 settings schema (branch fix/existing-lp0-implementation, commit
4b58e4f of 2026-11-04; it replaced the 8.1.0 snapshot) and offers the LP0 offload panel, card,
Features row, statistics decoding and the "new logs" download only when a device reports 8.1 or
newer. Nothing has run against this firmware yet; the headless check covers the UI and the wire
bytes. Before the test, check what version the test build reports: the firmware's VERSION comes
from `git describe`, so a branch build without a v8.2.0 tag reports 8.0.3 and the app hides every
beta feature (ask the firmware team to build with `version.py --tag v8.2.0-0` or similar). Open
questions for the firmware team, found while reading the source on 2026-11-06:

- No count of confirmed or unconfirmed records exists yet (flash_nr_msg and the port-14 flash
  status carry the total). The firmware developer is adding the confirmed and unconfirmed counts
  to the port-14 flash status message (Tim, 2026-11-06). When the layout is known (per medium or
  Bluetooth only, field widths, message length; the message is `94 len % used, total u32`
  today and the app does not decode it at all): request it with cmd_get_flash_status (`20 B3 00`)
  on connect, after a download and after an erase (the message decodes since 2026-11-06,
  decodeFlashStatusMessage in functions.js); show "n not yet downloaded over Bluetooth"
  next to the Flash messages count in the Logs card; use that number as the known total of a
  "Download new logs" progress bar; and decode it in the Logs card's recent messages as well.
  Bump the schema snapshot if the message length changes.
- No job state query exists; the app uses a cancel with job ID 0xFFFFFFFF, which the firmware
  refuses with ESTALE while answering with the current job's fields (offload_job_cancel in
  offload_job.c). A proper query, or a closing cmd_confirm after an explicit Bluetooth transfer,
  would remove the 3-second silence detection.
- cmd_recover_sd answers nothing when accepted (prv_execute_command_message returns 0); a
  cmd_confirm 1 would let the app say "started" instead of waiting for the fresh report.

Verify on a manually flashed 8.2.0 tracker and station:

1. Connect to an 8.2 collar: the app selects settings-v8.2.0.json, the 8.2.0 firmware note
   shows, the LP0 offload panel (beta) and card appear, and an 8.0.3 collar shows neither.
2. In the panel set the station role and ID on the station and the tracker role on the
   tracker, Generate one master key, copy it to the other device (Show, select, copy), apply on
   both: the device reads back the same bytes and the summary names the role and key.
3. Signal checks: switch the master off, apply, read back 00 01 01 64 01 14; a margin of 200
   must be refused by the app before the write.
4. Set the statistics interval to 60 s on the station and tick port 23 under Store in the Data
   matrix; after a few minutes "Show latest 10 stored messages" for LP0 station statistics
   shows decoded rows with the SD card state and counters.
5. Card: Start offload (LP0, unconfirmed, all types) on the tracker with the station in range:
   the reply shows a job ID and discovering or sending, a later start while it runs answers
   busy, Cancel answers cancelled. Start with the satellite medium on a collar without a modem
   answers "satellite modem not detected".
6. Delete confirmed logs (LP0 station) after an offload: the toast confirms and the flash
   message count drops; with a download running it reports that the device did not delete.
7. Export on 8.2, import on the same collar: zero changes, master key included only with the
   credentials box ticked; import an 8.0.3 profile on 8.2: the eight new settings are untouched.
8. Schema of 2026-10-27: on the station turn on "GPS fix before offloading" in the LP0 panel,
   apply, read back true; after the next offload the station's timestamps and SD file times are
   current. Switch LoRaWAN off in the Network panel only on a bench collar and note what the
   firmware does, so the help text can say it; same for "Fix requires valid time" in Positioning.
9. (First run 2026-11-06 on SP051307: the device streamed at once and answered the start with
   job 2, waiting, -119; the app read -119 with Linux errno numbers as a failure and aborted after
   72 records while the stream went on. Fixed the same day: the table now uses newlib's numbers,
   -119 = EINPROGRESS. The second run at 14:56 returned 1 record, correctly: the aborted stream
   had delivered the whole backlog, which the device counts as delivered. Since then the app
   cancels a transfer it gives up on. Repeat the test after new records have been stored.)
   Download new logs (Logs card, checkbox on by default): on a collar with stored records the
   download starts (Debug log: "Bluetooth transfer job n sending"), the records arrive, after
   the stream ends the probe `20 D1 04 FF FF FF FF` is answered with state done and the file
   raw_logs-new-... is saved; run it again at once: "No new logs". Then "Download all logs"
   with the checkbox off still delivers everything. Note how long the silence before the probe
   is in practice; 3 s is a guess, lengthen OFFLOAD_DOWNLOAD_SILENCE_MS in index.html if the
   device pauses longer between packets (a pause ends a download early as "done" only if the
   device really reports done, otherwise the probe is repeated, so a too-short value costs only
   extra probes). Cancel mid-way: the device stops streaming. Walk out of range mid-way, come
   back, Retry: only the remaining records arrive.
10. Refresh state in the LP0 card while an automatic offload runs on a tracker: state and
   confirmed count follow the offload; while idle it says what the last job did. Confirm that the
   probe never cancels a running automatic offload (the station keeps receiving).
11. Station status (LP0 card, station role): "Load latest report" shows the stored report with
   the SD card present and writable; pull the card, wait for the magenta flashes, load again:
   "missing" and the storage fault; reinsert, "Check SD card": within 15 s the fresh report shows
   the card present again and the toast "Fresh station report received". On a tracker the block is
   hidden and Check SD card is refused.
12. Discovery retries: set 2 on a tracker, apply, read back 2; the LP0 summary names it. The
   signal checks default reads 1 1 1 100 0 20 in the All settings list after a factory reset.

## Firmware v8.0.4 (bundled 2026-11-30, hardware test pending)

Schema and TTN decoder identical to v8.0.3; the 15 open-collar DFU images replace v8.0.3's
(all pass the app's MCUboot image check with a valid hash). The release has no AirQ build, so
AirQ collars stay on air-quality-v8.0.3. 8.0.4 fixes motion-triggered GPS skipping 4 of every 5
fixes from about 20.8 days after boot. Verify: the app auto-selects settings-v8.0.4.json on an
8.0.4 device, the built-in list offers 8.0.4 for standard collars and 8.0.3 AirQ for rangeredge,
the 8.0.4 notes show, and a DFU to 8.0.4 completes with the automatic reconnect.

## Firmware v8.0.3 (bundled 2026-10-07, hardware test pending)

Schema identical to v8.0.0/v8.0.1/v8.0.2; DFU bundles for open-collar (15 variants) and
air-quality (4 variants) added. v8.0.3 restores error_ublox in status messages when the GPS
fix retries are exhausted. Verify on SP051307: the app auto-selects settings-v8.0.3.json on a
v8.0.3 device, the built-in DFU list offers 8.0.3 for the device's hardware, the 8.0.3 notes
show, and a DFU from 8.0.2 to 8.0.3 completes with automatic reconnect. After the reconnect the
completion toast and overlay must name the flashed version (fixed 2026-10-09: they said v0.0.0,
the MCUboot header version; the version now comes from the file name). The v8.0.2 DFU bundles
were removed on 2026-10-07 (never verified on hardware); the built-in list now goes 8.0.1 -> 8.0.3.


## Automatic time and location on connect (added 2026-10-16, hardware test pending)

Connecting now sends the phone's position and the current time (command 0xAF) as soon as the
first status message arrives; the "Set location & time" button stays for a manual repeat. The
headless check replays a status frame and sees the command, the toast and the status refresh.
Verify on SP051307: connect with location allowed, the toast "Device time and location updated."
appears and the status card shows the current time and the phone's position; connect with
location denied, the toast names the denial and the time is still updated from the last known
position; after a DFU reconnect the update runs again; the button still works.

## Partial raw logs (hardware test pending)

Interrupted log downloads now save what was received (`..._PARTIAL-<n>msgs.txt`), mirror the
capture to IndexedDB, and offer recovery on the next visit. To verify on SP051307:

1. Start "Download all logs", walk out of range (or power the collar off) mid-download: the
   overlay must say "Log download interrupted" and a PARTIAL file must land in Downloads.
2. Same, but close the tab mid-download: reopening the app must show "Interrupted log download
   found" with the message count; "Save partial log" must produce the file.
3. Feed a PARTIAL file to the raw logs decoder; only the last record may be truncated.
4. Retry after reconnecting must download the full set again (device keeps logs until erased).

## iPhone and iPad through Bluefy (added 2026-10-07, hardware test pending)

The app now adapts to iOS WebKit: name-only or accept-all device picker (Bluefy ignores
manufacturerData filters), with-response GATT writes in the DFU client, share sheet or copy
dialog instead of file downloads, a Scan-card notice, Bluefy's setScreenDimEnabled as the DFU
wake lock, and safe-area padding on the bottom bars. Headless checks pass under an iPhone user
agent, but nothing has run on a real iPhone yet. Verify in Bluefy on an iPhone against SP051307:

1. Open the app, tap Scan: the picker opens (all devices, or only SP05* with that prefix typed),
   the collar connects, status and settings load, Apply writes and reads back.
2. Export settings: the share sheet opens; saving to Files produces the JSON. Import the file
   back: zero changes.
3. Download all logs: at the end the save dialog opens; Share saves the file, and the "Save
   file" button in the result overlay reopens it. If sharing files is unavailable, Copy works.
4. DFU to the next release: the upload runs (expect it to be slower than on Android), the
   device reboots and reconnects automatically, and the screen stays awake during the upload.
   If the screen still dims, flip the polarity of setScreenDimEnabled in dfu/dfu.js.
5. Lose the connection on purpose: the Reconnect overlay's picker opens without manufacturer
   data and finds the collar.

### Collar listed as "Zephyr" on iPhone (reported 2026-11-11)

Apple users see a long Zephyr name instead of the SP name in Bluefy's picker, not always (firmware issue #773). Cause:
iOS shows the GATT Device Name it cached at an earlier connection; the firmware advertises the
SP name but leaves the Device Name characteristic at Zephyr's build default (no
`CONFIG_BT_DEVICE_NAME`, no `bt_set_name` in `app/src/bt_module/bt_adv/bt_adv.c`). Ask the
firmware team to set `CONFIG_BT_DEVICE_NAME_DYNAMIC=y` (`CONFIG_BT_DEVICE_NAME_MAX` of at least 8)
and call `bt_set_name(device_name)` in `ble_adv_device_name_update`, for the default "SP" + MAC
name as well. The app side (device card and log file names from `device_name`, a hint in the
Scan notice) shipped 2026-11-11. Verify on an iPhone: connect once, scan again and note the exact
name Bluefy lists; after connecting, the device card shows the SP name. With the firmware fix:
connect once, and the next scan lists the SP name.

## Join button, Actions export, Settings card (added 2026-10-19, hardware test pending)

The join command is always offered: "Join LoRaWAN" (amber) while the status reports a join
error, "Re-join LoRaWAN" otherwise. The Actions card has an "Export settings" button that
always includes the credentials. The guided panels and their search box now sit inside one
collapsible Settings card. Verify on SP051307: with a join error the amber Join button sends
0xA0 and the status refresh clears the error after a successful join; without an error the
Re-join button sends the same command; Export from Actions produces a JSON with app_key and
device_eui and refuses while edits are pending; the pending chip and the Features card still
jump to a panel field when the Settings card is collapsed.

## Satellite modem state and send buffer (2026-11-11, hardware test pending)

"Send satellite buffer now" sends `20 C6 00` and is shown only while the collar reports
`satellite_enabled` on and its modem detected. Verify on a FreeEdge with a RockBLOCK (the Connect
app says "not available" on it while satellite is off):

1. Satellite off: the Status card and the Iridium panel say "not tested", Actions shows neither
   satellite button.
2. Switch Satellite sending on and apply: the modem line says "testing…", and within about 15 s
   the toast "Satellite modem detected" appears (Debug log: status requests `20 A4 00`, the last
   byte of the status line has bit 0 set). Note how long the collar takes; the polls run at 12,
   25 and 45 s (`SATELLITE_MODEM_CHECK_DELAYS_MS`).
3. Tap "Send satellite buffer now": the toast says the send started, the button is disabled for
   30 s, and the messages (or a status message with an empty queue) arrive in the satellite
   backend. Afterwards the panel names the attempts of the last send. Note how long the send takes.
4. Unplug the RockBLOCK, restart the collar with satellite on: "not found" and "Test satellite
   modem"; plug it back in and tap the test: "detected".
5. On a CollarEdge: no modem line in the Status card, the panel says the type has no modem port.

## Bluetooth address in the device card (2026-12-19, hardware test pending)

The device card shows the collar's Bluetooth MAC address after the name and "Copy device info"
carries it (see README, Bluetooth address in the device card). The byte order and the default
name come from reading bt_interface.c and bt_adv.c, not from a collar. Verify on SP051307:

1. Connect: within a second or two the address appears in small print after the name and ends
   in 05:13:07 (the digits of the default name); the Debug log has `20 B7 00` and "Bluetooth
   MAC address: ...". Compare the whole address with nRF Connect on Android.
2. On an iPhone (Bluefy) or a Mac where the picker lists the collar as "Zephyr": after
   connecting, the card shows the SP name and the address. Note that the address in Chrome's
   picker on a Mac is not this address (Chrome makes it up per computer).
3. Copy device info, paste in a sheet: the address is the second column, after the name.
4. On a phone: the address sits under the name, the card is not noticeably taller, and the
   compact card while scrolling shows the name only.
5. On a collar with a custom device_name: the card shows that name, with the address after it.
6. An old collar (6.x): the address still appears; if not, send the Debug log.

## Reset GPS module button (2026-12-16, hardware test pending)

The Actions card offers "Reset GPS module" (`20 A6 00`) on firmware 8.0 or newer (see README,
Actions card); the behaviour comes from reading gps.c, not from a collar. Verify on SP051307:

1. On 8.0.x: tap the button; it is disabled for a few seconds, the toast "GPS module reset. The
   next fix is a cold fix." appears and the status refreshes. Note how long the reply takes
   (expected about 3 s; the app waits 15 s). "Perform GPS fix now" afterwards is a cold fix.
2. Cover the antenna until the status shows the u-blox error (cold retries used up), uncover,
   tap the button: the error clears and scheduled fixes come back without a reboot.
3. Tap it while a fix is running (button "Perform GPS fix now" greyed out) and note what the
   collar does; the app does not block this.
4. On a collar with firmware before 8.0: the button is absent from Actions.

## GPS day timeline and hot/cold fixes (2026-11-26, hardware test and firmware questions pending)

The Positioning panel draws the day and the two kinds of fix from a model of firmware 8.0.3 (see
README, Guided settings). The model comes from reading gps.c, not from a collar. Questions for
the firmware team, where the source and app/src/gps_ublox/README.md disagree or the README
is silent:

- "Fix after repeated movement": gps_send_interval returns false before every scheduled fix when
  window and count are both above 0. Intended? The README says the mode works alongside the
  other GPS features. The app now says no scheduled fixes are taken in this mode.
- Window change: the README example has a fix "at the start" of the night interval; the code
  only resets the fix state, so the first night fix comes one night interval after the last day
  fix. Which is meant?
- Retry exhausted: after the cold retries are used up nothing restarts the fixes but a manual
  fix, a GPS reset or a restart; the window change is checked after the give-up check. Intended?
- The retry settings count retries after the first attempt (4 = 5 failed hot fixes). The panel
  fields are called "Retries" now; confirm the wording.
- describePositioning still says motion-triggered GPS has no effect while scheduled fixes are
  off; the source lets the movement-window mode run without an interval. Check and correct.

Verify on SP051307 with the Debug log open (GPS messages on port 2 carry the hot and cold retry
counts and the time to fix):

1. 5-minute fixed interval, outdoors: the fixes arrive about 5 min plus the fix time apart, the
   first after a restart is cold (GPS on about 50 s), the following ones hot (a few seconds).
   Compare the real times to fix with the assumed 35 s and 5 s and adjust GPS_OPEN_SKY if far off.
2. Day and night schedule: note when the first fix of each window comes and whether it is cold.
3. Cover the antenna: count the failed hot fixes before the cold retry counter starts (4 retries:
   5 failures), and note when each attempt gives up (31 s with the satellite check at 3 and 30 s).
4. With a backoff factor of 15: the gaps between failed cold fixes grow by 1.5 each time and go
   back to the interval after the first fix.
5. On a phone: both folds open and close, the charts fit the screen, Play runs and stops when
   the fold or the panel closes. Same in the composer.

## VHF beacon sound preview (2026-11-26, listening test pending)

The VHF panel shows one burst as a strip and plays it (see README, Guided settings). Headless
checks cover the strip, the scheduled tones, the animation and the stop on fold; nobody has
compared it with a real receiver yet. Verify with a VHF tracking receiver next to SP051307:

1. Set 3 pulses, 250 ms apart, 18 ms each, every 2 s, apply, switch the beacon on: the
   receiver's beeps and Play's beeps have the same rhythm (count, spacing, repeat). Note how
   much later than every 2 s the real bursts come while GPS or LoRaWAN is busy.
2. Long pulses (e.g. 200 ms) and many pulses (e.g. 20 at 100 ms): the preview still matches;
   with a burst longer than the interval, the summary says the next burst waits for it.
3. On a phone (Android Chrome, and Bluefy on an iPhone): Play makes sound (check the mute
   switch on the iPhone), the lamp flashes in time, and folding the panel or switching apps
   stops it. Same in the composer.

## CMDQ switch-on warning, scrolling overlays (2026-11-13, hardware test pending)

1. On a collar with CMDQ off, set a search interval (e.g. 3 min), switch CMDQ on in the panel
   and tap Apply: the warning names the collar, the search interval and a reconnect time, and
   nothing is written until "Switch on and disconnect". Cancel keeps the changes pending.
2. Confirm: the other changes are written first, the collar disconnects, and the overlay says
   "Disconnected for a CMDQ scan" with the time. Check that the collar really advertises again
   at about that time (firmware: first scan = search interval) and that Reconnect then works.
3. On a phone, download all logs: the result overlay scrolls and OK can be tapped; check the
   GPS fix result and the import preview on a short (landscape) screen as well.

## Log download speed (2026-12-04, hardware test pending)

Tim saw large log downloads slow down as they went on. The firmware sends at a fixed pace (one
packet, then 100 ms of sleep), so the app was the likely cause: its IndexedDB mirror copied the
whole capture every 25 packets and every packet added two Debug log lines. Both are gone, and
the Debug log now writes a speed line every 10 s (see README, Raw log downloads). Verify on
SP051307 with a full flash, on a phone, with the Debug log open:

1. Download all logs: the speed in the overlay stays about the same from start to end, and the
   "app ... ms per packet" in the summary lines stays small and does not grow.
2. Download all messages of one rare type: the speed dips while the collar skips other types
   ("no data for n s" lines) and comes back; the app time stays small.
3. Close the tab mid-download and reopen: "Interrupted log download found" offers the packets
   received so far, and the saved file has them all in order.

Question for the firmware team: the 100 ms sleep after every packet caps a Bluetooth download at
about 2.4 KB/s (10,000 packets take at least 17 minutes). The Bluetooth thread already waits for
free buffers (`bt_nus_send`), so for a Bluetooth reader the sleep could be much shorter or gone.
Is it there for a reason (watchdog, other threads, flash wear)?

## DFU from 6.14.1 disconnects at the start of the upload (reported 2026-11-30, retest pending)

A user's RangerEdge 1.8 (firmware 6.14.1, battery 3.51 V) lost the connection every
time within 5 s of "Upload begin", before the first chunk ack, with 3 packets in flight and
MTU 240. The firmware side is the same as 8.0.x (NCS 2.2, identical partitions and MCUmgr
config, internal secondary slot); 6.14.1 reboots on a supervision-timeout disconnect (fixed in
7.2.0), and her status already showed a soft reset (reset 4) with 0 days uptime. Her Chrome
was translating the page into Dutch. The app now uploads one packet at a time on firmware older
than 7.2 and logs timestamps, the first ack and the moment of a lost connection. Ask her to:

1. Turn page translation off, keep the phone within 1 m of the collar, and run the DFU again
   (Packets in flight should read 1 by itself). If it still drops, also set the MTU to 120.
2. Send the whole Debug log either way, plus phone model, OS and browser version. "First ack
   after n s" tells whether the collar answered at all; "Connection lost ... n s after it
   started" tells when it dropped.
3. After a failed attempt, reconnect and send the log: reset `04` with uptime 0 in the status
   line (`04F40E04...`) means the collar rebooted.
4. Pipelined uploads (3 in flight) have not been confirmed on hardware either: run a full DFU on
   SP051307 with 3 and with 1 packet in flight and note the times.

Tim's own DFU of a RangerEdge on 6.15 to 8.0.3 (2026-11-30, after the change above) completed:
one packet in flight was picked by itself, the collar answered the first packet only after
about 16 s (the full slot erase, see README), the upload ran 3 min at about 2 KB/s at MTU 160,
and the reconnect after the swap took 45 s. Since then the first packet waits up to 30 s, so the
MTU stays at 240. Her drop came within 5 s of the start, during that erase: if her retest still
drops, the erase while her phone holds the link is the prime suspect (a firmware question:
`CONFIG_IMG_ERASE_PROGRESSIVELY=y` would erase page by page as data arrives).

## DFU reconnect on Chrome for macOS, Actions import, LoRaWAN feature row (2026-11-12, hardware test pending)

Tim reported that the automatic reconnect after a DFU does not work in Chrome on a Mac. Likely
cause, not yet confirmed on a Mac: `gatt.connect()` without a timeout (see README, DFU flow).
Each attempt is now cut off after 20 s and retried, and "Scan for device" appears after a minute.
Verify on a Mac with Chrome against SP051307:

1. DFU to the next release and watch the overlay: the attempt counter keeps going up (Debug
   log: "Auto reconnect attempt n failed: no answer within 20 s" while the collar swaps), and
   the collar reconnects by itself once it advertises again. Note after how many seconds.
2. If it still does not reconnect: after a minute tap "Scan for device", pick the collar (it may
   be listed as "Zephyr..."), and the verify step runs. Send the Debug log either way, so we
   can see whether the attempts fail fast, time out, or connect but fail on the SMP service
   (a cached GATT table on macOS would show as a service error after a connect).
3. Actions card: Import settings opens the file picker and the preview; with the credentials
   box under All settings unticked, the preview says credentials are skipped.
4. Features card: the LoRaWAN row shows the collar's region, data rate (Custom ADR) or ADR
   profile, status and rejoin intervals; it changes with an edit in the Network panel.
5. Import preview checkboxes: import a profile with several changes, untick one, Import: the
   progress lists only the ticked ones, and afterwards the unticked setting still has its old
   value on the device (All settings list).

## Feature settings editable while the feature is off (2026-11-11, hardware test pending)

Panels no longer grey out a feature's settings while its switch is off (see README, Guided
settings). Verify on SP051307: with CMDQ off, set the searched MAC and the intervals, apply, read
back, CMDQ still off; then switch CMDQ on and apply: it is written last. Same for the fence
interval with fencing off, and the Iridium day and night schedule with satellite sending off.

## Recent stored messages in the Logs card (added 2026-10-20, hardware test pending)

The Recent Status Logs card was folded into the Logs card and generalised: the message type
selector drives "Show latest 10 stored messages" for any port. A headless replay of flash-log
records checks the status table, a short position, a BLE scan and a timestamp message. Verify
on SP051307: latest 10 status messages still render as before; pick "ublox short message" and
confirm the rows show coordinates and the fix time; pick a type with no stored messages and
confirm the "No ... messages found" line; change the type after a load and confirm the old rows
clear; the download of all messages of a type still works from the same selector.

## Device card with the Connect app icons (added 2026-10-20, hardware test pending)

The fixed status bar became a sticky device card above Status with the collar's animal icon
(from the Connect app) and name. Verify on SP051307 (rangeredge): the card shows the ranger
icon and "Ranger · rangeredge v1.8" after the first status message, stays at the top while
scrolling through the panels and turns compact, the pending chip and Disconnect still work
from the stuck card, and the card disappears on the DFU page and after disconnecting.

## Panel changes of 2026-10-20 (hardware test pending)

Data rate picker in the Network panel (DR with SF and bandwidth per region, RP002 tables),
S-Band satellite split out of the Iridium panel, WiFi and BLE scanning split into two panels,
"Tracker search (CMDQ)" renamed to CMDQ, Air quality split out of Sensors, Memfault diagnostics moved to Device and security, every panel folded on mount. Verify on SP051307: with
the Custom ADR profile the data rate list follows the region (EU 868: DR0 = SF12; US 915:
DR0 = SF10) and an applied value reads back; the S-Band panel edits send interval, mode and
frequency and the Iridium panel no longer shows them; a v6 collar shows the S-Band
credentials group; the two scanning panels still hide the old scan settings blocks.

# Ideas for future investigation

## Sequential multi-device DFU (fleet update) over Web Bluetooth (idea, 2026-10-23)

The Android Smart Parks Connect app updates several collars one after another. Tim asked
whether Web Bluetooth allows the same. Assessment:

- Not possible: a scanned list the user ticks several collars in. The browser chooser is the
  only scan in shipping Chrome and Edge and it is single-select; the scanning API that would
  let the app list nearby collars is still behind a flag.
- Possible: collecting the collars with one chooser tap each ("Add collar"), then running the
  whole queue unattended. A chosen device object can be connected to at any time without a
  gesture (the DFU page already reconnects to the rebooted collar this way), and Chrome keeps
  the permission across page reloads and can hand the granted devices back.
- Proposed flow: a Fleet update page with an Add collar button and a queue; optionally a short
  connection per collar to read hardware type and firmware version so the bundled file is
  matched before starting; one Start tap; the runner does connect, PIN, status, upload,
  reset, wait for the swap, reconnect, verify the hash, disconnect, next collar; a results
  table with done, failed and skipped, failures do not stop the queue.
- Constraints: the tab must stay in the foreground on Android (a backgrounded tab loses
  Bluetooth); each collar costs the upload time plus about a minute of swap and reboot; the DFU
  code keeps single-device state in session storage and page variables, which a queue must key
  per device; Bluefy on iOS is uncertain (retained objects likely work within a session,
  persistent permissions probably not), so Chrome and Edge first.
- First step when picked up: a prototype of the Add collar queue plus the sequential runner
  reusing dfu/dfu.js, tested against two collars.
