# What ScadBuddy's LAN send actually does

From `backend/scadbuddy/printers/print_activities.py` and `printers/lan.py`, and the
Temporal histories of the November 2026 keychain runs.

## The PrintRun workflow

`print_check` → `print_insert` → `print_plan` (copies the library file; result holds
the copy's `library_file_id`) → update answered to the client (`status: running`) →
`slice_run` (task queue `library`; result `slice_id`, `preset_key`) →
`print_sliced_upload` (result: the sliced native library file id) →
`print_start_enqueue` → `lan_upload` (FTPS to the printer; result `remote_name`,
`md5`, `bytes`, `filament_count`, `rack`) → `lan_print` (MQTT `project_file`; result
`subtask_name`, `started_at`) → `print_record` → `print_finish` → `print_succeed` /
`print_fail` → child `FollowPrint` (`follow-print-<subject>`).

The slice is cached by `preset_key` (printer preset, process, filament presets, plate,
bed type, prime tower settings, spool ids), so a rerun with the same choices slices in
seconds.

## The project_file command it sends

```
url: ftp://<remote_name>, param: Metadata/plate_<n>.gcode, md5,
subtask_name: scadbuddy-<run8>-p<n>, use_ams, ams_mapping: [flat],
bed_type: "auto", timelapse: <input>, layer_inspect: true,
bed_leveling: <on>, auto_bed_leveling: <0|1|2>,
flow_cali: <on>, extrude_cali_flag: <0|1|2>, extrude_cali_manual_mode: 0,
nozzle_offset_cali: <0|1|2, 0 on one nozzle>, vibration_cali: <bool>,
project_id/profile_id/task_id/subtask_id: "0", nozzle_mapping: [rack picks] (optional)
```

The four calibrations (#8725) come from `print_output`'s `options`, else the remembered
choice, else Bambuddy's default: bed levelling, flow dynamics and nozzle offset `auto`,
vibration on. Each int is off 0, on 1, auto 2; each bool is true only for `on`. The keys
are the ones Bambuddy's `start_print` sends (`printers/lan.py` `calibration_fields` cites
them). Measured on the H2C on 2026-11-29 (OTA 01.03.00.00): the default start and the
all-`on` start were both taken, and each `stg` stage list queued nozzle offset (39), flow
dynamics (8), bed levelling (1) and the vibration sweep (3) (`references/printer-signals.md`).

## Things the run record gets wrong

- `get_print_progress` for the file read `null` for a run that was printing, after the API pods rolled during the call.
- `FollowPrint` for that run settled in five seconds: it read the previous job's `FINISH` under the new name before the printer switched. The native follow keys on `subtask_name` and `gcode_state`, and the printer reports the old state under the new name for a moment (#4935 is the same window on the error side).
- Four workflow tasks timed out at 10 s each while the run was healthy; that is Temporal persistence slowness and the reason a client sees HTTP 500 "Workflow Task in failed state" for a run that completes.

## Refusals from the printer

`_started` raises `<printer> refused the print: <reason>` from the `project_file` ack.
`ERROR STATE` was the reason both when a job was running and when the printer sat in
`FAILED` after a stop. On OTA 01.03.00.00 (2026-11-29) the printer took a start from
`FAILED` after a stop (`SKILL.md` section 4).
