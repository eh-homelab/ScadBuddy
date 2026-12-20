using System.Text.Json.Nodes;
using Xunit;

namespace ScadBuddy.Tests;

public class DeviceProtocolTests
{
	const string Device = "0f6a2b1c-0000-4000-8000-000000000001";
	const string Other = "0f6a2b1c-0000-4000-8000-000000000002";
	const string Call = "5d1e7c2a-0000-4000-8000-0000000000aa";
	static readonly string Token = "sbdev_" + new string('A', 43);
	static readonly Uri Claim = new("https://sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim");

	static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

	[Fact]
	public void TheClaimAnnouncesTheFourMethodsOnly()
	{
		var body = DeviceProtocol.ClaimBody(new string('n', 150), " Google Pixel 9 ", "1.0");
		Assert.Equal(["camera.capture", "code.scan", "nfc.read", "nfc.write"], body["capabilities"]!.AsArray().Select(c => c!.GetValue<string>()));
		Assert.Equal(100, body["name"]!.GetValue<string>().Length);
		Assert.Equal("Google Pixel 9", body["model"]!.GetValue<string>());
		Assert.Equal(["name", "model", "app_version", "capabilities"], body.Select(p => p.Key));
	}

	[Fact]
	public void AClaimAnswerGivesThePairing()
	{
		var p = DeviceProtocol.PairingOf($$"""{"device_id":"{{Device}}","token":"{{Token}}","expires_at":"2026-11-27T13:00:00Z","hard_cap_at":"2026-12-27T12:00:00Z"}""", Claim);
		Assert.NotNull(p);
		Assert.Equal("https://sb.example", p.Origin);
		Assert.Equal(Device, p.DeviceId);
		Assert.Equal(Token, p.Token);
		Assert.Equal(new DateTimeOffset(2026, 12, 27, 12, 0, 0, TimeSpan.Zero), p.HardCapAt);
		Assert.Equal(p, DeviceProtocol.FromStored(DeviceProtocol.Stored(p)));
	}

	[Theory]
	[InlineData("""{"device_id":"x","token":"sbdev_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","hard_cap_at":"2026-12-27T12:00:00Z"}""")]
	[InlineData("""{"device_id":"0f6a2b1c-0000-4000-8000-000000000001","token":"other","hard_cap_at":"2026-12-27T12:00:00Z"}""")]
	[InlineData("""{"device_id":"0f6a2b1c-0000-4000-8000-000000000001","token":"sbdev_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}""")]
	[InlineData("""{"device_id":1}""")]
	[InlineData("[]")]
	[InlineData("not json")]
	public void AnAnswerThatIsNoPairingIsRefused(string answer) => Assert.Null(DeviceProtocol.PairingOf(answer, Claim));

	[Theory]
	[InlineData(null)]
	[InlineData("")]
	[InlineData("{}")]
	[InlineData("""{"origin":"http://sb.example","device_id":"0f6a2b1c-0000-4000-8000-000000000001","token":"sbdev_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","hard_cap_at":"2026-12-27T12:00:00Z"}""")]
	public void AStoredValueThatIsNoPairingIsNone(string? stored) => Assert.Null(DeviceProtocol.FromStored(stored));

	[Fact]
	public void TheSocketIsOnTheDevicesOrigin()
	{
		Assert.Equal("wss://sb.example:8443/api/v1/devices/ws", DeviceProtocol.SocketOf("https://sb.example:8443").ToString());
		Assert.Equal($$"""{"type":"subscribe","topics":["device:{{Device}}"]}""", DeviceProtocol.Subscribe(Device));
	}

	static string Requested(string device, string method = "nfc.read", string args = "{}") =>
		$$$"""{"type":"event","id":"7","kind":"device.call_requested","topics":["device:{{{device}}}"],"data":{"call":"{{{Call}}}","device":"{{{device}}}","method":"{{{method}}}","args":{{{args}}},"deadline":"2026-11-27T12:01:00Z"}}""";

	[Fact]
	public void ACallForThisDeviceIsACallRequest()
	{
		var call = Assert.IsType<CallRequest>(DeviceProtocol.Parse(Requested(Device, "nfc.write", """{"records":[{"recordType":"empty"}]}"""), Device));
		Assert.Equal(Call, call.Call);
		Assert.Equal("nfc.write", call.Method);
		Assert.Equal(new DateTimeOffset(2026, 11, 27, 12, 1, 0, TimeSpan.Zero), call.Deadline);
		Assert.Equal("""{"records":[{"recordType":"empty"}]}""", call.Args.ToJsonString());
	}

	[Theory]
	[InlineData("location.get")]
	[InlineData("nfc.format")]
	public void ACallOfAnotherMethodIsIgnored(string method) =>
		Assert.Same(Frame.Ignored, DeviceProtocol.Parse(Requested(Device, method), Device));

	[Fact]
	public void ACallForAnotherDeviceIsIgnored() =>
		Assert.Same(Frame.Ignored, DeviceProtocol.Parse(Requested(Other), Device));

	[Theory]
	[InlineData("""{"type":"subscribed","topics":["device:x"]}""")]
	[InlineData("""{"type":"event","kind":"device.call_requested","data":{"call":1}}""")]
	[InlineData("""{"type":"event","kind":"device.call_requested","data":"x"}""")]
	[InlineData("""{"type":7}""")]
	[InlineData("[1]")]
	[InlineData("{")]
	public void AnotherFrameIsIgnored(string frame) => Assert.Same(Frame.Ignored, DeviceProtocol.Parse(frame, Device));

	[Fact]
	public void APingIsAPing()
	{
		Assert.Same(Frame.Ping, DeviceProtocol.Parse("""{"type":"ping"}""", Device));
		Assert.NotEqual(Frame.Ping, Frame.Ignored);
	}

	[Theory]
	[InlineData("device.call_done")]
	[InlineData("device.call_failed")]
	public void TheCallsEndIsACallEnded(string kind)
	{
		var frame = $$$"""{"type":"event","id":"9","kind":"{{{kind}}}","topics":["device:{{{Device}}}"],"data":{"call":"{{{Call}}}","device":"{{{Device}}}","outcome":"timeout"}}""";
		Assert.Equal(new CallEnded(Call), DeviceProtocol.Parse(frame, Device));
	}

	[Fact]
	public void TheEventsHaveTheKindsAndFieldsCoreTakes()
	{
		Assert.Equal("""{"kind":"tag_found","data":{"uid":"9CC69CE3","tech":"mifare_classic","blocks":48}}""",
			DeviceProtocol.TagFound("9CC69CE3", "mifare_classic", 48, 0).ToJsonString());
		Assert.Equal("""{"kind":"tag_found","data":{"uid":"9CC69CE3","tech":"mifare_classic","blocks":48,"resume_from":8}}""",
			DeviceProtocol.TagFound("9CC69CE3", "mifare_classic", 48, 8).ToJsonString());
		Assert.Equal("""{"kind":"tag_progress","data":{"read":16,"of":48}}""", DeviceProtocol.TagProgress(16, 48).ToJsonString());
		var lost = DeviceProtocol.TagLost(8, "sector 2: IOException: " + new string('x', 300));
		Assert.Equal("tag_lost", lost["kind"]!.GetValue<string>());
		Assert.Equal(DeviceProtocol.ErrorMax, lost["data"]!["error"]!.GetValue<string>().Length);
		// Core sets these itself and refuses an event that names one (devices calls.go `reserved`).
		string[] reserved = ["id", "at", "kind", "topics", "retention_seconds", "call", "device"];
		foreach (var e in new[] { DeviceProtocol.TagFound("AA", "ndef", 0, 0, "tag_dump-x"), DeviceProtocol.TagProgress(1, 2), lost })
			Assert.Empty(e["data"]!.AsObject().Select(p => p.Key).Intersect(reserved));
	}

	[Fact]
	public void EventsGoInOrderTwentyAtATime()
	{
		var events = Enumerable.Range(0, 45).Select(i => DeviceProtocol.TagProgress(i, 45)).ToList();
		var bodies = DeviceProtocol.EventBodies(events).ToList();
		Assert.Equal([20, 20, 5], bodies.Select(b => b["events"]!.AsArray().Count));
		Assert.Equal(Enumerable.Range(0, 45), bodies.SelectMany(b => b["events"]!.AsArray()).Select(e => e!["data"]!["read"]!.GetValue<int>()));
	}

	[Theory]
	[InlineData(3, true)]
	[InlineData(7, true)]
	[InlineData(63, true)]
	[InlineData(127, true)]
	[InlineData(143, true)]
	[InlineData(255, true)]
	[InlineData(0, false)]
	[InlineData(4, false)]
	[InlineData(131, false)]
	public void TheTrailersAreCoresTrailers(int block, bool trailer) => Assert.Equal(trailer, DeviceProtocol.IsTrailer(block));

	[Fact]
	public void ATagsDataBlocksLeaveOutItsTrailers()
	{
		// A Mini (20 blocks), a 1K (64) and a 4K (256): the totals the read's toast shows (#9139).
		Assert.Equal(15, DeviceProtocol.DataBlocks(20));
		Assert.Equal(48, DeviceProtocol.DataBlocks(64));
		Assert.Equal(216, DeviceProtocol.DataBlocks(256));
		Assert.Equal([2, 4, 5, 6, 8], DeviceProtocol.MissingBlocks(12, [0, 1, 9, 10]));
		Assert.Empty(DeviceProtocol.MissingBlocks(8, [0, 1, 2, 4, 5, 6]));
	}

	[Fact]
	public void ADumpHoldsNoKeyTrailer()
	{
		// The 1K spool of docs/superpowers/specs/2026-11-26-bambu-tag-scan-design.md, read in full:
		// 64 blocks, of which 16 are trailers that must never leave the phone.
		var all = Enumerable.Range(0, 64).Select(i => (i, i.ToString("x2") + new string('0', 30))).Reverse();
		var dump = Obj(DeviceProtocol.Dump("9CC69CE3", "mifare_classic", all, new JsonArray()));
		Assert.Equal(["uid", "tech", "blocks", "records"], dump.Select(p => p.Key));
		var blocks = dump["blocks"]!.AsArray();
		Assert.Equal(48, blocks.Count);
		Assert.DoesNotContain(blocks, b => DeviceProtocol.IsTrailer(b!["index"]!.GetValue<int>()));
		Assert.Equal(Enumerable.Range(0, 64).Where(i => !DeviceProtocol.IsTrailer(i)), blocks.Select(b => b!["index"]!.GetValue<int>()));
		Assert.Equal(["index", "data_hex"], blocks[0]!.AsObject().Select(p => p.Key));
	}

	[Fact]
	public void ADumpKeepsTheNdefRecordsInTheApisShape()
	{
		var records = new JsonArray(
			Obj("""{"id":null,"mediaType":null,"encoding":null,"lang":null,"recordType":"url","dataHex":"68747470"}"""),
			Obj("""{"id":null,"mediaType":null,"encoding":null,"lang":null,"recordType":"empty","dataHex":null}"""),
			Obj("""{"id":"a","mediaType":"application/json","encoding":null,"lang":null,"recordType":"mime","dataHex":"7b7d"}"""));
		var dump = Obj(DeviceProtocol.Dump("04A1B2C3D4E5F6", "ndef", [], records));
		Assert.Empty(dump["blocks"]!.AsArray());
		Assert.Equal(
			"""[{"record_type":"url","media_type":null,"id":null,"encoding":null,"lang":null,"data_hex":"68747470"},"""
			+ """{"record_type":"empty","media_type":null,"id":null,"encoding":null,"lang":null,"data_hex":""},"""
			+ """{"record_type":"mime","media_type":"application/json","id":"a","encoding":null,"lang":null,"data_hex":"7b7d"}]""",
			dump["records"]!.ToJsonString());
	}

	[Fact]
	public void TheResultsHaveTheShapesCoreTakes()
	{
		Assert.Equal("""{"outcome":"done","result":{"read":{"blob_key":"tag_dump-k","uid":"9CC69CE3","tech":"mifare_classic","complete":true,"missing_blocks":[]}}}""",
			DeviceProtocol.NfcResult("tag_dump-k", "9CC69CE3", "mifare_classic", []).ToJsonString());
		Assert.False(DeviceProtocol.NfcResult("k", "9CC69CE3", "mifare_classic", [40, 41])["result"]!["read"]!["complete"]!.GetValue<bool>());
		Assert.Equal("""{"outcome":"done","result":{"read":{"blob_key":"scan_image-k","media_type":"image/jpeg"}}}""",
			DeviceProtocol.PhotoResult("scan_image-k", "image/jpeg").ToJsonString());
		var failed = DeviceProtocol.Failed("no_tag: " + new string('x', 300));
		Assert.Equal("error", failed["outcome"]!.GetValue<string>());
		Assert.Equal(DeviceProtocol.ErrorMax, failed["error"]!.GetValue<string>().Length);
	}

	[Fact]
	public void AReadIsSentUnlessItsNdefReadFailed()
	{
		Assert.Null(DeviceProtocol.UnsentRead(classic: false, lostError: null));
		Assert.Null(DeviceProtocol.UnsentRead(classic: true, lostError: null));
		// A MIFARE read cut short is sent: its missing_blocks say it is partial.
		Assert.Null(DeviceProtocol.UnsentRead(classic: true, lostError: "sector 2: IOException"));
		// An NDEF read that failed has no records: it is no complete read of an empty tag.
		Assert.Equal("tag_lost", DeviceProtocol.CodeOf(DeviceProtocol.UnsentRead(classic: false, lostError: "ndef: IOException")!));
	}

	[Theory]
	[InlineData(DeviceProtocol.WriteTap.None, "no_tag")]
	[InlineData(DeviceProtocol.WriteTap.Classic, "bambu_tag")]
	[InlineData(DeviceProtocol.WriteTap.Lost, "tag_lost")]
	[InlineData(DeviceProtocol.WriteTap.Written, "no_read_back")]
	[InlineData(DeviceProtocol.WriteTap.Guarded, "overwrite_not_confirmed")]
	[InlineData(DeviceProtocol.WriteTap.Confirmed, "overwrite_not_tapped")]
	public void AWriteAtItsDeadlineSaysWhatItsLastTapDid(DeviceProtocol.WriteTap last, string code) =>
		Assert.Equal(code, DeviceProtocol.CodeOf(DeviceProtocol.WriteTimedOut(last)));

	/// <summary>A record as NfcBridge reads it (NdefWire.Parse).</summary>
	static JsonObject Read(string type, string? media = null, string? hex = null) => new()
	{
		["id"] = null,
		["mediaType"] = media,
		["encoding"] = null,
		["lang"] = null,
		["recordType"] = type,
		["dataHex"] = hex,
	};

	static JsonArray Records(params JsonObject[] records) => new(records.Select(r => (JsonNode)r).ToArray());

	[Fact]
	public void AWriteGuardsNothingOnABlankTagOrOneThatHoldsTheRecordsToWrite()
	{
		var wanted = Records(Read("text", hex: "6869")).ToJsonString();
		Assert.Equal(DeviceProtocol.WriteHolds.None, DeviceProtocol.WriteGuard(Records(), wanted));
		Assert.Equal(DeviceProtocol.WriteHolds.None, DeviceProtocol.WriteGuard(Records(Read("empty"), Read("empty")), wanted));
		Assert.Equal(DeviceProtocol.WriteHolds.None, DeviceProtocol.WriteGuard(Records(Read("text", hex: "6869")), wanted));
	}

	[Fact]
	public void AWriteGuardsATagThatHoldsData()
	{
		var wanted = Records(Read("text", hex: "6869")).ToJsonString();
		Assert.Equal(DeviceProtocol.WriteHolds.OtherData, DeviceProtocol.WriteGuard(Records(Read("url", hex: "68747470733a2f2f612e6578")), wanted));
		Assert.Equal(DeviceProtocol.WriteHolds.OtherData, DeviceProtocol.WriteGuard(Records(Read("empty"), Read("mime", "application/json", "7b7d")), wanted));
		// OpenPrintTag is named apart, whatever the case of its media type.
		Assert.Equal(DeviceProtocol.WriteHolds.OpenPrintTag, DeviceProtocol.WriteGuard(Records(Read("url", hex: "00"), Read("mime", "Application/Vnd.OpenPrintTag", "a100")), wanted));
	}

	[Fact]
	public void AWriteGuardsABlankTagWhoseMemoryHoldsOtherData()
	{
		var wanted = Records(Read("text", hex: "6869")).ToJsonString();
		// #9566: no record but empty ones, and other data outside an NDEF message.
		Assert.Equal(DeviceProtocol.WriteHolds.RawData, DeviceProtocol.WriteGuard(Records(), wanted, rawData: true));
		Assert.Equal(DeviceProtocol.WriteHolds.RawData, DeviceProtocol.WriteGuard(Records(Read("empty")), wanted, rawData: true));
		// The records decide when the tag holds any.
		Assert.Equal(DeviceProtocol.WriteHolds.OtherData, DeviceProtocol.WriteGuard(Records(Read("url", hex: "00")), wanted, rawData: true));
		Assert.Equal(DeviceProtocol.WriteHolds.None, DeviceProtocol.WriteGuard(Records(), wanted, rawData: false));
	}

	[Fact]
	public void TheQuestionAboutOtherDataSaysTheBackupDoesNotKeepIt() =>
		Assert.Equal(
			"This tag holds data outside an NDEF message, maybe another app's. Its backup does not keep that data. Write over it, or keep the tag as it is?",
			DeviceProtocol.OverwriteAsk(DeviceProtocol.WriteHolds.RawData));

	[Fact]
	public void TheWriteGuardAsksOnThePhonesScreen()
	{
		Assert.Equal(
			"This tag holds OpenPrintTag data. Its backup is kept. Write over it, or keep the tag as it is?",
			DeviceProtocol.OverwriteAsk(DeviceProtocol.WriteHolds.OpenPrintTag));
		Assert.StartsWith("This tag holds data that the write would replace.", DeviceProtocol.OverwriteAsk(DeviceProtocol.WriteHolds.OtherData));
		Assert.Equal("overwrite_not_confirmed", DeviceProtocol.CodeOf(DeviceProtocol.OverwriteKept));
	}

	const string Held = "[{\"recordType\":\"url\"}]";
	const string Changed = "[{\"recordType\":\"mime\",\"mediaType\":\"application/vnd.openprinttag\"}]";

	[Fact]
	public void AnOverwriteWritesOnlyTheTagAskedAboutAfterWriteOverIt()
	{
		var consent = new OverwriteConsent();
		Assert.Equal(DeviceProtocol.OverwriteStep.Ask, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
		Assert.True(consent.Waiting);
		// A second tap of the same tag is not consent: only the button is.
		Assert.Equal(DeviceProtocol.OverwriteStep.WaitForAnswer, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
		// Another tag is refused, a blank one too, before and after the answer.
		Assert.True(consent.Refuses("04B2"));
		Assert.Equal(DeviceProtocol.OverwriteStep.OtherTag, consent.Tap("04B2", "[]", DeviceProtocol.WriteHolds.None));
		consent.Answer(true);
		Assert.False(consent.Waiting);
		Assert.Equal(DeviceProtocol.OverwriteStep.OtherTag, consent.Tap("04B2", "[]", DeviceProtocol.WriteHolds.None));
		Assert.Equal(DeviceProtocol.OverwriteStep.Write, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
	}

	[Fact]
	public void KeepTheTagEndsTheWrite()
	{
		var consent = new OverwriteConsent();
		Assert.Equal(DeviceProtocol.OverwriteStep.Ask, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
		consent.Answer(false);
		Assert.True(consent.Kept);
		Assert.Equal(DeviceProtocol.OverwriteStep.Kept, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
		// A later answer does not undo it.
		consent.Answer(true);
		Assert.Equal(DeviceProtocol.OverwriteStep.Kept, consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData));
	}

	[Fact]
	public void ATagThatChangedAfterTheAnswerIsAskedAboutAgain()
	{
		var consent = new OverwriteConsent();
		consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData);
		consent.Answer(true);
		Assert.Equal(DeviceProtocol.OverwriteStep.Ask, consent.Tap("04A1", Changed, DeviceProtocol.WriteHolds.OpenPrintTag));
		Assert.True(consent.Waiting);
		Assert.Equal(DeviceProtocol.OverwriteStep.WaitForAnswer, consent.Tap("04A1", Changed, DeviceProtocol.WriteHolds.OpenPrintTag));
	}

	[Fact]
	public void ATagThatHoldsNoDataIsWrittenWithNoQuestion()
	{
		var consent = new OverwriteConsent();
		// An answer with no question open changes nothing.
		consent.Answer(false);
		Assert.False(consent.Kept);
		Assert.Equal(DeviceProtocol.OverwriteStep.Write, consent.Tap("04A1", "[]", DeviceProtocol.WriteHolds.None));
		Assert.False(consent.Waiting);
		Assert.False(consent.Refuses("04B2"));
	}

	[Fact]
	public async Task AWriteBacksUpTheTagAskedAboutOnceWhateverTheTaps()
	{
		var consent = new OverwriteConsent();
		var backup = new WriteBackup();
		var uploads = 0;
		Task<DeviceProtocol.OverwriteStep> Tap() => Step(backup, consent, "04A1", Held, DeviceProtocol.WriteHolds.OtherData, () => ++uploads);
		Assert.Equal(DeviceProtocol.OverwriteStep.Ask, await Tap());
		// Taps while the question is open, then the tap after "Write over it", reuse the first backup.
		Assert.Equal(DeviceProtocol.OverwriteStep.WaitForAnswer, await Tap());
		Assert.Equal(DeviceProtocol.OverwriteStep.WaitForAnswer, await Tap());
		consent.Answer(true);
		Assert.Equal(DeviceProtocol.OverwriteStep.Write, await Tap());
		Assert.Equal(1, uploads);
		Assert.Equal("dump-1", backup.KeyFor("04A1", Held));
	}

	[Fact]
	public async Task ATagTappedAgainAfterAnotherTagIsBackedUpAgain()
	{
		// WriteBackup keeps only the last tag's backup, so tag A, then B, then A uploads two dumps of A.
		var backup = new WriteBackup();
		var uploads = new List<string>();
		foreach (var uid in new[] { "04A1", "04B2", "04A1" })
			await Step(backup, new OverwriteConsent(), uid, "[]", DeviceProtocol.WriteHolds.None, () => { uploads.Add(uid); return uploads.Count; });
		Assert.Equal(["04A1", "04B2", "04A1"], uploads);
		Assert.Equal("dump-3", backup.KeyFor("04A1", "[]"));
	}

	/// <summary>One tap through <see cref="WriteBackup.Tap"/>, as <c>DeviceMethods.NfcWrite</c> runs it; <paramref name="upload"/> numbers the dump.</summary>
	static async Task<DeviceProtocol.OverwriteStep> Step(
		WriteBackup backup, OverwriteConsent consent, string uid, string records, DeviceProtocol.WriteHolds holds, Func<int> upload) =>
		(await backup.Tap(consent, uid, records, holds, () => Task.FromResult($"dump-{upload()}"))).Step;

	[Fact]
	public void AWriteBacksUpATagAgainOnlyWhenItsRecordsOrItsUidChanged()
	{
		var backup = new WriteBackup();
		Assert.Null(backup.KeyFor("04A1", Held));
		backup.Took("04A1", Held, "dump-1");
		Assert.Equal("dump-1", backup.KeyFor("04A1", Held));
		// Other records on the same tag: the backup no longer holds what the tag holds.
		Assert.Null(backup.KeyFor("04A1", Changed));
		// Another tag needs a backup of its own.
		Assert.Null(backup.KeyFor("04B2", Held));
		backup.Took("04A1", Changed, "dump-2");
		Assert.Equal("dump-2", backup.KeyFor("04A1", Changed));
		Assert.Null(backup.KeyFor("04A1", Held));
	}

	[Theory]
	[InlineData(false, false, false, DeviceProtocol.WriteTap.Lost, DeviceProtocol.WriteTap.Lost)]
	[InlineData(false, true, false, DeviceProtocol.WriteTap.Classic, DeviceProtocol.WriteTap.Guarded)]
	[InlineData(true, true, false, DeviceProtocol.WriteTap.Lost, DeviceProtocol.WriteTap.Written)]
	// "Write over it", and no tap after the tap asked about: not tag_lost.
	[InlineData(false, false, true, DeviceProtocol.WriteTap.Guarded, DeviceProtocol.WriteTap.Confirmed)]
	// "Write over it", then a tap that moved before its read: the tag was lost.
	[InlineData(false, false, true, DeviceProtocol.WriteTap.Lost, DeviceProtocol.WriteTap.Lost)]
	// "Write over it", then a Bambu tag: that tap says why.
	[InlineData(false, false, true, DeviceProtocol.WriteTap.Classic, DeviceProtocol.WriteTap.Classic)]
	public void AWriteAtItsDeadlineNamesAnOpenQuestion(bool written, bool waiting, bool confirmed, DeviceProtocol.WriteTap last, DeviceProtocol.WriteTap expected) =>
		Assert.Equal(expected, DeviceProtocol.LastWriteTap(written, waiting, confirmed, last));

	[Fact]
	public void AWriteConfirmedButNotTappedAgainSaysSo()
	{
		var consent = new OverwriteConsent();
		Assert.False(consent.Confirmed);
		consent.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData);
		Assert.False(consent.Confirmed);
		consent.Answer(true);
		Assert.True(consent.Confirmed);
		var error = DeviceProtocol.WriteTimedOut(DeviceProtocol.LastWriteTap(false, consent.Waiting, consent.Confirmed, DeviceProtocol.WriteTap.Guarded));
		Assert.Equal("overwrite_not_tapped", DeviceProtocol.CodeOf(error));
		Assert.Contains("nothing was written", error);
		// A tag that changed is asked about again: the answer was about other data.
		consent.Tap("04A1", Changed, DeviceProtocol.WriteHolds.OpenPrintTag);
		Assert.False(consent.Confirmed);
		// "Keep the tag" is never Confirmed.
		var kept = new OverwriteConsent();
		kept.Tap("04A1", Held, DeviceProtocol.WriteHolds.OtherData);
		kept.Answer(false);
		Assert.False(kept.Confirmed);
	}

	[Theory]
	[InlineData(true, true, "cancelled")]
	[InlineData(false, true, "ended")]
	[InlineData(false, false, "timeout")]
	public void AWriteStoppedBeforeItWroteSaysWhyAndThatNothingWasWritten(bool byPerson, bool ended, string code)
	{
		Assert.Equal(code, DeviceProtocol.CodeOf(DeviceProtocol.CallStopped(byPerson, ended)));
		Assert.Equal("written_not_sent", DeviceProtocol.CodeOf(DeviceProtocol.WrittenNotSent(byPerson, ended)));
		var error = DeviceProtocol.WriteStopped(byPerson, ended);
		Assert.Equal(code, DeviceProtocol.CodeOf(error));
		Assert.Contains("nothing was written", error);
	}

	[Theory]
	// The first dial that fails waits 2 s, then each wait doubles, up to 30 s.
	[InlineData(0, 0, 2)]
	[InlineData(2, 0, 4)]
	[InlineData(16, 0, 30)]
	[InlineData(30, 0, 30)]
	// A server that accepts and then closes at once does not reset the backoff.
	[InlineData(8, 1, 16)]
	[InlineData(8, 59, 16)]
	// A socket that stayed open a minute was a good connection: the backoff starts again.
	[InlineData(30, 60, 2)]
	public void TheSocketRedialsWithABackoffThatResetsOnlyAfterAStableSocket(int lastSeconds, int openSeconds, int waitSeconds) =>
		Assert.Equal(TimeSpan.FromSeconds(waitSeconds),
			DeviceProtocol.RedialWait(TimeSpan.FromSeconds(lastSeconds), TimeSpan.FromSeconds(openSeconds)));

	[Theory]
	[InlineData("no_tag: no tag was tapped", "no_tag")]
	[InlineData("bambu_tag: this is a MIFARE Classic tag", "bambu_tag")]
	[InlineData("sector 2: IOException: 9CC69CE3", "error")]
	[InlineData("Upload: x", "error")]
	public void TelemetryGetsOnlyTheErrorsCode(string error, string code) => Assert.Equal(code, DeviceProtocol.CodeOf(error));

	[Theory]
	[InlineData("""{"records":[{"recordType":"text","text":"PLA","lang":"en","encoding":"utf-8"}]}""")]
	[InlineData("""{"records":[{"recordType":"url","text":"https://sb.example/s/1"}]}""")]
	[InlineData("""{"records":[{"recordType":"absolute-url","text":"https://sb.example/"}]}""")]
	[InlineData("""{"records":[{"recordType":"mime","mediaType":"application/json","hex":"7b7d"}]}""")]
	[InlineData("""{"records":[{"recordType":"example.com:spool","text":"x"},{"recordType":"empty"}]}""")]
	public void CoresParsedRecordsAreWritten(string args)
	{
		var records = DeviceProtocol.WriteRecords(Obj(args), out var error);
		Assert.Null(error);
		Assert.Equal(Obj(args)["records"]!.ToJsonString(), records!.ToJsonString());
	}

	[Theory]
	[InlineData("""{}""")]
	[InlineData("""{"records":[]}""")]
	[InlineData("""{"records":[{"recordType":"empty"}],"sector":1}""")]
	[InlineData("""{"records":[{"recordType":"smart-poster","hex":"00"}]}""")]
	[InlineData("""{"records":[{"recordType":":T","hex":"00"}]}""")]
	[InlineData("""{"records":[{"recordType":"unknown","hex":"00"}]}""")]
	[InlineData("""{"records":[{"recordType":"text","text":"x","id":"1"}]}""")]
	[InlineData("""{"records":[{"recordType":"text"}]}""")]
	[InlineData("""{"records":[{"recordType":"text","text":1}]}""")]
	[InlineData("""{"records":[{"recordType":"text","text":"x","encoding":"latin1"}]}""")]
	[InlineData("""{"records":[{"recordType":"mime","mediaType":"a/b","text":"x","hex":"00"}]}""")]
	[InlineData("""{"records":[{"recordType":"mime","text":"x"}]}""")]
	[InlineData("""{"records":[{"recordType":"example.com:spool","hex":"0A"}]}""")]
	[InlineData("""{"records":[{"recordType":"url","text":"not a uri"}]}""")]
	[InlineData("""{"records":["text"]}""")]
	public void AnyOtherRecordIsRefused(string args)
	{
		Assert.Null(DeviceProtocol.WriteRecords(Obj(args), out var error));
		Assert.StartsWith("bad_args: ", error);
	}
	const string TaskId = "8181a2a2-0000-4000-8000-000000000001";

	[Fact]
	public void TheTasksTopicIsSubscribedOnItsOwn() =>
		Assert.Equal("""{"type":"subscribe","topics":["tasks"]}""", DeviceProtocol.SubscribeTasks);

	[Fact]
	public void ATaskChangedFrameGivesItsIdAndState()
	{
		var frame = DeviceProtocol.Parse($$$"""{"type":"event","id":"7","kind":"task.changed","topics":["tasks","task:{{{TaskId}}}"],"data":{"task_id":"{{{TaskId}}}","run_id":"r1","state":"answered","place":null}}""", Device);
		Assert.Equal(new TaskChange(TaskId, "answered"), frame);
	}

	[Fact]
	public void ATaskItsPrintBlockEndedIsATaskChange()
	{
		// #9889: an ended task leaves the inbox as any closed one does (TaskInbox.Change).
		var frame = DeviceProtocol.Parse($$$"""{"type":"event","id":"8","kind":"task.changed","topics":["tasks","task:{{{TaskId}}}"],"data":{"task_id":"{{{TaskId}}}","run_id":"r1","state":"ended","place":null}}""", Device);
		Assert.Equal(new TaskChange(TaskId, "ended"), frame);
	}

	[Theory]
	[InlineData("""{"type":"event","kind":"task.updated","data":{"task_id":"8181a2a2-0000-4000-8000-000000000001","state":"open"}}""")]
	[InlineData("""{"type":"event","kind":"task.changed","data":{"task_id":"8181a2a2-0000-4000-8000-000000000001","state":"gone"}}""")]
	[InlineData("""{"type":"event","kind":"task.changed","data":{"task_id":"","state":"open"}}""")]
	[InlineData("""{"type":"event","kind":"task.changed","data":{"task_id":7,"state":"open"}}""")]
	public void AnotherKindIsNoTaskChange(string frame) => Assert.Same(Frame.Ignored, DeviceProtocol.Parse(frame, Device));

	[Fact]
	public void AResyncIsAResync() => Assert.Same(Frame.Resync, DeviceProtocol.Parse("""{"type":"resync"}""", Device));

	[Fact]
	public void TheHeartbeatSaysWhetherTheAppIsInFront()
	{
		Assert.Equal("""{"foreground":true}""", DeviceProtocol.Heartbeat(true));
		Assert.Equal("""{"foreground":false}""", DeviceProtocol.Heartbeat(false));
	}

	// #8624: core lists open calls only to a device in front, so the beat that puts it in front reads them.
	// sinceLastFront in seconds; -1 is null (none accepted in front, or the last accepted was behind).
	[Theory]
	[InlineData(-1, true, 204, true)]
	[InlineData(30, true, 204, false)]
	[InlineData(59, true, 204, false)]
	// The last accepted foreground beat was a minute or more ago (failed beats between, the network dropped).
	[InlineData(60, true, 204, true)]
	[InlineData(110, true, 204, true)]
	[InlineData(-1, false, 204, false)]
	[InlineData(110, false, 204, false)]
	[InlineData(-1, true, 500, false)]
	[InlineData(110, true, 401, false)]
	public void AForegroundBeatAfterBehindReadsTheOpenCalls(int sinceLastFront, bool foreground, int status, bool want) =>
		Assert.Equal(want, DeviceProtocol.CatchUpAfterBeat(
			sinceLastFront < 0 ? null : TimeSpan.FromSeconds(sinceLastFront), foreground, status));

	// #8263: the catch-up on the calls sent while the socket was down.

	[Fact]
	public void TheSubscribedForTheDevicesTopicStartsACatchUp()
	{
		Assert.Same(Frame.Subscribed, DeviceProtocol.Parse($$"""{"type":"subscribed","topics":["device:{{Device}}"],"last":"9"}""", Device));
		Assert.Same(Frame.Subscribed, DeviceProtocol.Parse($$"""{"type":"subscribed","topics":["tasks","device:{{Device}}"]}""", Device));
	}

	[Theory]
	[InlineData("""{"type":"subscribed","topics":["tasks"]}""")]
	[InlineData("""{"type":"subscribed","topics":["device:0f6a2b1c-0000-4000-8000-000000000002"]}""")]
	[InlineData("""{"type":"subscribed","topics":[7]}""")]
	[InlineData("""{"type":"subscribed","topics":"device:0f6a2b1c-0000-4000-8000-000000000001"}""")]
	[InlineData("""{"type":"subscribed"}""")]
	[InlineData("""{"type":"error","message":"unknown topics: ['tasks']"}""")]
	public void AnotherSubscribedStartsNone(string frame) => Assert.Same(Frame.Ignored, DeviceProtocol.Parse(frame, Device));

	const string Call2 = "5d1e7c2a-0000-4000-8000-0000000000bb";

	[Fact]
	public void TheOpenCallsAreCallRequestsInTheirOrder()
	{
		var calls = DeviceProtocol.OpenCallsOf($$"""
			{"calls":[
			{"call":"{{Call}}","device":"{{Device}}","method":"nfc.read","args":{},"deadline":"2026-11-27T12:01:00Z"},
			{"call":"{{Call2}}","device":"{{Device}}","method":"nfc.write","args":{"records":[{"recordType":"empty"}]},"deadline":"2026-11-27T12:02:00Z"}]}
			""", Device);
		Assert.NotNull(calls);
		Assert.Equal([Call, Call2], calls.Select(c => c.Call));
		Assert.Equal("nfc.write", calls[1].Method);
		Assert.Equal("""{"records":[{"recordType":"empty"}]}""", calls[1].Args.ToJsonString());
		Assert.Equal(new DateTimeOffset(2026, 11, 27, 12, 2, 0, TimeSpan.Zero), calls[1].Deadline);
		// A call the socket brought has the same id: the seen ids keep it from running twice.
		Assert.Equal(((CallRequest)DeviceProtocol.Parse(Requested(Device), Device)).Call, calls[0].Call);
		Assert.Equal("/api/v1/devices/calls/open", DeviceProtocol.OpenCallsPath);
	}

	[Fact]
	public void AnOpenCallThatIsNotOneIsLeftOut()
	{
		var calls = DeviceProtocol.OpenCallsOf($$"""
			{"calls":[
			{"call":"{{Call}}","device":"{{Other}}","method":"nfc.read","args":{},"deadline":"2026-11-27T12:01:00Z"},
			{"call":"{{Call}}","device":"{{Device}}","method":"location.get","args":{},"deadline":"2026-11-27T12:01:00Z"},
			{"call":1,"device":"{{Device}}"},
			{"call":"{{Call}}","device":"{{Device}}","method":"nfc.read","args":"x","deadline":"2026-11-27T12:01:00Z"},
			7,
			{"call":"{{Call2}}","device":"{{Device}}","method":"code.scan","args":{},"deadline":"2026-11-27T12:01:00Z"}]}
			""", Device);
		Assert.Equal([Call2], calls!.Select(c => c.Call));
		Assert.Empty(DeviceProtocol.OpenCallsOf("""{"calls":[]}""", Device)!);
	}

	[Theory]
	[InlineData("{")]
	[InlineData("[]")]
	[InlineData("""{"calls":{}}""")]
	[InlineData("<html>")]
	public void AnAnswerThatIsNoListIsNull(string answer) => Assert.Null(DeviceProtocol.OpenCallsOf(answer, Device));

	[Theory]
	[InlineData(200, true, 0, DeviceProtocol.CatchUpStep.Use)]
	[InlineData(200, false, 0, DeviceProtocol.CatchUpStep.Retry)]
	[InlineData(401, false, 0, DeviceProtocol.CatchUpStep.Ended)]
	[InlineData(401, false, 4, DeviceProtocol.CatchUpStep.Ended)]
	[InlineData(404, false, 0, DeviceProtocol.CatchUpStep.GiveUp)]
	[InlineData(403, false, 0, DeviceProtocol.CatchUpStep.GiveUp)]
	[InlineData(408, false, 0, DeviceProtocol.CatchUpStep.Retry)]
	[InlineData(429, false, 1, DeviceProtocol.CatchUpStep.Retry)]
	[InlineData(502, false, 3, DeviceProtocol.CatchUpStep.Retry)]
	[InlineData(503, false, 4, DeviceProtocol.CatchUpStep.GiveUp)]
	[InlineData(null, false, 0, DeviceProtocol.CatchUpStep.Retry)]
	[InlineData(null, false, 4, DeviceProtocol.CatchUpStep.GiveUp)]
	public void TheCatchUpRetriesOnlyATransientFailure(int? status, bool parsed, int attempt, DeviceProtocol.CatchUpStep want) =>
		Assert.Equal(want, DeviceProtocol.CatchUpStepOf(status, parsed, attempt));

	[Fact]
	public void TheCatchUpBacksOff()
	{
		Assert.Equal(5, DeviceProtocol.CatchUpTries);
		Assert.Equal([1.0, 2, 4, 8, 15, 15], Enumerable.Range(0, 6).Select(a => DeviceProtocol.CatchUpWait(a).TotalSeconds));
	}

	[Fact]
	public void ACatchUpDuringARunReadsOnceMore()
	{
		var gate = new CatchUpGate();
		Assert.True(gate.Request());
		// Two requests while the read runs: one more read, not two.
		Assert.False(gate.Request());
		Assert.False(gate.Request());
		Assert.True(gate.Next());
		Assert.False(gate.Next());
		// The gate is free: the next request reads at once.
		Assert.True(gate.Request());
		Assert.False(gate.Next());
	}

	[Fact]
	public void ReadArgsTakeEmptyAndStream()
	{
		Assert.Equal((false, (string?)null, (string?)null), DeviceProtocol.ReadArgs(Obj("{}")));
		Assert.Equal((true, (string?)null, (string?)null), DeviceProtocol.ReadArgs(Obj("""{"stream":true}""")));
		Assert.Equal((true, (string?)"Receive invoice 12", (string?)null), DeviceProtocol.ReadArgs(Obj("""{"stream":true,"title":"Receive invoice 12"}""")));
		Assert.Equal((true, (string?)new string('t', 80), (string?)null), DeviceProtocol.ReadArgs(Obj($$"""{"title":"{{new string('t', 80)}}","stream":true}""")));
	}

	[Theory]
	[InlineData("""{"stream":true,"x":1}""")]
	[InlineData("""{"stream":false}""")]
	[InlineData("""{"stream":"true"}""")]
	[InlineData("""{"title":"Receive"}""")]
	[InlineData("""{"stream":true,"title":""}""")]
	[InlineData("""{"stream":true,"title":1}""")]
	[InlineData("""{"stream":true,"title":"a\nb"}""")]
	public void ReadArgsRefuseAnOtherKey(string args)
	{
		var (stream, title, bad) = DeviceProtocol.ReadArgs(Obj(args));
		Assert.False(stream);
		Assert.Null(title);
		Assert.StartsWith("bad_args: ", bad);
	}

	[Fact]
	public void ReadArgsRefuseATitleOverEightyCharacters() =>
		Assert.StartsWith("bad_args: ", DeviceProtocol.ReadArgs(Obj($$"""{"stream":true,"title":"{{new string('t', 81)}}"}""")).Bad);

	[Fact]
	public void AStreamWithAPostEndsDoneWhateverItsReplies()
	{
		static string? Error(JsonObject end) => end["error"]?.GetValue<string>();
		// A post went out but no reply parsed (a lost reply, a 502): core's count decides.
		Assert.Equal(DeviceProtocol.StreamResult(0).ToJsonString(), DeviceProtocol.StreamEnd(false, false, true, true, false, 0).ToJsonString());
		Assert.Equal(DeviceProtocol.StreamResult(2).ToJsonString(), DeviceProtocol.StreamEnd(false, false, true, true, true, 2).ToJsonString());
		// Done with no read is done too (T6-5).
		Assert.Equal(DeviceProtocol.StreamResult(0).ToJsonString(), DeviceProtocol.StreamEnd(false, true, false, false, false, 0).ToJsonString());
		Assert.StartsWith("cancelled: ", Error(DeviceProtocol.StreamEnd(true, false, true, true, false, 3)));
		// No post: core's end, tags that never went up, or no tag.
		Assert.StartsWith("ended: ", Error(DeviceProtocol.StreamEnd(false, false, false, true, true, 0)));
		Assert.StartsWith("not_sent: ", Error(DeviceProtocol.StreamEnd(false, false, false, true, false, 0)));
		Assert.StartsWith("no_tag: ", Error(DeviceProtocol.StreamEnd(false, false, false, false, false, 0)));
	}

	[Fact]
	public void ReplyOfReadsSayAndAsk()
	{
		const string read = "7a1e7c2a-0000-4000-8000-0000000000bb";
		var said = DeviceProtocol.ReplyOf(JsonNode.Parse($$$"""{"read_id":"{{{read}}}","say":{"text":"Line 2: 1 of 3"}}"""));
		Assert.Equal(new StreamReply(read, "Line 2: 1 of 3", null, null), said);
		var asked = DeviceProtocol.ReplyOf(JsonNode.Parse($$$"""
			{"read_id":"{{{read}}}","say":{"text":"Line 4","detail":"PLA Basic Black"},
			 "ask":{"id":"line:{{{read}}}","question":"A refill or a spool?","options":["Refill","Spool"]}}
			"""));
		Assert.NotNull(asked);
		Assert.Equal("PLA Basic Black", asked.Detail);
		Assert.Equal(read, asked.Ask!.ReadId);
		Assert.Equal("line:" + read, asked.Ask.Id);
		Assert.Equal("A refill or a spool?", asked.Ask.Question);
		Assert.Equal(["Refill", "Spool"], asked.Ask.Options.ToArray());
		// A null ask or detail is none.
		Assert.Equal(new StreamReply(read, "Read", null, null),
			DeviceProtocol.ReplyOf(JsonNode.Parse($$"""{"read_id":"{{read}}","say":{"text":"Read","detail":null},"ask":null}""")));
		Assert.Equal("""{"read_id":"r","ask_id":"line:r","option":1}""", DeviceProtocol.AnswerBody("r", "line:r", 1).ToJsonString());
	}

	[Theory]
	[InlineData("""{"read_id":"r","say":{"text":"x"},"ask":{"id":"a","question":"q","options":["1","2","3","4","5"]}}""")]
	[InlineData("""{"read_id":"r","say":{"text":"x"},"ask":{"id":"a","question":"q","options":["1"]}}""")]
	[InlineData("""{"read_id":"r","say":{"text":"x"},"ask":{"id":"a","question":"q","options":["1",""]}}""")]
	[InlineData("""{"read_id":"r","say":{"text":"x"},"ask":{"id":"a","options":["1","2"]}}""")]
	[InlineData("""{"read_id":"r","say":{"text":""}}""")]
	[InlineData("""{"read_id":"r","say":{"text":"x","detail":2}}""")]
	[InlineData("""{"say":{"text":"x"}}""")]
	[InlineData("""{"read_id":1,"say":{"text":"x"}}""")]
	[InlineData("[]")]
	public void ReplyOfRefusesFiveOptions(string body) => Assert.Null(DeviceProtocol.ReplyOf(JsonNode.Parse(body)));

	[Fact]
	public void StreamResultCountsTheReads()
	{
		Assert.Equal("""{"outcome":"done","result":{"reads":3}}""", DeviceProtocol.StreamResult(3).ToJsonString());
		Assert.Equal("""{"read":{"blob_key":"tag_dump-ab","uid":"DC999BE3","tech":"mifare_classic","complete":false,"missing_blocks":[9]}}""",
			DeviceProtocol.StreamRead("tag_dump-ab", "DC999BE3", "mifare_classic", [9]).ToJsonString());
		Assert.Equal("/api/v1/devices/call-read?call=" + Call, DeviceProtocol.CallReadPath(Call));
		Assert.Equal("/api/v1/devices/call-answer", DeviceProtocol.RouteOf(DeviceProtocol.CallAnswerPath(Call)));
	}

	[Fact]
	public void StreamSeenSkipsAUidItHasSent()
	{
		var seen = new StreamSeen();
		Assert.True(seen.Take("DC999BE3"));
		Assert.False(seen.Take("DC999BE3"));
		Assert.False(seen.Take("dc999be3"));
		Assert.True(seen.Take("0A0B0C0D"));
	}

	[Fact]
	public void AFailedReadIsForgottenSoTheNextTapSends()
	{
		var seen = new StreamSeen();
		Assert.True(seen.Take("DC999BE3"));
		seen.Forget("DC999BE3");
		Assert.True(seen.Take("DC999BE3"));
		Assert.False(seen.Take("DC999BE3"));
	}

	[Fact]
	public void AChoiceWaitsBehindTheOpenOne()
	{
		var asks = new StreamAsks();
		var first = new StreamAsk("r1", "line:r1", "A refill or a spool?", ["Refill", "Spool"]);
		var second = new StreamAsk("r2", "line:r2", "A refill or a spool?", ["Refill", "Spool"]);
		Assert.True(asks.Offer(first));
		Assert.False(asks.Offer(second));
		Assert.Equal(first, asks.Open);
		Assert.Equal(second, asks.Answered());
		Assert.Null(asks.Answered());
		Assert.Null(asks.Open);
		Assert.True(asks.Offer(first));
	}

	[Theory]
	[InlineData("/api/v1/devices/tasks", "/api/v1/devices/tasks")]
	[InlineData("/api/v1/devices/task?id=abc", "/api/v1/devices/task")]
	[InlineData("/api/v1/devices/calls/open", "/api/v1/devices/calls/open")]
	[InlineData("/api/v1/devices/calls/" + Call + "/result", "/api/v1/devices/calls/{call}/result")]
	[InlineData("/api/v1/devices/calls/" + Call + "/events", "/api/v1/devices/calls/{call}/events")]
	[InlineData("/api/v1/devices/uploads?call=" + Call + "&kind=tag_dump", "/api/v1/devices/uploads")]
	public void ARequestsSpanNamesItsRouteNotItsIds(string path, string route) =>
		Assert.Equal(route, DeviceProtocol.RouteOf(path));

	// Token renewal (#10853).

	const string Alias = "scadbuddy.device.0123456789abcdef0123456789abcdef";
	static readonly string Renewed = "sbdev_" + new string('B', 43);
	static readonly Pairing Keyed = new("https://sb.example", Device, Token, new DateTimeOffset(2026, 12, 27, 12, 0, 0, TimeSpan.Zero), Alias);

	[Fact]
	public void TheClaimCarriesThePublicKeyOnlyWhenThePhoneMadeOne()
	{
		Assert.False(DeviceProtocol.ClaimBody("Phone", "Pixel", "1.0").ContainsKey("public_key"));
		var body = DeviceProtocol.ClaimBody("Phone", "Pixel", "1.0", [1, 2, 3]);
		Assert.Equal("AQID", body["public_key"]!.GetValue<string>());
	}

	[Theory]
	[InlineData(",\"renewable\":true", Alias)]
	[InlineData(",\"renewable\":false", null)]
	[InlineData("", null)]
	[InlineData(",\"renewable\":\"yes\"", null)]
	public void AClaimKeepsTheKeyOnlyWhenCoreSaysItIsRenewable(string renewable, string? kept)
	{
		var p = DeviceProtocol.PairingOf($$"""{"device_id":"{{Device}}","token":"{{Token}}","hard_cap_at":"2026-12-27T12:00:00Z"{{renewable}}}""", Claim, Alias);
		Assert.NotNull(p);
		Assert.Equal(kept, p.KeyAlias);
	}

	[Fact]
	public void AStoredPairingKeepsItsKeyAlias()
	{
		Assert.Equal(Keyed, DeviceProtocol.FromStored(DeviceProtocol.Stored(Keyed)));
		Assert.DoesNotContain("key_alias", DeviceProtocol.Stored(Keyed with { KeyAlias = null }));
		// A pairing stored before #10853 has no alias, and one that is not an alias the app makes is dropped.
		var old = $$"""{"origin":"https://sb.example","device_id":"{{Device}}","token":"{{Token}}","hard_cap_at":"2026-12-27T12:00:00Z"}""";
		Assert.Null(DeviceProtocol.FromStored(old)!.KeyAlias);
		Assert.Null(DeviceProtocol.FromStored(old[..^1] + ""","key_alias":"other"}""")!.KeyAlias);
	}

	[Fact]
	public void ANewKeyAliasIsOneTheStoredPairingKeeps()
	{
		var alias = DeviceProtocol.NewKeyAlias();
		Assert.NotEqual(alias, DeviceProtocol.NewKeyAlias());
		Assert.Equal(alias, DeviceProtocol.FromStored(DeviceProtocol.Stored(Keyed with { KeyAlias = alias }))!.KeyAlias);
	}

	/// <summary>
	/// The vector of core's TestRenewalSignatureVector (tools/go/core/internal/devices/renew_test.go):
	/// the message the app builds verifies with core's rules, P-384 over SHA-384 with an ASN.1
	/// signature, as the Keystore's SHA384withECDSA makes it.
	/// </summary>
	[Fact]
	public void RenewalVectorVerifies()
	{
		const string key = "MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEI2sIyd/avmR4ILiLUJ2Ap/TQnZoNuJcq2TlVG750fouGjHtRN6cQlNCNpCz5oN0dtW4aqaqC1E9VvPfcH/MCvysGNbeMYMTKEmXUp2lL70x/Enzbt0CZJ3BrqWbUNQON";
		const string device = "6f1c2a8e-3b4d-4c5e-8f9a-0b1c2d3e4f50";
		const string challenge = "q2Vv7mJ0pXz3sYt9bN1cD4eF6gH8iK0lM2nO4pQ6rS8";
		const string signature = "MGYCMQCPzDvfuLptqmgDloLYwy0xlzlMzXGEopn9yhTgza7LKqCNFsw4Q2E6U+YitoQBlf4CMQCbrOrYZ7Bbb8K99B1QZUD9GZDbFWl7zpzAPe1ALf7HAhVnWUF5uRPmSo6YRppuzas=";
		using var ecdsa = System.Security.Cryptography.ECDsa.Create();
		ecdsa.ImportSubjectPublicKeyInfo(Convert.FromBase64String(key), out _);
		Assert.Equal(384, ecdsa.KeySize);
		var sig = Convert.FromBase64String(signature);
		const System.Security.Cryptography.DSASignatureFormat asn1 = System.Security.Cryptography.DSASignatureFormat.Rfc3279DerSequence;
		Assert.True(ecdsa.VerifyData(DeviceProtocol.RenewalMessage(device, challenge), sig, System.Security.Cryptography.HashAlgorithmName.SHA384, asn1));
		Assert.False(ecdsa.VerifyData(DeviceProtocol.RenewalMessage(Device, challenge), sig, System.Security.Cryptography.HashAlgorithmName.SHA384, asn1));
		Assert.Equal("scadbuddy-device-renewal-v1\n" + device + "\n" + challenge, System.Text.Encoding.UTF8.GetString(DeviceProtocol.RenewalMessage(device, challenge)));
	}

	[Fact]
	public void AChallengeAnswerGivesItsChallenge()
	{
		var c = new string('x', 43);
		Assert.Equal(c, DeviceProtocol.ChallengeOf($$"""{"challenge":"{{c}}","expires_at":"2026-12-19T17:02:00Z"}"""));
		Assert.Null(DeviceProtocol.ChallengeOf("""{"challenge":"short"}"""));
		Assert.Null(DeviceProtocol.ChallengeOf("<html>sign in</html>"));
		Assert.Null(DeviceProtocol.ChallengeOf("[]"));
	}

	[Fact]
	public void TheRenewalBodyCarriesTheChallengeAndTheSignature()
	{
		var body = Obj(DeviceProtocol.RenewalBody("c", [0xff, 0x00]));
		Assert.Equal(["challenge", "signature"], body.Select(p => p.Key));
		Assert.Equal("/wA=", body["signature"]!.GetValue<string>());
	}

	[Fact]
	public void ARenewalAnswerChangesTheTokenOnly()
	{
		var p = DeviceProtocol.RenewedOf($$"""{"token":"{{Renewed}}","expires_at":"2026-12-19T18:00:00Z","hard_cap_at":"2027-01-30T00:00:00Z"}""", Keyed);
		Assert.Equal(Keyed with { Token = Renewed }, p);
		Assert.Null(DeviceProtocol.RenewedOf($$"""{"token":"{{Token}}"}""", Keyed));
		Assert.Null(DeviceProtocol.RenewedOf("""{"token":"other"}""", Keyed));
		Assert.Null(DeviceProtocol.RenewedOf("<html>sign in</html>", Keyed));
	}

	[Theory]
	[InlineData(200, true, false, DeviceProtocol.RenewStep.Use)]
	[InlineData(200, false, false, DeviceProtocol.RenewStep.Refused)]
	[InlineData(410, false, false, DeviceProtocol.RenewStep.Retry)]
	[InlineData(410, false, true, DeviceProtocol.RenewStep.Refused)]
	[InlineData(401, false, false, DeviceProtocol.RenewStep.Refused)]
	[InlineData(403, false, false, DeviceProtocol.RenewStep.Refused)]
	[InlineData(404, false, false, DeviceProtocol.RenewStep.Refused)]
	[InlineData(408, false, false, DeviceProtocol.RenewStep.Later)]
	[InlineData(429, false, false, DeviceProtocol.RenewStep.Later)]
	[InlineData(502, false, false, DeviceProtocol.RenewStep.Later)]
	[InlineData(503, false, false, DeviceProtocol.RenewStep.Later)]
	[InlineData(null, false, false, DeviceProtocol.RenewStep.Later)]
	public void ARenewalStepFollowsTheStatus(int? status, bool parsed, bool retried, DeviceProtocol.RenewStep step) =>
		Assert.Equal(step, DeviceProtocol.RenewStepOf(status, parsed, retried));

	[Theory]
	[InlineData(429, 600, 600)]
	[InlineData(429, 3600, 3600)]
	[InlineData(429, 7200, 3600)]
	[InlineData(429, 5, 60)]
	[InlineData(429, null, 60)]
	[InlineData(503, 600, 60)]
	[InlineData(null, null, 60)]
	public void ARenewalWaitsForCoresRetryAfterOnlyOnARateLimit(int? status, int? retryAfter, int seconds) =>
		Assert.Equal(TimeSpan.FromSeconds(seconds), DeviceProtocol.RenewWait(status, retryAfter is { } s ? TimeSpan.FromSeconds(s) : null));

	[Theory]
	// An idle renewal, owed or not, with no 401: its refusal opens the link.
	[InlineData(false, false, false, false, false)]
	[InlineData(true, false, false, false, false)]
	// A 401 waited for this renewal: its refusal ends the pairing.
	[InlineData(false, false, true, true, true)]
	// A 401 waited for an earlier try of the owed renewal: the retry's refusal ends it too.
	[InlineData(true, true, false, true, true)]
	// A refusal recorded while no renewal was owed does not carry over.
	[InlineData(false, true, false, false, false)]
	public void OnlyARefusedTokenLetsARenewalsRefusalEndThePairing(bool owed, bool owedRefused, bool wasRefused, bool stillOwedRefused, bool ends)
	{
		Assert.Equal(stillOwedRefused, DeviceProtocol.OwedRefused(owed, owedRefused, wasRefused));
		Assert.Equal(ends, DeviceProtocol.RefusalEnds(wasRefused, owed && owedRefused));
	}

	[Fact]
	public void ARunningCallUsesTheRenewedTokenOfItsOwnDeviceOnly()
	{
		var renewed = Keyed with { Token = Renewed };
		Assert.Same(renewed, DeviceProtocol.Fresh(Keyed, renewed));
		Assert.Same(Keyed, DeviceProtocol.Fresh(Keyed, null));
		Assert.Same(Keyed, DeviceProtocol.Fresh(Keyed, renewed with { DeviceId = Other }));
		Assert.Same(Keyed, DeviceProtocol.Fresh(Keyed, renewed with { Origin = "https://other.example" }));
	}

	[Fact]
	public void TheAppRenewsOnOpenWhenOwedOrIdle()
	{
		var now = new DateTimeOffset(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
		Assert.False(DeviceProtocol.RenewOnOpen(Keyed, false, now.AddMinutes(-49), now));
		Assert.True(DeviceProtocol.RenewOnOpen(Keyed, false, now.AddMinutes(-50), now));
		Assert.True(DeviceProtocol.RenewOnOpen(Keyed, true, now, now));
		Assert.False(DeviceProtocol.RenewOnOpen(Keyed, false, null, now));
		Assert.False(DeviceProtocol.RenewOnOpen(Keyed with { KeyAlias = null }, true, now.AddHours(-2), now));
	}

	// #8709: the away origin a claim gives, kept with the pairing, and the dial's order.

	[Theory]
	[InlineData(",\"away_origin\":\"https://Away.Example\"", "https://away.example")]
	[InlineData(",\"away_origin\":\"https://away.example:8443\"", "https://away.example:8443")]
	[InlineData("", null)]
	[InlineData(",\"away_origin\":null", null)]
	[InlineData(",\"away_origin\":7", null)]
	[InlineData(",\"away_origin\":\"https://sb.example\"", null)]
	[InlineData(",\"away_origin\":\"http://away.example\"", null)]
	[InlineData(",\"away_origin\":\"https://away.example/app\"", null)]
	[InlineData(",\"away_origin\":\"https://user@away.example\"", null)]
	public void AClaimKeepsAnAwayOriginOnlyWhenItIsAnotherHttpsOrigin(string away, string? kept)
	{
		var p = DeviceProtocol.PairingOf($$"""{"device_id":"{{Device}}","token":"{{Token}}","hard_cap_at":"2026-12-27T12:00:00Z"{{away}}}""", Claim);
		Assert.NotNull(p);
		Assert.Equal(kept, p.AwayOrigin);
		Assert.Equal(p, DeviceProtocol.FromStored(DeviceProtocol.Stored(p)));
	}

	[Fact]
	public void AStoredPairingWithNoAwayOriginHasNone()
	{
		var stored = DeviceProtocol.Stored(Keyed);
		Assert.DoesNotContain("away_origin", stored);
		Assert.Null(DeviceProtocol.FromStored(stored)!.AwayOrigin);
		Assert.Null(DeviceProtocol.FromStored(stored[..^1] + ""","away_origin":"http://away.example"}""")!.AwayOrigin);
	}

	[Fact]
	public void ADialMovesToTheAwayOriginOnlyWhenTheHomeOneGaveNoAnswer()
	{
		var away = Keyed with { AwayOrigin = "https://away.example" };
		Assert.Equal("https://away.example", DeviceProtocol.NextOrigin(away, away.Origin, answered: false));
		// An answer came from core there: a 5xx or a refusal is not a network that is away.
		Assert.Null(DeviceProtocol.NextOrigin(away, away.Origin, answered: true));
		// The away origin is the round's last; the next round starts at home again.
		Assert.Null(DeviceProtocol.NextOrigin(away, "https://away.example", answered: false));
		Assert.Null(DeviceProtocol.NextOrigin(Keyed, Keyed.Origin, answered: false));
	}

	[Fact]
	public void RequestsGoWhereTheSocketOpened()
	{
		var away = Keyed with { AwayOrigin = "https://away.example" };
		Assert.Equal("https://away.example", DeviceProtocol.OriginFor(away, "https://away.example"));
		Assert.Equal(away.Origin, DeviceProtocol.OriginFor(away, away.Origin));
		Assert.Equal(away.Origin, DeviceProtocol.OriginFor(away, null));
		// An origin another pairing reached is not this one's.
		Assert.Equal(Keyed.Origin, DeviceProtocol.OriginFor(Keyed, "https://away.example"));
	}

	[Fact]
	public void ARequestBeforeAnySocketOpenedTriesTheAwayOriginAfterHome()
	{
		var away = Keyed with { AwayOrigin = "https://away.example" };
		// A fresh process (a renewal before the link opens): home first, then away.
		const string heartbeat = "/api/v1/devices/heartbeat";
		Assert.Equal([away.Origin, "https://away.example"], DeviceProtocol.RequestOrigins(away, null, heartbeat));
		Assert.Equal([away.Origin, "https://away.example"], DeviceProtocol.RequestOrigins(away, away.Origin, heartbeat));
		Assert.Equal([away.Origin, "https://away.example"], DeviceProtocol.RequestOrigins(away, null, DeviceProtocol.RenewalChallengePath));
		// Once away answered, requests go there alone until a dial opens at home again.
		Assert.Equal(["https://away.example"], DeviceProtocol.RequestOrigins(away, "https://away.example", heartbeat));
		Assert.Equal([Keyed.Origin], DeviceProtocol.RequestOrigins(Keyed, null, heartbeat));
	}

	[Fact]
	public void TheRenewalIsSentAtOneOriginOnly()
	{
		// A renewal with no answer may have reached core, which spent its challenge: sent again at
		// the away origin it is refused, and the refusal ends the pairing (review of #11054).
		var away = Keyed with { AwayOrigin = "https://away.example" };
		Assert.Equal([away.Origin], DeviceProtocol.RequestOrigins(away, null, DeviceProtocol.RenewalPath));
		Assert.Equal(["https://away.example"], DeviceProtocol.RequestOrigins(away, "https://away.example", DeviceProtocol.RenewalPath));
	}
}
