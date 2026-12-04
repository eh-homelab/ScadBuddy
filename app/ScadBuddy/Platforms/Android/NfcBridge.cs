using System.Diagnostics.Metrics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Android.App;
using Android.Nfc;
using Android.Nfc.Tech;
using AndroidX.WebKit;
using Microsoft.Extensions.Logging;
using AWebView = Android.Webkit.WebView;

namespace ScadBuddy;

/// <summary>
/// The page's NFC, on Android's own API (#7905). The page talks to it through
/// `window.ScadBuddyNfcNative` (a WebMessageListener) and the injected NDEFReader
/// (Resources/Raw/nfc-polyfill.js); both are offered only to the configured ScadBuddy origin.
/// A MIFARE Classic tag is read with the Bambu keys, derived from its UID
/// (https://github.com/Bambu-Research-Group/RFID-Tag-Guide/blob/main/deriveKeys.py).
/// A device call (<see cref="DeviceMethods"/>) takes the taps while it runs (<see cref="StartCall"/>).
/// </summary>
public sealed class NfcBridge : Java.Lang.Object, NfcAdapter.IReaderCallback, WebViewCompat.IWebMessageListener
{
	public static NfcBridge Instance { get; } = new();

	// deriveKeys.py: HKDF-SHA256 over the UID, this salt, info "RFID-A\0", 16 keys of 6 bytes.
	static readonly byte[] Salt = Convert.FromHexString("9A759CF2C4F7CAFF222CB9769B41BC96");
	static readonly byte[] Info = Encoding.ASCII.GetBytes("RFID-A\0");
	// The AMS reports a 4-byte UID followed by these bytes (spec 2026-11-26, measured on prod).
	const string AmsUidSuffix = ":00:00:01:00";

	readonly object gate = new();
	JavaScriptReplyProxy? reply;
	bool scanning;
	PendingWrite? write;
	Tag? lastTag;
	Activity? activity;

	sealed record PendingWrite(long JsId, long WriteId, NdefMessage Message);

	public static void Attach(AWebView webView, IEnumerable<string> origins)
	{
		var rules = origins.ToList();
		if (!WebViewFeature.IsFeatureSupported(WebViewFeature.WebMessageListener) ||
			!WebViewFeature.IsFeatureSupported(WebViewFeature.DocumentStartScript))
			throw new InvalidOperationException("This phone's Android System WebView is too old for ScadBuddy's NFC. Update it from the Play Store.");
		WebViewCompat.AddWebMessageListener(webView, "ScadBuddyNfcNative", rules, Instance);
		using var stream = FileSystem.OpenAppPackageFileAsync("nfc-polyfill.js").GetAwaiter().GetResult();
		using var text = new StreamReader(stream);
		WebViewCompat.AddDocumentStartJavaScript(webView, text.ReadToEnd(), rules);
	}

	// The running device call's taps (DeviceMethods): while one is set, every tap goes to it.
	Action<Tag>? callTaps;

	/// <summary>Sends every tap to <paramref name="taps"/> until <see cref="EndCall"/>: the page's scan and write get none meanwhile.</summary>
	public void StartCall(Action<Tag> taps)
	{
		lock (gate) callTaps = taps;
	}

	public void EndCall(Action<Tag> taps)
	{
		lock (gate) if (callTaps == taps) callTaps = null;
	}

	public void Resume(Activity resumed)
	{
		activity = resumed;
		UpdateReaderMode();
	}

	public void Pause(Activity paused)
	{
		NfcAdapter.GetDefaultAdapter(paused)?.DisableReaderMode(paused);
		activity = null;
	}

	// Reader mode stays on while the app is in front, so a tap never opens another app; taps
	// with no scan or write waiting are dropped.
	void UpdateReaderMode()
	{
		var a = activity;
		if (a is null) return;
		var adapter = NfcAdapter.GetDefaultAdapter(a);
		if (adapter is null) return;
		var flags = NfcReaderFlags.NfcA | NfcReaderFlags.NfcB | NfcReaderFlags.NfcF | NfcReaderFlags.NfcV;
		// Android's presence check re-selects the tag every 125 ms by default, which drops a
		// MIFARE Classic sector's authentication in the middle of a read: wait 5 s instead.
		var extras = new Android.OS.Bundle();
		extras.PutInt(NfcAdapter.ExtraReaderPresenceCheckDelay, 5000);
		adapter.EnableReaderMode(a, this, flags, extras);
	}

	public void OnPostMessage(AWebView view, WebMessageCompat message, Android.Net.Uri sourceOrigin, bool isMainFrame, JavaScriptReplyProxy replyProxy)
	{
		if (!isMainFrame || message.Data is null) return;
		reply = replyProxy;
		JsonNode? body;
		try { body = JsonNode.Parse(message.Data); } catch (JsonException) { return; }
		if (body is null) return;
		var id = body["id"]?.GetValue<long>() ?? 0;
		var op = body["op"]?.GetValue<string>();
		try
		{
			switch (op)
			{
				case "scan":
					if (activity is not null && NfcAdapter.GetDefaultAdapter(activity) is { IsEnabled: false })
						throw new BridgeError("NotReadableError", "NFC is off on this phone. Turn it on in Android's settings.");
					lock (gate) scanning = true;
					Reply(id, true);
					break;
				case "stopScan":
					lock (gate) scanning = false;
					Reply(id, true);
					break;
				case "write":
					var lang = body["lang"]?.GetValue<string>() ?? "en";
					var records = NdefWire.Build(body["records"]!.AsArray(), lang);
					var pending = new PendingWrite(id, body["writeId"]!.GetValue<long>(), new NdefMessage(records));
					Tag? present;
					lock (gate) { write = pending; present = lastTag; }
					// The page writes while the tag it just read is still on the phone (tagWrite.ts).
					if (present is not null) Task.Run(() => TryWrite(present, fromTap: false));
					break;
				case "cancelWrite":
					var writeId = body["writeId"]?.GetValue<long>();
					lock (gate) if (write?.WriteId == writeId) write = null;
					Reply(id, true);
					break;
				case "close":
					lock (gate) scanning = false;
					Reply(id, true);
					MainThread.BeginInvokeOnMainThread(() => activity?.MoveTaskToBack(true));
					break;
				case "nfcvRead":
					// An OpenPrintTag write (#8067): the tag's whole memory, for core to plan from.
					var readTag = PresentNfcV();
					Task.Run(() => RunNfcV(id, () =>
					{
						var (memory, blockSize) = NfcVTag.ReadForPlan(readTag);
						return new JsonObject { ["uid"] = NfcVTag.UidOf(readTag), ["blockSize"] = blockSize, ["memoryHex"] = Convert.ToHexString(memory).ToLowerInvariant() };
					}));
					break;
				case "nfcvWrite":
					var plan = NfcVMemory.ParsePlan(body["plan"]);
					var writeTag = PresentNfcV();
					Task.Run(() => RunNfcV(id, () => new JsonObject { ["written"] = NfcVTag.Write(writeTag, plan) }));
					break;
				default:
					throw new BridgeError("NotSupportedError", $"Unknown operation {op}.");
			}
		}
		catch (BridgeError error) { Fail(id, error.Name, error.Message); }
		catch (Exception error) { Fail(id, "TypeError", error.Message); }
	}

	/// <summary>The NFC-V tag on the phone now, the last one Android found.</summary>
	Tag PresentNfcV()
	{
		Tag? present;
		lock (gate) present = lastTag;
		if (present is null || !NfcVTag.Is(present))
			throw new BridgeError("NotFoundError", "Hold the OpenPrintTag tag to the back of the phone, then try again.");
		return present;
	}

	/// <summary>Runs an NFC-V operation off the main thread and answers the page with its value or its error.</summary>
	void RunNfcV(long id, Func<JsonObject> run)
	{
		try { ReplyValue(id, run()); }
		catch (NfcVTag.NfcVError error) { Fail(id, error.Name, error.Message); }
		catch (Exception error)
		{
			Android.Util.Log.Info("ScadBuddyNfc", $"nfcv failed: {error.GetType().Name}");
			Fail(id, "NetworkError", "The tag left the phone or did not answer. Hold it still and try again.");
		}
	}

	public void OnTagDiscovered(Tag? tag)
	{
		if (tag is null) return;
		PendingWrite? pending;
		bool reading;
		Action<Tag>? call;
		lock (gate) { lastTag = tag; pending = write; reading = scanning; call = callTaps; }
		// A tap that goes to a device call or to a pending write settles an NFC-V tag's kept journal
		// as it arrives, so the "Tap the tag again" refusal ends on this tap (#9555), also when the
		// call turns the tap away without a read (#9589). A read of this tap takes this settle, and a
		// scan's tap settles in its read (NfcVMemory.SettlesAtTap, Settles).
		if (NfcVMemory.SettlesAtTap(call is not null, pending is not null) && tag.GetTechList()?.Contains("android.nfc.tech.NfcV") == true)
			Settles.Once(tag, () => SettleJournal(tag));
		if (call is not null)
		{
			call(tag);
			return;
		}
		if (pending is not null) { TryWrite(tag, fromTap: true); return; }
		if (!reading) return;
		var read = ReadTagFor(tag, null, out var ndefFailed);
		// A tag whose NDEF read failed is Web NFC's `readingerror`, never a reading with no records:
		// a write's read-back would take that for an empty tag (#8362).
		if (ndefFailed && !IsClassic(tag)) Send(new JsonObject { ["type"] = "readingerror" }.ToJsonString());
		else Emit(read);
	}

	void TryWrite(Tag tag, bool fromTap)
	{
		PendingWrite? pending;
		lock (gate) pending = write;
		if (pending is null) return;
		try
		{
			var back = WriteNdef(tag, pending.Message, readBack: true);
			lock (gate) if (write == pending) write = null; else return;
			Reply(pending.JsId, true);
			// The read-back the page waits for next (tagWrite.ts `readBack`), read on the write's own
			// connection: Android dispatches a tag only when it finds it, so a tag that stays on the
			// phone gives no second tap, and a new connection to it just after the write failed on
			// prod (#8362: each read-back was an `nfc.read` with outcome `error` and 0 records). With
			// none, the page asks to lift the tag and tap it again, and that tap is read as any other.
			if (back is not null) Emit(Reading(tag, back.Value.Records, InfoOf(tag, back.Value.MaxSize, back.Value.Writable)));
			else Android.Util.Log.Info("ScadBuddyNfc", $"wrote {Convert.ToHexString(tag.GetId() ?? [])}; no read-back on the write's connection, waiting for a tap");
		}
		catch (BridgeError error)
		{
			lock (gate) if (write == pending) write = null;
			Fail(pending.JsId, error.Name, error.Message);
		}
		catch (Exception) when (!fromTap)
		{
			// The tag left before the write: wait for the next tap.
		}
		catch (Exception error)
		{
			lock (gate) if (write == pending) write = null;
			Fail(pending.JsId, "NetworkError", $"The write failed: {error.Message}");
		}
	}

	/// <summary>
	/// Writes an NDEF message to the tag. A refusal (a MIFARE Classic tag, a read-only tag, a tag
	/// with no NDEF, a message larger than the tag holds) is a <see cref="BridgeError"/>; any other
	/// exception is a failed transfer.
	/// </summary>
	public static void WriteNdef(Tag tag, NdefMessage message) => WriteNdef(tag, message, readBack: false);

	/// <summary>What a tag holds just after a write, read on the write's own connection.</summary>
	public readonly record struct ReadBack(JsonArray Records, int MaxSize, bool Writable);

	/// <summary>
	/// <see cref="WriteNdef(Tag, NdefMessage)"/>, and with <paramref name="readBack"/> the message read
	/// again before the connection closes; null when that read fails, or when the tag was formatted
	/// (its Tag object names no Ndef tech until Android finds it again).
	/// </summary>
	public static ReadBack? WriteNdef(Tag tag, NdefMessage message, bool readBack)
	{
		// A Bambu spool's tag is MIFARE Classic, and a Bambu tag is never written: refuse every
		// MIFARE Classic tag, before NdefFormatable could format it.
		if (IsClassic(tag))
			throw new BridgeError("NotAllowedError", "This is a MIFARE Classic tag, such as a Bambu spool's. ScadBuddy never writes one.");
		var ndef = Ndef.Get(tag);
		if (ndef is not null)
		{
			try
			{
				ndef.Connect();
				if (!ndef.IsWritable) throw new BridgeError("NotAllowedError", "This tag is read-only.");
				// A message larger than the tag holds fails part way: refuse it before anything is written.
				var size = message.ToByteArray()?.Length ?? 0;
				if (size > ndef.MaxSize)
					throw new BridgeError("NotAllowedError", $"This tag holds {ndef.MaxSize} bytes; the record needs {size}. Nothing was written.");
				ndef.WriteNdefMessage(message);
				if (!readBack) return null;
				try
				{
					var records = new JsonArray();
					foreach (var record in ndef.NdefMessage?.GetRecords() ?? []) records.Add(NdefWire.Parse(record));
					return new ReadBack(records, ndef.MaxSize, ndef.IsWritable);
				}
				catch (Exception error)
				{
					Android.Util.Log.Info("ScadBuddyNfc", $"read-back on the write's connection failed: {error.GetType().Name}");
					return null;
				}
			}
			finally { Close(ndef); }
		}
		var formatable = NdefFormatable.Get(tag) ??
			throw new BridgeError("NotSupportedError", "This tag cannot hold NDEF records.");
		try
		{
			formatable.Connect();
			formatable.Format(message);
		}
		finally { Close(formatable); }
		return null;
	}

	public static bool IsClassic(Tag tag) => tag.GetTechList()?.Contains("android.nfc.tech.MifareClassic") == true;

	public static bool HasNdef(Tag tag) => tag.GetTechList()?.Contains("android.nfc.tech.Ndef") == true;

	/// <summary>The tag's tech, as a device read names it: mifare_classic, ndef, ndef_formatable, or Android's first tech.</summary>
	public static string TechOf(Tag tag)
	{
		var techs = tag.GetTechList() ?? [];
		if (techs.Contains("android.nfc.tech.MifareClassic")) return "mifare_classic";
		if (techs.Contains("android.nfc.tech.Ndef")) return "ndef";
		if (techs.Contains("android.nfc.tech.NdefFormatable")) return "ndef_formatable";
		return techs.FirstOrDefault()?.Split('.').Last().ToLowerInvariant() ?? "unknown";
	}

	/// <summary>
	/// A device call's read: the page's reading (<c>serialNumber</c>, <c>records</c>, and
	/// <c>mifare</c> for a MIFARE Classic tag), with its progress told to <paramref name="progress"/>.
	/// </summary>
	public static JsonObject ReadTag(Tag tag, ITagProgress progress) => ReadTagFor(tag, progress, out _);

	/// <summary>
	/// The tag's chip and capacity (#8362), for the page beside its records: Android's
	/// <c>Ndef.getMaxSize()</c> and <c>isWritable()</c>, and for an NTAG or Ultralight EV1 the chip and
	/// its user memory from GET_VERSION (<see cref="TagMemory.ChipOf"/>). A tag that does not answer
	/// GET_VERSION has no chip name. <c>raw_memory</c> (#9566) is what the raw memory of a tag whose
	/// records read as blank holds (<see cref="TagMemory.Name"/>), null when it was not checked.
	/// <paramref name="version"/> is the chip that a GET_VERSION in this read already gave
	/// (<see cref="RawCheck"/>); when it is null, <see cref="ChipOf"/> sends GET_VERSION.
	/// </summary>
	static JsonObject InfoOf(Tag tag, int? maxSize, bool? writable, RawMemory? raw = null, (string? Chip, int? UserBytes)? version = null)
	{
		var (chip, userBytes) = version ?? ChipOf(tag);
		return new JsonObject
		{
			["tech"] = TechOf(tag),
			["chip"] = chip,
			["user_bytes"] = userBytes,
			["max_ndef_bytes"] = maxSize,
			["writable"] = writable,
			["raw_memory"] = raw is { } r ? TagMemory.Name(r) : null,
		};
	}

	static (string? Chip, int? UserBytes) ChipOf(Tag tag)
	{
		// NTAGs show as MifareUltralight; GET_VERSION goes to no other tag, so no other tag is
		// left halted by a command it does not know.
		if (tag.GetTechList()?.Contains("android.nfc.tech.MifareUltralight") != true) return (null, null);
		NfcA? nfcA = null;
		try
		{
			nfcA = NfcA.Get(tag);
			if (nfcA is null) return (null, null);
			nfcA.Connect();
			return TagMemory.ChipOf(nfcA.Transceive([0x60]));
		}
		catch (Exception) { return (null, null); }
		finally { Close(nfcA); }
	}

	/// <summary>The page's reading of a tag: its serial number, records and chip.</summary>
	static JsonObject Reading(Tag tag, JsonArray records, JsonObject info) =>
		new() { ["type"] = "reading", ["serialNumber"] = SerialOf(tag), ["records"] = records, ["tag"] = info };

	static string SerialOf(Tag tag)
	{
		var uid = tag.GetId() ?? [];
		var serial = string.Join(":", uid.Select(b => b.ToString("x2")));
		return IsClassic(tag) && uid.Length == 4 ? serial + AmsUidSuffix : serial;
	}

	// Reads by kind (mifare_classic or ndef) and outcome: complete, partial (a sector refused,
	// or the read stopped and the next tap resumes it) or error.
	static readonly Counter<long> Reads = Telemetry.Meter.CreateCounter<long>("scadbuddy_app.nfc.reads");
	static readonly Histogram<double> ReadDuration = Telemetry.Meter.CreateHistogram<double>("scadbuddy_app.nfc.read.duration", "s");
	// MIFARE reads that started from the sectors an earlier, partial read of the same tag kept.
	static readonly Counter<long> ResumedReads = Telemetry.Meter.CreateCounter<long>("scadbuddy_app.nfc.resumed_reads");

	// Each tap's settle of an NFC-V tag's kept journal, so one tap settles once (#9589).
	static readonly TapSettles<Tag> Settles = new();

	/// <summary>Settles an NFC-V tag's kept journal (<see cref="NfcVTag.Settle"/>); a settle that throws is <see cref="TapSettle.Failed"/>.</summary>
	static TapSettle SettleJournal(Tag tag)
	{
		try { return new TapSettle(NfcVTag.Settle(tag), Failed: false); }
		catch (Exception error)
		{
			Android.Util.Log.Info("ScadBuddyNfc", $"nfcv journal not settled: {error.GetType().Name}");
			return new TapSettle(null, Failed: true);
		}
	}

	static JsonObject ReadTagFor(Tag tag, ITagProgress? progress, out bool ndefFailed)
	{
		using var span = Telemetry.Source.StartActivity("nfc.read");
		var started = System.Diagnostics.Stopwatch.GetTimestamp();
		ndefFailed = false;
		var resumed = false;
		var retries = 0;
		var of = 0;
		int? maxSize = null;
		bool? writable = null;
		var uid = tag.GetId() ?? [];
		var techs = tag.GetTechList() ?? [];
		var isClassic = techs.Contains("android.nfc.tech.MifareClassic");
		var isNfcV = techs.Contains("android.nfc.tech.NfcV");
		var serial = SerialOf(tag);
		var records = new JsonArray();
		JsonObject? mifare = null;
		Ndef? ndef = null;
		// True when the tag can hold other bytes than Android read when it found the tag (TapSettle.CacheStale).
		var cacheStale = false;
		if (isNfcV)
		{
			// A write to this tag that stopped part way goes back first (#8067), so the read
			// below sees the tag as it was before it. A tap settles once: a read takes the settle
			// its tap made as it arrived (Settles).
			var settled = Settles.Once(tag, () => SettleJournal(tag));
			cacheStale = settled.CacheStale;
			if (progress is null && settled.Outcome == JournalOutcome.Torn)
				Toast("The tag's last weight write stopped part way. Its old weight is back.");
			else if (progress is null && settled.Outcome == JournalOutcome.StillTorn)
				Toast("The tag's last weight write stopped part way, and its old weight did not go back. Tap the tag again.");
			else if (progress is null && settled.Outcome == JournalOutcome.Unread)
				Toast("The tag's last weight write may not have ended, and the tag did not read. Hold the tag still and tap it again.");
		}
		try
		{
			ndef = Ndef.Get(tag);
			if (ndef is not null)
			{
				maxSize = ndef.MaxSize;
				writable = ndef.IsWritable;
				// An NFC-V tag's message as Android read it when it found the tag: no second read
				// (#8067). Any other tag, an NFC-V tag with none cached, or one whose cached
				// message is stale (cacheStale), is read now; a stale cache is never used, and
				// with no message the raw read below reads the memory again.
				var message = isNfcV && !cacheStale ? ndef.CachedNdefMessage : null;
				if (message is null)
				{
					ndef.Connect();
					message = ndef.NdefMessage ?? (cacheStale ? null : ndef.CachedNdefMessage);
				}
				foreach (var record in message?.GetRecords() ?? []) records.Add(NdefWire.Parse(record));
			}
		}
		catch (Exception error)
		{
			ndefFailed = true;
			// An NFC-V tag is lost only once its raw read fails too (below).
			if (!isClassic && !isNfcV) progress?.Lost(0, $"ndef: {error.GetType().Name}: {error.Message}");
		}
		// A Tag has one connected technology at a time: close Ndef before MifareClassic connects,
		// and before a write or the next read connects again.
		finally { Close(ndef); }
		// #9566: what the tag's raw memory holds, when its records read as blank (TagMemory).
		RawMemory? raw = null;
		(string? Chip, int? UserBytes)? version = null;
		var rawRead = isNfcV && records.Count == 0;
		if (rawRead)
		{
			// No NDEF message from Android: the raw blocks (READ MULTIPLE, else READ SINGLE BLOCK,
			// each tried again), and the message in them.
			try
			{
				var memory = NfcVTag.ReadRaw(tag);
				raw = TagMemory.OfNfcV(memory);
				if (NfcVMemory.NdefMessageOf(memory) is { Length: > 0 } bytes)
				{
					NdefMessage? message = null;
					// A message Android cannot parse is no valid NDEF: other data.
					try { message = new NdefMessage(bytes); }
					catch (Exception) { raw = RawMemory.Data; }
					foreach (var record in message?.GetRecords() ?? []) records.Add(NdefWire.Parse(record));
					if (message is not null) ndefFailed = false;
				}
			}
			catch (Exception error) { Android.Util.Log.Info("ScadBuddyNfc", $"nfcv raw read failed: {error.GetType().Name}"); }
			if (ndefFailed) progress?.Lost(0, "ndef: the NFC-V tag's NDEF and raw reads failed");
		}
		// The raw read above answers for an NFC-V tag; any other tag whose records read as blank is read now.
		if (!rawRead && !isClassic && !ndefFailed && TagMemory.ReadsBlank(records)) raw = RawCheck(tag, isNfcV, out version);
		if (!isClassic && !ndefFailed) progress?.Found(Convert.ToHexString(uid), TechOf(tag), 0, 0);
		if (isClassic) mifare = ReadClassic(tag, uid, out resumed, out retries, out of, progress);
		Android.Util.Log.Info("ScadBuddyNfc",
			$"read {Convert.ToHexString(uid)} techs={string.Join(',', techs.Select(t => t.Split('.').Last()))} records={records.Count} raw={(raw is null ? "none" : TagMemory.Name(raw.Value))} " +
			(mifare is null ? "mifare=none" : $"blocks={mifare["blocks"]!.AsArray().Count} refused={mifare["refusedSectors"]!.ToJsonString()} retries={retries} error={mifare["error"]?.ToString() ?? "none"}"));
		Record(span, started, techs, records.Count, isClassic, ndefFailed, resumed, retries, mifare);
		// A device call's read shows its progress on the call's screen instead.
		if (mifare is not null && progress is null)
		{
			var count = mifare["blocks"]!.AsArray().Count;
			// Sectors 0-4 (blocks 1-18) hold every field that names the filament; the rest is
			// the signature, so a read that has them already identifies the spool.
			var identified = Enumerable.Range(0, 5).All(s => mifare["blocks"]!.AsArray().Any(b => b!["index"]!.GetValue<int>() == s * 4));
			var complete = MifareRead.Complete(mifare["refusedSectors"]!.AsArray().Count, mifare["error"]?.ToString());
			Toast(MifareRead.ToastOf(count, of, complete, identified));
		}
		var reading = new JsonObject { ["type"] = "reading", ["serialNumber"] = serial, ["records"] = records };
		if (mifare is not null) reading["mifare"] = mifare;
		else reading["tag"] = InfoOf(tag, maxSize, writable, raw, version);
		return reading;
	}

	/// <summary>
	/// #9566: what the user memory of a tag whose records read as blank holds (<see cref="TagMemory"/>):
	/// an NFC-V tag's blocks, or an NTAG or Ultralight tag's pages. Null for any other tag, and when
	/// the memory does not read. <paramref name="version"/> is the GET_VERSION result when the check
	/// sent GET_VERSION and it named the chip, so that <see cref="InfoOf"/> does not send it again;
	/// else null, and <see cref="InfoOf"/> sends GET_VERSION itself. A tag that does not answer
	/// GET_VERSION, such as an original Ultralight (MF0ICU1), gets a second GET_VERSION from
	/// <see cref="InfoOf"/> after its raw read. An `nfc.write` call writes the tag after that read on the same tap
/// (`DeviceMethods`).
	/// </summary>
	static RawMemory? RawCheck(Tag tag, bool isNfcV, out (string? Chip, int? UserBytes)? version)
	{
		version = null;
		try
		{
			if (isNfcV) return TagMemory.OfNfcV(NfcVTag.ReadRaw(tag));
			if (tag.GetTechList()?.Contains("android.nfc.tech.MifareUltralight") != true) return null;
			// GET_VERSION first, never to an Ultralight C, which does not answer it: ChipOf closes its NfcA connection before ReadUltralight connects.
			if (MifareUltralight.Get(tag)?.Type == MifareUltralightType.UltralightC) return ReadUltralight(tag, null);
			var answer = ChipOf(tag);
			// A GET_VERSION that did not name the chip is not passed on: InfoOf sends its own.
			if (answer.Chip is not null) version = answer;
			if (answer.UserBytes is { } chipBytes) return ReadUltralight(tag, chipBytes);
			// #9640: no answer to GET_VERSION. An original Ultralight (MF0ICU1) does not answer it, and
			// Android types it as an Ultralight, as it types an NTAG. The command can leave it halted, so
			// the read can fail. Then the read runs once more, without a chip size, on a fresh connect.
			try { return ReadUltralight(tag, null); }
			catch (Exception error)
			{
				Android.Util.Log.Info("ScadBuddyNfc", $"raw memory read again after no GET_VERSION answer: {error.GetType().Name}");
				return ReadUltralight(tag, null);
			}
		}
		catch (Exception error)
		{
			Android.Util.Log.Info("ScadBuddyNfc", $"raw memory not read: {error.GetType().Name}");
			return null;
		}
	}

	/// <summary>
	/// An NTAG or Ultralight tag's user memory: READ answers 4 pages (16 bytes) from the page asked.
	/// Page 3 is the capability container, and the user memory starts at page 4 (NXP NTAG213/215/216
	/// data sheet, https://www.nxp.com/docs/en/data-sheet/NTAG213_215_216.pdf, "Memory organization").
	/// <paramref name="chipBytes"/> is the user memory from GET_VERSION, null when the chip does not
	/// answer it: the read stops there (<see cref="TagMemory.UltralightDataBytes"/>).
	/// </summary>
	static RawMemory ReadUltralight(Tag tag, int? chipBytes)
	{
		MifareUltralight? ultralight = null;
		try
		{
			ultralight = MifareUltralight.Get(tag) ?? throw new InvalidOperationException("no MifareUltralight");
			ultralight.Connect();
			var first = ultralight.ReadPages(3) ?? throw new InvalidOperationException("page 3 did not read");
			var cc = first[..4];
			var size = TagMemory.UltralightDataBytes(cc, ultralight.Type == MifareUltralightType.UltralightC, chipBytes);
			var data = new List<byte>(first[4..]);
			foreach (var page in TagMemory.UltralightReadPages(size))
				data.AddRange(ultralight.ReadPages(page) ?? throw new InvalidOperationException($"page {page} did not read"));
			return TagMemory.OfUltralight(cc, [.. data.Take(size)]);
		}
		finally { Close(ultralight); }
	}

	/// <summary>The read's span attributes, metrics and OTLP log: counts and names only, never the UID or block data.</summary>
	static void Record(System.Diagnostics.Activity? span, long started, IList<string> techs, int records, bool isClassic, bool ndefFailed, bool resumed, int retries, JsonObject? mifare)
	{
		var kind = isClassic ? "mifare_classic" : "ndef";
		var blocks = mifare?["blocks"]!.AsArray().Count ?? 0;
		var refusedSectors = mifare?["refusedSectors"]!.AsArray().Select(s => s!.GetValue<int>()).ToList() ?? [];
		var refused = refusedSectors.Count;
		// The error's kind (its sector and exception type, or the first refused sector), never Android's message.
		var error = MifareRead.KindOf(mifare?["error"]?.ToString(), refusedSectors);
		var outcome = isClassic
			? mifare is null ? "error" : error is not null ? "partial" : "complete"
			: ndefFailed ? "error" : "complete";
		var shortTechs = string.Join(',', techs.Select(t => t.Split('.').Last()));
		span?.SetTag("nfc.techs", shortTechs);
		span?.SetTag("nfc.kind", kind);
		span?.SetTag("nfc.ndef.records", records);
		span?.SetTag("nfc.outcome", outcome);
		if (isClassic)
		{
			span?.SetTag("nfc.mifare.blocks", blocks);
			span?.SetTag("nfc.mifare.refused_sectors", refused);
			span?.SetTag("nfc.mifare.resumed", resumed);
			span?.SetTag("nfc.mifare.retries", retries);
		}
		if (outcome != "complete")
			span?.SetStatus(System.Diagnostics.ActivityStatusCode.Error, error ?? "read failed");
		var tags = new System.Diagnostics.TagList { { "kind", kind }, { "outcome", outcome } };
		Reads.Add(1, tags);
		ReadDuration.Record(System.Diagnostics.Stopwatch.GetElapsedTime(started).TotalSeconds, tags);
		if (resumed) ResumedReads.Add(1);
		Telemetry.Nfc.LogInformation(
			"nfc read {Kind} {Outcome} techs={Techs} records={Records} blocks={Blocks} refused={Refused} resumed={Resumed} retries={Retries} error={Error}",
			kind, outcome, shortTechs, records, blocks, refused, resumed, retries, error ?? "none");
	}

	static JsonObject? ReadClassic(Tag tag, byte[] uid, out bool resumed, out int retries, out int of, ITagProgress? progress)
	{
		resumed = false;
		retries = 0;
		of = 0;
		MifareClassic? classic;
		try { classic = MifareClassic.Get(tag); } catch (Exception) { return null; }
		if (classic is null) return null;
		var keys = HKDF.DeriveKey(HashAlgorithmName.SHA256, uid, 16 * 6, Salt, Info);
		var hex = Convert.ToHexString(uid);
		// A failed transfer halts the card until Android discovers it again, so a read that
		// stops partway keeps its sectors and the next tap of the same tag reads only the rest.
		Dictionary<int, JsonArray> sectors;
		lock (PartialGate)
		{
			// One partial read per UID: a Bambu spool has two tags, and a tap on one side must not
			// drop what the other side's last tap read.
			foreach (var old in Partials.Where(e => DateTime.UtcNow - e.Value.At >= PartialFor).Select(e => e.Key).ToList())
				Partials.Remove(old);
			sectors = Partials.TryGetValue(hex, out var p) ? p.Sectors : [];
		}
		resumed = sectors.Count > 0;
		var refused = new JsonArray();
		var at = -1;
		string? failure = null;
		of = DeviceProtocol.DataBlocks(classic.BlockCount);
		int Have() => sectors.Values.Sum(s => s.Count);
		{
			try
			{
				classic.Timeout = 1000;
				classic.Connect();
				progress?.Found(hex, "mifare_classic", of, Have());
				var retriedRefused = new HashSet<int>();
				var sector = 0;
				while (sector < classic.SectorCount)
				{
					at = sector;
					if (sectors.ContainsKey(sector)) { sector++; continue; }
					// The call's deadline is near: stop with what was read, which the dump keeps.
					if (progress?.Stopped == true) throw new OperationCanceledException("the call stopped the read");
					var key = sector < 16 ? keys.AsSpan(sector * 6, 6).ToArray() : null;
					JsonArray? read;
					try { read = key is null ? null : ReadSector(classic, sector, key); }
					// A dropped transfer halts the card: reconnect and try the sector again, within the tap's budget.
					// On GiveUp the exception goes on to the catch below, and the read stops.
					catch (Exception) when (MifareRead.Step(SectorResult.Threw, retries, retriedRefused.Contains(sector), progress?.Stopped == true) == SectorStep.Retry)
					{
						retries++;
						Reconnect(classic);
						continue;
					}
					// A refused key also halts the card; one more try after a reconnect.
					var tried = read is not null ? SectorResult.Read : key is null ? SectorResult.NoKey : SectorResult.Refused;
					if (MifareRead.Step(tried, retries, retriedRefused.Contains(sector), progress?.Stopped == true) == SectorStep.Retry)
					{
						retriedRefused.Add(sector);
						retries++;
						Reconnect(classic);
						continue;
					}
					if (read is null) refused.Add(sector); else sectors[sector] = read;
					progress?.Read(Have(), of);
					sector++;
				}
			}
			catch (Exception error)
			{
				failure = $"sector {at}: {error.GetType().Name}: {error.Message}";
				progress?.Lost(Have(), failure);
			}
			finally { Close(classic); }
		}
		// A read with a refused sector stays partial too: the next tap reads only the missing sectors.
		lock (PartialGate)
			if (MifareRead.Complete(refused.Count, failure)) Partials.Remove(hex); else Partials[hex] = (sectors, DateTime.UtcNow);
		var blocks = new JsonArray();
		foreach (var sector in sectors.Keys.Order())
			foreach (var block in sectors[sector]) blocks.Add(block!.DeepClone());
		var result = new JsonObject { ["uid"] = hex, ["blocks"] = blocks, ["refusedSectors"] = refused };
		if (failure is not null) result["error"] = failure;
		return result;
	}

	/// <summary>
	/// Closes a tag technology. Dispose releases only the managed peer, not the connection, and a
	/// Tag refuses a second connect ("Close other technology first!") until close() runs.
	/// </summary>
	static void Close(Android.Nfc.Tech.ITagTechnology? tech)
	{
		if (tech is null) return;
		try { tech.Close(); } catch (Java.IO.IOException) { }
		(tech as IDisposable)?.Dispose();
	}

	/// <summary>Closes and connects the MIFARE connection again; a halted card answers only after that.</summary>
	static void Reconnect(MifareClassic classic)
	{
		try { classic.Close(); } catch (Java.IO.IOException) { }
		classic.Timeout = 1000;
		classic.Connect();
	}

	static readonly object PartialGate = new();
	static readonly TimeSpan PartialFor = TimeSpan.FromMinutes(2);
	static readonly Dictionary<string, (Dictionary<int, JsonArray> Sectors, DateTime At)> Partials = [];

	/// <summary>A sector's data blocks, or null when the key is refused. The last block of a sector is its key trailer: never read.</summary>
	static JsonArray? ReadSector(MifareClassic classic, int sector, byte[] key)
	{
		if (!classic.AuthenticateSectorWithKeyA(sector, key)) return null;
		var first = classic.SectorToBlock(sector);
		var count = classic.GetBlockCountInSector(sector);
		var read = new JsonArray();
		for (var at = 0; at < count - 1; at++)
		{
			var data = classic.ReadBlock(first + at);
			read.Add(new JsonObject { ["index"] = first + at, ["dataHex"] = Convert.ToHexString(data).ToLowerInvariant() });
		}
		return read;
	}

	public static void Notify(string text) => Toast(text);

	static void Toast(string text) =>
		MainThread.BeginInvokeOnMainThread(() =>
			Android.Widget.Toast.MakeText(Android.App.Application.Context, text, Android.Widget.ToastLength.Short)!.Show());

	void Emit(JsonObject message) => Send(message.ToJsonString());

	void Reply(long id, bool value) =>
		Send(new JsonObject { ["type"] = "reply", ["id"] = id, ["value"] = value }.ToJsonString());

	void ReplyValue(long id, JsonObject value) =>
		Send(new JsonObject { ["type"] = "reply", ["id"] = id, ["value"] = value }.ToJsonString());

	void Fail(long id, string name, string message) =>
		Send(new JsonObject { ["type"] = "reply", ["id"] = id, ["error"] = new JsonObject { ["name"] = name, ["message"] = message } }.ToJsonString());

	void Send(string json)
	{
		var proxy = reply;
		if (proxy is null) return;
		MainThread.BeginInvokeOnMainThread(() => proxy.PostMessage(json));
	}

	internal sealed class BridgeError(string name, string message) : Exception(message)
	{
		public string Name { get; } = name;
	}
}

/// <summary>What a device call's read tells as it goes (tag_found, tag_progress, tag_lost). The UID is hex; telemetry never gets it.</summary>
public interface ITagProgress
{
	void Found(string uid, string tech, int blocks, int resumeFrom);
	void Read(int read, int of);
	void Lost(int read, string error);

	/// <summary>Whether the call wants the read to stop before its next sector.</summary>
	bool Stopped { get; }
}
