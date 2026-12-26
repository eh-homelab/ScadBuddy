# The phone app (app/ScadBuddy)

A .NET MAUI Android app (#7905). Its screen is ScadBuddy's `/scan` page in a WebView. The
app adds what the browser lacks: native NFC, including Bambu MIFARE Classic reads. It also
pairs with ScadBuddy as a device (#8244, spec `docs/superpowers/specs/2026-11-27-devices-design.md`),
so pages, flows and the assistant can call its NFC and camera.

## Commands

```bash
cd app/ScadBuddy
dotnet workload install maui-android   # once
dotnet build -f net10.0-android -c Release -p:AndroidSdkDirectory=$ANDROID_HOME -p:JavaSdkDirectory=$JAVA_HOME
adb install -r bin/Release/net10.0-android/com.ehhomelab.scadbuddy-Signed.apk
```

`app/Taskfile.yml` ([go-task](https://taskfile.dev) v3) does both in one step: `cd app && task
phone` builds the latest origin/main in a worktree of its own (`~/.cache/scadbuddy-app-build`) and
installs it over adb on port 5039. `REINSTALL=1` uninstalls first (needed over a CI build's key).

CI's `android` job (`ci.yml`, lane `android` in `select-lanes.sh`) runs the tests and the same
build on `ubuntu-latest` with JDK 17. It pins the .NET SDK (`10.0.301`, in `app/global.json` too: the runner image also has a .NET 11
SDK, which `dotnet` would otherwise pick, and whose manifests conflict with this workload set) and the workload set
(`dotnet workload install maui-android --version 10.0.303.1`), the pair measured working here on
2026-11-27 (`dotnet --version`, `dotnet workload --version`); move them together. The tests (`app/ScadBuddy.Tests`, xunit on `net10.0`, no
Android) compile the app's pure files by link (the `Compile` items in `ScadBuddy.Tests.csproj`), with the task fixtures in `ScadBuddy.Tests/fixtures/tasks/`:

```bash
cd app/ScadBuddy.Tests && dotnet test
```

## Wireless adb

From WSL, run adb's server on port 5039: `~/android-sdk/platform-tools/adb -P 5039 nodaemon server`
(5037 hangs: under mirrored networking, Windows holds it). A phone with Advanced Protection takes
an APK only over wireless debugging: pair once with `adb -P 5039 pair <ip:port> <code>` (the code
from "Pair device with pairing code"), then the phone shows in `adb -P 5039 devices` through mDNS.
The app logs each read under the logcat tag `ScadBuddyNfc`.

## Phone checks

The toolbar (#11785): "Printers" shows each printer's state, its "Open" goes to that printer's
page, and Back returns, in the end to the scan page. "Printers" tapped again while it shows
reloads it, and one Back still leaves it (#11875).

With the app installed and paired, and the app behind:

```bash
adb -P 5039 shell dumpsys activity services com.ehhomelab.scadbuddy   # TaskService, isForeground=true
adb -P 5039 shell dumpsys notification --noredact | grep -A3 questions  # a posted task
adb -P 5039 logcat -d -s ScadBuddyTasks | grep task_service.stop       # why TaskService stopped
```

Then open a flow task the phone's owner may answer (a confirm, an enum, a scan by tag and by
code, a photo, an entity), answer each from the phone, and read the run: each answer is there
with `answered_by` "… via device …".

The away origin's fallback past `DeviceProtocol`'s rules (#8709) is Android-only:
`DeviceLink.Dial` takes `ws.HttpStatusCode` 0 as "no HTTP answer", and `SendFirstAnswered`
sends a heartbeat or a renewal's challenge at the away origin after the paired one gave none.
The renewal itself goes to the origin its challenge reached and is never sent twice
(`DeviceProtocol.Resendable`). With
`device_away_url` set and the phone paired on the LAN host, turn Wi-Fi off, stop the app
(`adb -P 5039 shell am force-stop com.ehhomelab.scadbuddy`) and open it: the Devices page
shows the phone online, and a question posted then reaches it.

The cancel of a question that left the inbox (#8788) is Android-only. With the app behind, answer
one posted task on the web and "Stop and forget" the run of another: `dumpsys notification`
lists neither within a few seconds. Then swipe the app away with a question posted, answer it
on the web, and open the app: the first list read cancels the question.

The scan pick step's wiring has no unit test (`ScanControl.HoldsRead`, `TaskPage.AutoSend`;
only `TaskForm.HoldsRead` is tested), so check it by hand on a task with two scan fields, one
that takes spools and one that does not:

1. In the spool field, read a tag with no match, so the pick step opens. Type an unknown code
   (for example `S-99999`) and press Enter. The field says "No spool has that code…".
2. Read a matching code in the other field. If the spool field is optional, the answer sends
   by itself ("Sent …") without the refused code (#8940). If it is required, nothing sends.
3. With the spool field optional, type a new code in it and do not press Enter, then read the
   other field again. Nothing sends: a code that no lookup has checked holds the read (#8828).
   With the field required, nothing sends whether or not the code holds the read.

The hit list (#9505) has no unit test of its drawing either. In a field that takes spools, take a
photo of a box's EAN whose spool type has that GTIN and two spools: both show, with "type GTIN"
and the number in bold. Tap one: the field fills with its code. In airplane mode a tap says that
the code was not looked up, keeps it in the entry, and sends nothing. The list is the pick
step too (#11448). On a task with a second, optional scan field, read the EAN again and:

1. Type another spool's code under the list and do not press Enter. The list goes, and the step
   says to press Enter. Read a matching code in the other field, then press Send: nothing sends
   either time, and Send says "Press Enter to look this code up first."
2. Press Enter. The field shows the spool's name with its code.
3. Read the EAN again, tap a hit, and change the code in the entry before the lookup ends (a slow
   network helps). The step shows with your code in the entry, and Enter looks that code up.

`DeviceMethods.NfcWrite` takes each tap's backup and consent step through `WriteBackup.Tap`
(`DeviceProtocolTests` `AWriteBacksUpTheTagAskedAboutOnceWhateverTheTaps`). The call screen
and the uploads are Android-only, so check them by hand with an `nfc.write` call to a tag
that holds other records:

1. Tap the tag. The screen asks "Keep the tag" or "Write over it", and the call has one
   `tag_dump` upload.
2. Tap it again before you answer, then press "Write over it" and tap it once more. The tag is
   written, and the call still has one backup upload: the taps of the asked tag with the same
   records use the first backup.
3. In a new call, tap the tag, press "Write over it", then tap another tag. The screen says
   "That is another tag", and nothing is written.

The stream read (#8778, `DeviceMethods.NfcStream`) is Android-only; its pure parts
(`ReadArgs`, `ReplyOf`, `StreamResult`, `StreamEnd`, `StreamSeen`, `StreamAsks`) are in `DeviceProtocolTests`.
Check it by hand with a paired phone in front and a box of Bambu spools:

1. Start a receive by RFID from an invoice page. The phone shows the call screen with Done, and
   the screen stays on.
2. Tap a boxed Bambu spool. The tally line moves.
3. Tap it again. The screen says "Already read".
4. Tap its other side. The tally line says "Already read" (core's reply: the tray UID is the same).
5. Lift a tag at once. The screen says to tap it again, and the next tap of it is sent.
6. Tap a spool whose line asks refill or spool. The choice buttons show; press one. A second
   such spool tapped while the first choice is open shows its choice after the first is pressed.
7. Press Done. The call ends `done`, and the run goes on. `adb -P 5039 logcat -d -s ScadBuddyNfc`
   shows one `stream read <UID> status=…` line per sent read, with no block data.

The raw memory read of a tag that reads as blank (#9566, `NfcBridge.RawCheck`, `NfcVTag.ReadRaw`)
is Android-only. Check it by hand with an NTAG that holds other data outside an NDEF message (for
example, write raw pages 4 to 7 with NXP's NFC TagInfo or a Proxmark3, and leave the capability
container as it is or clear it), and with a fresh NTAG:

1. Tap the fresh NTAG on the scan page. `adb -P 5039 logcat -d -s ScadBuddyNfc` shows its read
   line with `raw=blank`. A page "Write tag" writes it with no question.
2. Tap the NTAG with other data. The read line shows `raw=data`. A page "Write tag" asks
   "Write over the tag?" and says the backup does not keep the data; "Keep the tag" writes
   nothing.
3. Start an `nfc.write` call and tap the same tag. The call screen asks "Keep the tag" or
   "Write over it", and says the backup does not keep that data. "Keep the tag" ends the call
   `overwrite_not_confirmed`, and the tag keeps its pages.
4. Do steps 1 and 2 again with an NFC-V tag (an ICODE SLIX), blank and with raw blocks.
5. Do steps 1 and 2 again with an original MIFARE Ultralight (MF0ICU1), blank and with raw
   pages. It does not answer GET_VERSION (#9640). The read line shows `raw=blank` or `raw=data`,
   never `raw=none`, and the tag's `chip` is null.
6. Write raw data to an Ultralight EV1 MF0UL21 past its first 48 user bytes only (for example
   page 0x23), with no capability container. Tap it. The read line shows `raw=data`: the read
   takes all of the user memory that GET_VERSION names (#9607).
7. Lift an NTAG213 for a moment while it is read as blank, then tap it again: the read line shows
   `raw=blank`, and the reading's `tag.chip` is `NTAG213` (#9645).

The settle of an NFC-V tag's kept journal at a tap that a device call turns away (#9589) is
Android-only. Check it by hand with an OpenPrintTag tag that has a kept journal (lift the tag
during a page `nfcvWrite`, so the write stops part way):

1. Start an `nfc.write` call, tap a tag that holds other records, and press "Write over it".
2. Tap the OpenPrintTag tag. The call refuses it ("That is another tag"), and
   `adb -P 5039 logcat -d -s ScadBuddyNfc` shows one `nfcv journal <UID> <outcome>` line for
   the tap (`NfcVTag.Settle`).
3. End the call, then tap the tag to an `nfc.read` call. Logcat shows no second `nfcv journal`
   line for the tag: the refused tap settled the journal.

Token renewal (#10853) is Android-only past its pure parts. Check it by hand on a core that has
the renewal routes, with a phone paired again after the app update (an older pairing has no key):

1. Pair the phone. `adb -P 5039 logcat -d -s ScadBuddyTasks | grep device_key` shows no
   `outcome=failed` line, and the device's row on core has `public_key` set.
2. Swipe the app away for more than an hour (or set `SCADBUDDY_DEVICE_IDLE` low on a test
   core), then open it. Logcat shows `device.renew step=Use`, the phone stays paired, tasks and
   device calls work, and `device_renewals` has one `renewed` row for the device.
3. With the app behind and `TaskService` running, revoke the device on the Devices page. The
   next 401 shows `device.renew step=Refused`, and the phone says its pairing ended.
4. Turn on flight mode, wait past the idle hour, open the app, then turn flight mode off. The
   phone stays paired, and within a minute logcat shows `device.renew step=Use`.
5. On a core with no renewal routes (or on the SSO host without their `Exact` paths), do step 4
   again. The retry logs `device.renew step=Refused`, and the link opens with the old token.
   The token's 401 then renews again and is refused, and the phone says its pairing ended
   (the retry's `Refused` branch clears `renewOwed`, so `DeviceLink` `Ended` renews with
   `refused: true`, and `RefusalEnds` ends the pairing). The phone never stays paired with no
   link.

## The published APK

`build-app.yml` (#8376) runs on every push to main that changes `app/` (not only a
`CLAUDE.md`), and on a dispatch. It runs the tests and the `android` job's build with the same
pins, with version code `github.run_number` and version name `1.0.<run number>`. Then it
pushes `app/Dockerfile`, a `FROM scratch` image with only `/scadbuddy.apk` and
`/scadbuddy.apk.sha256`, to `ghcr.io/eh-homelab/scadbuddy-app`, tagged `sha-<7>`, and
`latest` only for a main build: a dispatch of another branch publishes `sha-<7>` alone.
It publishes no GitHub release. To install the latest:

```bash
crane export ghcr.io/eh-homelab/scadbuddy-app:latest - | tar -x scadbuddy.apk scadbuddy.apk.sha256
# or: id=$(docker create ghcr.io/eh-homelab/scadbuddy-app:latest x) && docker cp "$id:/scadbuddy.apk" . && docker rm "$id"
sha256sum -c scadbuddy.apk.sha256
adb -P 5039 install -r scadbuddy.apk
```

CI builds are signed with the runner's debug key, and each runner makes its own. So
`install -r` over an earlier build (CI's or a local one) fails on the signature: uninstall
first (`adb -P 5039 uninstall com.ehhomelab.scadbuddy`), which drops the stored pairing.
That stays until a release key signs every build (the #8376 follow-up).

## Layout

- `MainPage.xaml.cs`: loads the set ScadBuddy address, and runs pairing links (from the
  browser, or a tap link on its own page): it asks "Pair this phone?", then
  `DeviceLink.Pair` claims the code. The toolbar's "Printers" opens the web's printer status
  page (`DeepLink.PrintersPage`, #11785) in the same web view: a Gooey page
  (`tools/go/gooeypages`) needs nothing in the app. Server and Telemetry are in the menu.
- `DeepLink.cs`: `scadbuddy://pair?url=<claim address>` (#8244; it replaced #8157's
  `scadbuddy://scan`). Its pure part (which links are accepted, `OriginOf`, the pairing
  question, and `OpensInApp`: whether an http(s) link opens in the web view) is
  `DeepLink.Links.cs`, which uses no MAUI type.
- `DeviceProtocol.cs`: the pure part of the device link: the claim body, the stored pairing,
  the realtime socket's frames, the away origin a pairing dials when its own gives no HTTP
  answer (#8709: `AwayOriginOf`, `NextOrigin`, `OriginFor`, `RequestOrigins`, `Resendable`), a call's events (`tag_found`, `tag_progress`, `tag_lost`) and
  result, the tag dump, and the `nfc.write` record check. It uses no MAUI or Android type.
  Core's side is `tools/go/core/internal/devices` and `internal/realtime` (`device.go`).
- `Platforms/Android/DeviceLink.cs`: the phone as a paired device. The token is in
  `SecureStorage`. While the app is in front, or while `TaskService` holds it, it holds the
  realtime socket's device path (`/api/v1/devices/ws`, `Authorization: Bearer sbdev_…`, subscribed to `device:<id>`,
  then to `tasks` on a frame of its own), and posts `/api/v1/devices/heartbeat` every 30 s with
  `{"foreground": bool}` (a change of front sends one at once). It runs one
  `device.call_requested` at a time, and posts its events, uploads and result. After each
  `subscribed` for `device:<id>` (every connect), each `resync`, and each accepted
  heartbeat in front that follows none, one behind, or an accepted one in front a minute or more
  before (core lists open calls only to a device in front, `front_at`, #8624), it reads `GET /api/v1/devices/calls/open` (#8263), one read at a time (`CatchUpGate`), tried again
  with backoff on a transient failure, and runs each call it has not seen yet. Listed calls run
  one after another: while a call runs, a listed call waits (it is not marked seen), and the
  end of the running call reads the list again (only when a listed call waited). A call from the socket that comes while another runs
  still ends `busy`. The tests cover the pure parts (`Frame.Subscribed`, `OpenCallsOf`,
  `CatchUpStepOf`, `CatchUpGate`, `CatchUpAfterBeat`); that `DeviceLink` starts a read on `subscribed`, on
  `resync`, after such a heartbeat and at the end of a call a listed call waited for is Android-only and is checked by hand on the phone. It hands
  `task.changed` and `resync` to `TaskInbox`, and sends the `tasks` subscribe again and reads
  the list every 5 minutes. A 401, or close code 4401, renews the token first when the pairing
  has a renewal key (#10853, below), and ends the pairing when core refuses the renewal or the
  pairing has no key.
- Token renewal (#10853, spec `docs/superpowers/specs/2026-11-27-devices-design.md` "Token
  renewal"; core's side is `tools/go/core/internal/devices/renew.go`):
  `Platforms/Android/DeviceKey.cs` makes an ECDSA P-384 key in the Android Keystore at each
  pairing, under an alias of its own (`DeviceProtocol.NewKeyAlias`), and the claim sends its
  public half (`ClaimBody`'s `public_key`). The pairing keeps the alias only when core answers
  `renewable: true` (`PairingOf`); else the key is deleted, and the pairing works as before
  and cannot renew. The stored pairing (`SecureStorage`) holds the alias, never key bytes; the
  last accepted heartbeat's time is in `Preferences` (`scadbuddy.device.last_beat`).
  `DeviceLink.RenewOrEnd` runs one renewal per pairing: every 401 of the pairing waits for it.
  It asks `renewal-challenge` with the token, signs `DeviceProtocol.RenewalMessage` with
  `SHA384withECDSA`, and posts `renewal`; the new token replaces the old in the stored pairing
  (`Keep`), and the link opens again. A running call's requests take the renewed token
  (`DeviceProtocol.Fresh`). `DeviceProtocol.RenewStepOf` decides each step: a 410 asks
  for a new challenge once; a 401, 403, 404 or a 200 that is not core's answer ends the pairing;
  no answer, a 408, a 429, a 5xx or a signing error keeps it. Then one retry is scheduled after
  `DeviceProtocol.RenewWait` (a 429's `Retry-After`, else a minute), the next `Open` renews
  first, and a 401 meanwhile waits for that retry. `Open` also renews first when the last
  accepted heartbeat is `DeviceProtocol.RenewAfterIdle` old or older (`RenewOnOpen`), so a phone
  Android stopped for over an hour comes back with a live token. When no 401 has waited for that
  renewal or its retries (`renewOwedRefused`) and core refuses it (a core without the routes),
  the link opens with the token as it is, and only its first 401 can end the pairing. A new pairing deletes the old pairing's key,
  and an ended one deletes its own. The pure parts are in `DeviceProtocolTests` (`RenewalVectorVerifies`
  checks core's signature vector); the Keystore, the single renewal and the reopen are
  Android-only and are checked by hand (see "Phone checks").
- Flow questions on the phone (#8574, spec
  `docs/superpowers/specs/2026-11-28-native-task-screens-design.md`, plan
  `docs/superpowers/plans/2026-11-28-native-task-screens.md` Part B):
  - `TaskForm.cs` (pure, tested): a task as core's device task routes send it (`TaskQuestion`'s
    JSON plus `native`, `fallback_url`, `context_view`), the control each field takes (spec
    §6.4; `Fields` is null for a field the app does not draw, the second guard after
    `native`), the answer and the local check, the context blocks, and the replies of the
    answer, photo, scan and labels routes.
  - `Platforms/Android/TaskInbox.cs`: the live list over `GET /api/v1/devices/tasks` and
    `GET /api/v1/devices/task?id=`, and `task-answer`, `task-photo`, `task-scan`,
    `task-image` and `task-labels` (#10360: a `print_labels` context block's button,
    `ContextViews` `Labels`; `TaskForm.LabelsReply` says what core answered). A `write_tag`
    block (#10365, `WriteTagBlock`) has a Write tag button that opens the place's page with
    `?write=tag` in the web view (`TaskForm.WriteTagPath`, a path that `MainPage.OpenLink` puts
    on the web view's origin), where the page writes the tag through the app's own Web NFC. A task notifies once per id in a process (`Arrived`). A 404 from the list
    (a core without the routes) is no tasks; a 403 `device_tasks_off` empties the list.
    Its reloads, `task.changed` reads and an answer's removal run one at a time through
    `TaskReadGate` (in `TaskForm.cs`, tested), each turn bounded to 60 s with `WaitAsync`; a
    turn past it changes nothing (`Turn.Commit`). The bound does not trust the request's token:
    `AndroidMessageHandler`'s read and connect timeouts are 24 h
    ([source](https://github.com/dotnet/android/blob/main/src/Mono.Android/Xamarin.Android.Net/AndroidMessageHandler.cs)), so a read parked after the
    network went away would otherwise hold the gate and stop every later reload (#9077).
  - `Platforms/Android/TaskService.cs`: the foreground service that keeps the socket with the
    app behind, from pairing (or the next resume) until the app is swiped away or the pairing
    ends. Its type is `connectedDevice` (#9551, `ServiceLife.ForegroundType`): "interactions with
    external devices that require a Bluetooth, NFC, IR, USB, or network connection", with the
    manifest's `NFC` permission as its prerequisite
    ([service types](https://developer.android.com/develop/background-work/services/fgs/service-types#connected-device)).
    Android 15's 6-hours-a-day limit (`OnTimeout`) applies to `dataSync` and `mediaProcessing`
    only ([timeout](https://developer.android.com/develop/background-work/services/fgs/timeout));
    `OnTimeout` still stops it at once. It is sticky: after Android kills the process it starts
    it again where it allows, and a refused start stops it until the next resume. Each stop,
    and each refused start, is a `task_service.stop` span (`task_service.reason`:
    `ServiceLife.NameOf`, pure and tested; `task_service.ran_s`, `error.type`), an OTLP log
    line (`ScadBuddy.Tasks`) and a logcat line under `ScadBuddyTasks`. Find them in Tempo with
    `{ resource.service.name = "scadbuddy-app" && name = "task_service.stop" }`.
  - `Platforms/Android/TaskNotifications.cs`: channel `questions` ("Questions for you", high),
    one notification per task tagged with its id, private on the lock screen with the public
    text "ScadBuddy: Question for you", cancelled when the task leaves the list, and when a list
    read does not hold its task (`TaskForm.QuestionsToCancel`, so an earlier process's question
    goes too; #8788). A question is posted only while its task is open, under the list's lock
    (`OpenTasks.WhileOpen` in `TaskForm.cs`, tested), so a post never puts back a question a
    list change just cancelled (#9816). The activity wires the cancels as well as `TaskService`; channel
    `listening` (min) for the service's own. Android 13+ asks `POST_NOTIFICATIONS` when the
    first task or printer's notice arrives, from the activity. A tap carries the extra `task_id` to `MainActivity`
    (`DeepLink.RaiseTask`).
  - `TaskListPage.cs`, `TaskPage.cs`, `TaskControls.cs` (one view per `ControlKind`),
    `ContextViews.cs`, `TaskTheme.cs` (the web's tokens) and `Platforms/Android/TaskReads.cs`
    (a tag read for a scan field, read only, and a photo). The toolbar's "Tasks (n)" opens the
    list. A task with `native` false, a `ui`, or a field `Fields` refuses opens
    `fallback_url` on the web view's own origin (`TaskForm.FallbackOf`). An answer keeps its
    `Idempotency-Key` across retries and takes a new one after a 422.
  - #10359: a context `text` block's Markdown is parsed by `TaskText.cs` (pure, tested):
    paragraphs, lists, emphasis and links. As the web's `Markdown.tsx`, a link is a link only for
    an absolute http or https address; any other keeps its text as plain text. `ContextViews`
    draws a link as underlined amber text that keeps its emphasis. A tap opens it in the web view
    when it is on the web view's own origin (`DeepLink.OpensInApp`, the rule the web view's own
    navigation uses too; `MainPage.OpenLink` closes the task screens first), else outside the app
    (`Launcher`).
  - #8787: a tag or code-photo read that matches (`TaskForm.OutcomeOf`), and an uploaded photo,
    raise `TaskControl.Matched`; `TaskPage` then sends the answer by itself when
    `TaskForm.AutoSends` says so (every required field filled, no confirm, no
    `x-sb-autosubmit` false) and toasts "Sent S-36". A read with no match in a field that takes
    spools opens the scan control's pick step: the read's code in its entry. Enter looks the
    code up through `task-scan` (as a tag with one text record, `TaskForm.CodeTag`, #8828) and
    fills the field only for a found row the field takes (`TaskForm.PickFills`); an unknown
    code stays in the step and sends nothing. Until a lookup fills it, a code typed in the step
    is not the field's answer (`TaskForm.TypedIsAnswer`), so another field's match cannot send
    it, and a manual Send says to press Enter. Such a code holds another field's matched read;
    a looked-up, refused code does not (`TaskForm.HoldsRead`, as the web, #8940). "Back to the
    scan" clears it.
  - #9505: `task-scan`'s `find` holds the finder's hits (`TaskForm.ScanOf`). A read that things the
    field takes match, but no one answer (`ReadOutcome.Hits`, such as a box's EAN), lists them
    under the field (`HitList` in `TaskControls.cs`), grouped by code and kind, each with the
    matched part of its value in bold (`TaskForm.Marked`). A tap looks the hit's code up as the
    pick step does, so #8828's rule holds. Hits of a kind the field does not take are folded and
    do nothing. A core with no finder sends no `find`, and the old outcomes hold.
  - #9003: a photo field with `attach_to` (`FieldSpec.AttachTo`, `AttachField`) uploads through
    `task-photo` with `field` and, for a field, `source` (the scan field's code;
    `TaskForm.PhotoQuery`), and offers the entity's photos from `task-photos` (`TaskForm.PhotosOf`)
    with their bytes from `task-image` with `field`. `PhotoControl` waits while
    `TaskForm.PhotoWaits` says so ("Scan … first"), and follows the scan field's `Edited` event
    (`TaskPage`); a new code drops the photo, and an upload that ends after it is dropped too. A
    picked photo raises `Matched` as an upload does. A refused upload says why by the problem's
    code (`TaskForm.ProblemCode`: core's `reason`, else the last part of Python's `type`;
    `TaskForm.PhotoRefusal`).
- The printers' notices (#11911): `Platforms/Android/PrintNotifications.cs` reads
  `GET /api/v1/devices/notices` after each accepted heartbeat (`DeviceLink.HeartbeatEvery`) and posts one notification
  for each printer that has something to say, on channel `prints` (low: a print's progress, a
  finished one) or `printers` (high: paused, failed, an error, a plate to clear). Each is a Gooey
  `notification` surface from the package that the web's bell runs, so which printers and which
  words are decided in `tools/go/gooeypages/printers/notice.go`, not in the app. `PrintNotice.cs`
  (pure, tested) reads the answer and decides when to alert: once for each new `news`, silently for
  a print's progress, and not again for one that was swiped away (`NoticesSaid`, kept in
  Preferences). A printer that core names in `unread` keeps what it has, so one failed read alerts
  nobody again. Its fixture is core's own answer (`TestTheAppsFixtureIsWhatCoreAnswers`, run with
  `UPDATE_FIXTURES=1` after a change). A tap opens the printer's page in the web view
  (`DeepLink.RaisePage`). A core without the route (404) has none. Away from home, the SSO host
  has to let the path through (clusters `clusters/prod/pomerium/routes/cluster-apps.yaml`).
- `Platforms/Android/DeviceMethods.cs`: the four methods (`nfc.read`, `nfc.write`,
  `code.scan`, `camera.capture`), and the full-screen "Tap the tag" view. An `nfc.write` backs the
  tag up (once per tag and records: a later tap of the same tag with the same records uses that
  backup again, `WriteBackup`), then, when the tag holds data (`DeviceProtocol.WriteGuard`, #8068), or
  reads as blank but its raw memory holds other data (`WriteHolds.RawData`, #9566), asks on the call
  screen (`CallScreen.Ask`: "Keep the tag", "Write over it"). Only after "Write over it" does a
  later tap of the same tag, with the same records, write (`OverwriteConsent`); every other tag
  is refused. "Keep the tag", or the deadline with the question open, fails the call
  `overwrite_not_confirmed`. The deadline after "Write over it" with no later tap of the tag fails
  it `overwrite_not_tapped` (`DeviceProtocol.LastWriteTap`). It reads every write back and fails `read_back_mismatch` on a difference.
  An `nfc.read` takes `{}` (one read) or `{stream: true, title?}` (`DeviceProtocol.ReadArgs`; any
  other args fail `bad_args`). A stream (#8778, `NfcStream`) keeps the screen on and reads tag after
  tag until the person presses Done: each tag is read with resume, its dump goes up as a `tag_dump`,
  and its read is posted to `POST /api/v1/devices/call-read?call=` (`DeviceProtocol.StreamRead`).
  Core's reply (`DeviceProtocol.ReplyOf`) goes on the tally line, and its choice on up to four
  buttons; a choice that comes while another is open waits behind it (`StreamAsks`), and a press
  posts `call-answer` (`DeviceProtocol.AnswerBody`). A UID the call has sent is not read again
  ("Already read", `StreamSeen`). A read that did not reach core (no answer, a 502, another
  refusal, or a 200 that is not core's reply) or that went up partial is forgotten, so the next
  tap of that tag sends it ("Not sent: tap it again", or `StreamRefused`'s text for a 4xx); core
  answers a read it already has as that read. Done ends the call
  `{outcome: "done", result: {reads: n}}` (`DeviceProtocol.StreamResult`), and Cancel ends it
  `cancelled`. Any other end after a `call-read` post went out, answered or not, ends it done with
  core's own count; with no post it ends `ended` (core's end), `not_sent` (tags were tapped, none
  went up) or `no_tag` (`DeviceProtocol.StreamEnd`).
  Core's routes are in `tools/go/core/README.md` (the devices routes and "A stream call").
- `Platforms/Android/TagLaunchActivity.cs` and `TagLaunch.cs` (the filter's action; #9550): a tag
  tapped while the app is closed or behind opens the app through the activity's
  `TECH_DISCOVERED` filter (`Platforms/Android/Resources/xml/nfc_tech_filter.xml`: MIFARE
  Classic, NDEF). The activity only brings `MainActivity` forward with the launcher's
  own intent and finishes; reader mode then takes the person's next tap. The intent's tag is
  never read: the activity is exported, so any app can send it with a forged `EXTRA_TAG`, and
  neither the extras nor the Tag parcel can be authenticated. None of its extras or data reach
  `MainActivity`: the activity starts `GetLaunchIntentForPackage`'s intent, never its own, so
  no device call, task scan or page scan gets a launch tag.
- `Platforms/Android/NfcBridge.cs`: reader mode, MIFARE reads (keys from the
  [RFID Tag Guide](https://github.com/Bambu-Research-Group/RFID-Tag-Guide)'s HKDF), NDEF
  reads and writes, and the bridge to `Resources/Raw/nfc-polyfill.js` (Web NFC's `NDEFReader`).
  A running device call takes every tap (`StartCall`), and a read tells it its progress
  (`ITagProgress`). Within one tap, a MIFARE sector that throws, or whose key is refused, is
  tried again after a reconnect, within the tap's budget (`MifareRead.cs`, pure and tested:
  the budget, the step after each try of a sector (`MifareRead.Step`: retry, advance or give
  up), when a read is complete, the toast and the span's error kind; #9096). A `Reconnect` that
  throws ends the read like any other error; that path is Android-only. A read with
  a refused sector or an error stays partial (`Partials`), and the next tap of that UID reads
  only the missing sectors. The `nfc.read` span has `nfc.mifare.retries`, and its status is
  Error when the read is not complete.
  A page write reads the tag back on the write's own connection (Android dispatches a tag only
  when it finds it, and a new connection just after the write failed on prod, #8362); with no
  read-back the page asks for a second tap. A failed NDEF read is a `readingerror`, never a
  reading with no records. Each NDEF reading carries `tag`: the NTAG or Ultralight EV1 chip from
  GET_VERSION (`TagMemory.ChipOf`), its user memory, `Ndef.getMaxSize()` and `isWritable()`. When its records read as blank (none, or
  only empty ones), `ReadTagFor` also reads the tag's raw memory (NFC-V blocks through
  `NfcVTag.ReadRaw`, NTAG and Ultralight pages through `MifareUltralight`, never past the user
  memory GET_VERSION names, `TagMemory.UltralightDataBytes`) and puts what it
  holds in `tag.raw_memory` (#9566): `blank`, `ndef`, or `data` outside an NDEF message; null
  for another chip or a read that failed. The rule is `TagMemory.cs` (pure, tested): a TLV area
  of NULL, lock control, memory control and NDEF TLVs up to the terminator is valid, and the
  bytes after the terminator are not read; with no capability container, only all-zero memory
  is blank. The logcat read line names it (`raw=`).
- `NfcVMemory.cs` (pure, tested) and `Platforms/Android/NfcVTag.cs`: ISO 15693 (NFC-V) tags
  (#8067). `NfcVMemory` builds the addressed request frames (flags `0x22`, the UID in
  `Tag.getId()` order), reads a reply's data, finds the NDEF message after the capability
  container, checks a write plan (`Refusal`) and decides what a journal finds (`Resolve`,
  `Rollback`). `NfcVTag` does the I/O: each command is tried `NfcVMemory.Tries` times, and a
  READ MULTIPLE BLOCKS chunk that fails is read block by block. The capability container's
  size (`NfcVMemory.MemorySize`) is the whole memory, the container included. `NfcBridge`
  settles the tag's journal once on each tap, before the tap reads or writes the tag: a page
  write's or a device call's tap as it arrives (`NfcVMemory.SettlesAtTap`), so a tap the call
  turns away without a read settles too (#9589), and a scan's tap in `ReadTagFor`. A read of a
  tap that settled takes that settle and does not settle again (`TapSettles`, keyed by the
  tap's `Tag`; tested). A read then takes the tag's cached NDEF message, else
  its raw read; after a rollback, or a settle that failed, it reads the tag again and never
  takes the cache. The page's `nfcvRead` and `nfcvWrite` (`nfc-polyfill.js`) read the tag's memory and
  write core's OpenPrintTag consumed-weight plan. A write checks the lock status (GET MULTIPLE
  BLOCK SECURITY STATUS) and each block's old bytes before it writes, keeps the journal in
  `Preferences` (`scadbuddy.nfcv.journal.<UID>`) when more than one block changes, and reads
  every block back. A torn write goes back to the old bytes at the next tap of that UID. When a
  journal block does not read at a tap, nothing goes back and the journal stays (`Unread`). This
  path is Android-only and is checked by hand on the phone with an OpenPrintTag tag.
- `Platforms/Android/ScanChromeClient.cs`: the camera and the location, for the set origin only.
- `Telemetry.cs`: OTLP/HTTP traces, metrics and logs (`scadbuddy-app`). Every device request
  (`DeviceLink.NewClient`'s handler, `Traced`) is a client span named by its method and route
  template (`DeviceProtocol.RouteOf`: no query, a call's id as `{call}`), with its status or
  error type, and sends `traceparent`, so core's server span joins its trace (#9077).
  `TaskInbox.Reload` is a `tasks.reload` span (`tasks.trigger`, `tasks.outcome`, the status,
  `error.type`, `tasks.open`, `tasks.dropped`, `tasks.gate_wait_ms`) and one logcat line under the tag
  `ScadBuddyTasks` with the same fields and the trace id. A list core did not send (a 200 that is
  no JSON list) is `parse_failed`, with `TaskForm.ListShape`, the content type and the length.
  `tasks.dropped` counts the items `TaskForm.ListOf` left out of a list it took.
  Find them with `adb -P 5039 logcat -d -s ScadBuddyTasks`, and in Tempo with
  `{ resource.service.name = "scadbuddy-app" && name = "tasks.reload" }`.

## Rules

- A Bambu tag is never written. `nfc.write` refuses every MIFARE Classic tag
  (`bambu_tag`), and core never sends a MIFARE block, sector or key.
- An `nfc.write` replaces a tag's data only after the person presses "Write over it" on the
  call screen and then taps that same tag again (#8068, `DeviceProtocolTests` holds `WriteGuard`
  and `OverwriteConsent` to it): a tag that holds any record but an empty one, other than the
  records to write, or a tag with no such record whose raw memory holds other data (#9566,
  `TagMemoryTests`; the backup holds records only, so the question says it does not keep that
  data). A second tap alone is never consent. Core's
  approval does not show what the tag holds, so it is not that confirmation. The page's own
  writes go through `frontend/src/lib/tagWrite.ts` `writeWithBackup`, which asks on screen.
- An OpenPrintTag consumed weight (#8067) is written as raw blocks, through the page's
  `nfcvWrite`. Core sends only aux-region blocks, each with the old bytes it planned from. The
  app reads the tag's memory first, then refuses a plan for another UID or block size, a tag
  with no OpenPrintTag record, a block before the block that holds the record's payload start
  (the capability container and the NDEF headers are never written), a block outside the
  plan's aux range, a block that is not one block long, a locked block, or old bytes the tag
  does not hold (`NfcVMemory.Refusal`, `NfcVTag.Write`). While the app keeps a journal of an
  earlier write to the tag, it refuses both `nfcvRead` and `nfcvWrite`, and the next tap
  settles the journal first (`NfcVMemory.KeptJournalRefusal`).
- The app announces only `nfc.read`, `nfc.write`, `code.scan` and `camera.capture`. ScadBuddy
  is not a device platform: add no other method.
- Only the set origin's page gets the NFC bridge, the camera and the location. A pairing
  link always asks first. The question names the link's origin in punycode, and the set
  address too when it differs.
- Without `TaskService`, the socket and the heartbeat run only while the app is in front: they
  stop in `OnPause` and start in `OnResume`. With it they go on behind, and the heartbeat says
  `foreground: false`, so core sends no NFC call to a phone behind. A running call goes on
  while a photo pauses the app.
- A notification shows a task's title and its first entity card's title only, never other task
  content, and is private on the lock screen. Nothing logs a task's schema, context or answer.
- Bytes go up as one blob per read (`tag_dump` or `scan_image`, `POST /api/v1/devices/uploads`),
  never in an event or a result. A tag dump never holds a sector trailer (its keys).
- Take the routes, the JSON shapes and the event kinds from core's code and tests, not from
  the plan. Change `DeviceProtocol.cs` and its tests with them.
- Telemetry (spans, metrics, OTLP logs) never carries a UID or block data. A call's span is
  `device.call`, with `device.method`, `device.outcome` and the error's code only
  (`DeviceProtocol.CodeOf`). The local logcat line (tag `ScadBuddyNfc`) names the UID and the
  block counts, never block data.
- A task's id, title, schema, context or answer is in no span and no log line, the reload's
  included: it records counts, statuses and error types only.
- The renewal key's private half never leaves the Android Keystore: the app keeps only its
  alias, and logs and telemetry carry no key, challenge, signature or token (#10853). A renewal
  never moves the hard cap.
- A device route the phone calls must also be a public path on the SSO host
  (eh-homelab/clusters `clusters/prod/pomerium/routes/cluster-apps.yaml`, `scadbuddy-devices` and
  `scadbuddy-devices-stream`). Without it, a phone paired on that host gets Pomerium's sign-in
  page, a 200 `text/html`, in place of core's answer (#9077).
