using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Android.Nfc;
using Android.Nfc.Tech;

namespace ScadBuddy;

/// <summary>
/// The four methods a paired phone answers (#8244): <c>nfc.read</c>, <c>nfc.write</c>,
/// <c>code.scan</c> and <c>camera.capture</c>. There are no others. Each answers its result body
/// (<see cref="DeviceProtocol.NfcResult"/>, <see cref="DeviceProtocol.PhotoResult"/> or
/// <see cref="DeviceProtocol.Failed"/>); bytes go up as one blob first, never in the result.
/// </summary>
static class DeviceMethods
{
	public static Task<JsonObject> Run(DeviceCall call) => call.Method switch
	{
		"nfc.read" => NfcRead(call),
		"nfc.write" => NfcWrite(call),
		"code.scan" => Photo(call, "Photo of the code"),
		"camera.capture" => Photo(call, "Photo for ScadBuddy"),
		_ => Task.FromResult(DeviceProtocol.Failed("unknown_method: the app answers nfc.read, nfc.write, code.scan and camera.capture")),
	};

	/// <summary>An nfc.read: one read with no args, or a stream with <c>{stream: true, title?}</c> (#8778).</summary>
	static Task<JsonObject> NfcRead(DeviceCall call)
	{
		var (stream, title, bad) = DeviceProtocol.ReadArgs(call.Args);
		if (bad is not null) return Task.FromResult(DeviceProtocol.Failed(bad));
		return stream ? NfcStream(call, title) : NfcReadOne(call);
	}

	/// <summary>
	/// Reads the next tag with resume: a MIFARE Classic read that stops partway sends tag_lost and
	/// keeps its sectors, and the next tap reads only the rest. When the read ends, or at the
	/// deadline, the dump goes up (no key trailers) and the result names it.
	/// </summary>
	static async Task<JsonObject> NfcReadOne(DeviceCall call)
	{
		var taps = Taps();
		Action<Tag> onTap = tag => taps.Writer.TryWrite(tag);
		await using var screen = await CallScreen.Show("Read a tag", "Tap the tag on the back of the phone.", call);
		var progress = new CallProgress(call, screen);
		NfcBridge.Instance.StartCall(onTap);
		try
		{
			(Tag Tag, JsonObject Reading)? last = null;
			while (true)
			{
				Tag tag;
				try { tag = await taps.Reader.ReadAsync(call.Token); }
				catch (OperationCanceledException) { break; }
				progress.LostError = null;
				var reading = await Task.Run(() => NfcBridge.ReadTag(tag, progress));
				last = (tag, reading);
				if (progress.LostError is null) break;
			}
			if (call.CancelledByPerson) return DeviceProtocol.Failed("cancelled: the person stopped the read on the phone");
			if (last is not { } done) return DeviceProtocol.Failed("no_tag: no tag was tapped before the deadline");
			if (DeviceProtocol.UnsentRead(NfcBridge.IsClassic(done.Tag), progress.LostError) is { } unsent) return DeviceProtocol.Failed(unsent);
			screen.Say("Sending the read.");
			var (key, uid, tech, missing) = await SendDump(call, done.Tag, done.Reading);
			return DeviceProtocol.NfcResult(key, uid, tech, missing);
		}
		finally { NfcBridge.Instance.EndCall(onTap); }
	}

	/// <summary>
	/// #8778: reads tag after tag until the person presses Done, with the screen kept on. Each tag
	/// is read with resume, as <see cref="NfcReadOne"/> reads it, its dump goes up, and its read is
	/// posted to <c>call-read</c>. Core's reply goes on the tally line, and its choice on the choice
	/// buttons; a choice that comes while another is open waits behind it (<see cref="StreamAsks"/>),
	/// and a press posts <c>call-answer</c>. A tag the call has sent is not read again
	/// (<see cref="StreamSeen"/>). A read that did not reach ScadBuddy, or reached it partial, is
	/// forgotten, so the next tap of that tag sends it. Done ends the call <c>{reads: n}</c>.
	/// </summary>
	static async Task<JsonObject> NfcStream(DeviceCall call, string? title)
	{
		var taps = Taps();
		Action<Tag> onTap = tag => taps.Writer.TryWrite(tag);
		var seen = new StreamSeen();
		var asks = new StreamAsks();
		var answers = new List<Task>();
		var reads = 0;
		// Whether a call-read post went out, and whether a tag was read at all (DeviceProtocol.StreamEnd).
		var posted = false;
		var tapped = false;
		// Done stops the wait for a tap. Both sources are declared before the screen, so they are
		// disposed only after the screen and its buttons are gone.
		using var pressed = new CancellationTokenSource();
		using var either = CancellationTokenSource.CreateLinkedTokenSource(call.Token, pressed.Token);
		await using var screen = await CallScreen.Show(title ?? "Read tags",
			"Tap each tag on the back of the phone, one at a time. Press Done when every tag is read.", call,
			() => pressed.Cancel());
		var progress = new CallProgress(call, screen);

		void Show(StreamAsk ask) => screen.Choose(ask.Question, ask.Options, option =>
		{
			lock (answers) answers.Add(Answer(ask, option));
		});

		async Task Answer(StreamAsk ask, int option)
		{
			try
			{
				var (status, _) = await call.Post(DeviceProtocol.CallAnswerPath(call.Request.Call), DeviceProtocol.AnswerBody(ask.ReadId, ask.Id, option));
				// Core ended the call (409), or the pairing (401): nothing more to show.
				if (status is 401 or 409) return;
				// Taken (core answers 204), or refused for good (a read that is not this call's): the
				// next choice shows. Another 2xx is not core's answer (a proxy's page), as a 5xx is not.
				if (status is 204 or (>= 400 and < 500))
				{
					if (asks.Answered() is { } next) Show(next);
					return;
				}
			}
			catch (Exception)
			{
				// No answer came, or the call ended: the choice shows again below.
			}
			screen.Say("The choice was not sent. Choose again.");
			Show(ask);
		}

		await MainThread.InvokeOnMainThreadAsync(() => { DeviceDisplay.Current.KeepScreenOn = true; });
		NfcBridge.Instance.StartCall(onTap);
		try
		{
			while (true)
			{
				Tag tag;
				try { tag = await taps.Reader.ReadAsync(either.Token); }
				catch (OperationCanceledException) { break; }
				var uid = Convert.ToHexString(tag.GetId() ?? []);
				if (uid.Length is < 8 or > 20)
				{
					screen.Say("That tag gave no UID. Tap another tag.");
					continue;
				}
				if (!seen.Take(uid))
				{
					screen.Say(DeviceProtocol.StreamAlreadyRead);
					continue;
				}
				tapped = true;
				progress.LostError = null;
				var reading = await Task.Run(() => NfcBridge.ReadTag(tag, progress));
				if (progress.LostError is not null)
				{
					// The screen says to tap it again; the next tap resumes the read.
					seen.Forget(uid);
					continue;
				}
				// After Done, the screen keeps saying the read ends.
				if (!pressed.IsCancellationRequested) screen.Say("Sending the read.");
				StreamReply? reply = null;
				var refused = false;
				try
				{
					var (key, readUid, tech, missing) = await SendDump(call, tag, reading);
					// From here core may keep the read, answered or not: the end is core's count (T6-1).
					posted = true;
					var (status, body) = await call.Post(DeviceProtocol.CallReadPath(call.Request.Call), DeviceProtocol.StreamRead(key, readUid, tech, missing));
					// The status and the counts only: never the dump's blocks.
					Android.Util.Log.Info("ScadBuddyNfc", $"stream read {readUid} status={status} missing={missing.Count}");
					if (status is >= 200 and < 300) reply = DeviceProtocol.ReplyOf(ParseOrNull(body));
					refused = status is >= 400 and < 500;
					// A partial read went up: the next tap of the tag reads the rest and sends again.
					if (missing.Count > 0) seen.Forget(uid);
				}
				catch (Exception error) when (!call.Token.IsCancellationRequested)
				{
					refused = error is UploadFailed { Status: >= 400 and < 500 };
					Android.Util.Log.Info("ScadBuddyNfc", $"stream read {uid} not sent: {error.GetType().Name}");
				}
				catch (Exception)
				{
					// The call stopped (Cancel, core's end, or the deadline) while the read went up.
					break;
				}
				if (reply is null)
				{
					// A 502 (core kept the read but not its meaning), a refusal, a page that is not
					// core's answer, or no answer: the next tap of the tag sends it again, and core
					// answers a read it already has as that read (plan Ruling T1-4). A 4xx says so, as
					// a new tap may not change it.
					seen.Forget(uid);
					if (!call.Token.IsCancellationRequested) screen.Say(refused ? DeviceProtocol.StreamRefused : DeviceProtocol.StreamNotSent);
					continue;
				}
				reads++;
				screen.Tally(reply.Say, reply.Detail);
				if (!pressed.IsCancellationRequested) screen.Say("Tap the next tag.");
				if (reply.Ask is { } ask && asks.Offer(ask)) Show(ask);
			}
			// A choice pressed just before Done reaches core before the call ends.
			Task[] pending;
			lock (answers) pending = answers.ToArray();
			try { await Task.WhenAll(pending).WaitAsync(TimeSpan.FromSeconds(10)); }
			catch (Exception) { }
			return DeviceProtocol.StreamEnd(call.CancelledByPerson, pressed.IsCancellationRequested, posted, tapped, call.Ended, reads);
		}
		finally
		{
			NfcBridge.Instance.EndCall(onTap);
			await MainThread.InvokeOnMainThreadAsync(() => { DeviceDisplay.Current.KeepScreenOn = false; });
		}
	}

	static JsonNode? ParseOrNull(string body)
	{
		try { return JsonNode.Parse(body); }
		catch (System.Text.Json.JsonException) { return null; }
	}

	/// <summary>
	/// Writes NDEF records to the next tag that is not MIFARE Classic: a Bambu tag is never written,
	/// so every MIFARE Classic tag is refused. It reads a backup first and uploads it, then writes,
	/// then reads back; the result names the read-back.
	/// </summary>
	static async Task<JsonObject> NfcWrite(DeviceCall call)
	{
		var records = DeviceProtocol.WriteRecords(call.Args, out var bad);
		if (records is null) return DeviceProtocol.Failed(bad!);
		NdefMessage message;
		try { message = new NdefMessage(NdefWire.Build(records, "en")); }
		catch (Exception error) { return DeviceProtocol.Failed($"bad_args: {error.Message}"); }
		var wanted = new JsonArray(message.GetRecords()!.Select(r => (JsonNode)NdefWire.Parse(r)).ToArray()).ToJsonString();
		var taps = Taps();
		Action<Tag> onTap = tag => taps.Writer.TryWrite(tag);
		// #8068: the person's answer to the screen's question about a tag's data. "Keep the tag"
		// stops the wait for a tap at once, so the call ends overwrite_not_confirmed. It is declared
		// before the screen, so it is disposed only after the screen and its buttons are gone.
		var consent = new OverwriteConsent();
		var backups = new WriteBackup();
		using var keep = CancellationTokenSource.CreateLinkedTokenSource(call.Token);
		await using var screen = await CallScreen.Show("Write a tag", "Tap the tag to write on the back of the phone. ScadBuddy never writes a Bambu spool's tag.", call);
		NfcBridge.Instance.StartCall(onTap);
		try
		{
			string? written = null;
			// What the last tap did, for the error at the deadline. A MIFARE Classic tap is refused
			// on the screen, and the call waits for another tag.
			var lastTap = DeviceProtocol.WriteTap.None;
			while (true)
			{
				Tag tag;
				try { tag = await taps.Reader.ReadAsync(keep.Token); }
				catch (OperationCanceledException)
				{
					if (consent.Kept && written is null) return DeviceProtocol.Failed(DeviceProtocol.OverwriteKept);
					if (call.CancelledByPerson) return DeviceProtocol.Failed("cancelled: the person stopped the write on the phone");
					return DeviceProtocol.Failed(DeviceProtocol.WriteTimedOut(DeviceProtocol.LastWriteTap(written is not null, consent.Waiting, consent.Confirmed, lastTap)));
				}
				if (NfcBridge.IsClassic(tag))
				{
					lastTap = DeviceProtocol.WriteTap.Classic;
					screen.Say("That is a MIFARE Classic tag, such as a Bambu spool's. ScadBuddy never writes one. Tap another tag.");
					continue;
				}
				var uid = Convert.ToHexString(tag.GetId() ?? []);
				var tech = NfcBridge.TechOf(tag);
				var quiet = new CallProgress(call, null);
				if (written is null && consent.Refuses(uid))
				{
					screen.Say("That is another tag. Tap the tag ScadBuddy asked about, or press Keep the tag.");
					continue;
				}
				if (written is null)
				{
					lastTap = DeviceProtocol.WriteTap.Lost;
					var before = await Task.Run(() => NfcBridge.ReadTag(tag, quiet));
					if (quiet.LostError is { } lost)
					{
						call.Event(DeviceProtocol.TagLost(0, lost));
						screen.Say("The tag moved before its backup was read. Tap it again.");
						continue;
					}
					var held = before["records"] as JsonArray ?? new JsonArray();
					var heldJson = held.ToJsonString();
					// #8068: a tag that holds data is written only after "Write over it" on this screen,
					// and then only at a later tap of that tag that still holds the same records. A tag that
					// reads as blank but holds other data outside an NDEF message is asked about too (#9566).
					var holds = DeviceProtocol.WriteGuard(held, wanted, TagMemory.HoldsRawData(before));
					// No write without its backup: an upload that fails ends the call. A later tap of the
					// same tag with the same records uses that backup again (#9585).
					string backup;
					DeviceProtocol.OverwriteStep step;
					try
					{
						(backup, step) = await backups.Tap(consent, uid, heldJson, holds,
							async () => (await SendDump(call, tag, before)).Key);
					}
					catch (OperationCanceledException) when (call.Token.IsCancellationRequested)
					{
						return DeviceProtocol.Failed(DeviceProtocol.WriteStopped(call.CancelledByPerson, call.Ended));
					}
					call.Event(DeviceProtocol.TagFound(uid, tech, 0, 0, backup));
					if (step == DeviceProtocol.OverwriteStep.Kept) return DeviceProtocol.Failed(DeviceProtocol.OverwriteKept);
					if (step == DeviceProtocol.OverwriteStep.OtherTag)
					{
						screen.Say("That is another tag. Tap the tag ScadBuddy asked about, or press Keep the tag.");
						continue;
					}
					// The tap asked about, and a tap before the answer, write nothing. At the deadline such a
					// last tap is Guarded, or Confirmed after "Write over it" (LastWriteTap).
					if (step is DeviceProtocol.OverwriteStep.Ask or DeviceProtocol.OverwriteStep.WaitForAnswer)
						lastTap = DeviceProtocol.WriteTap.Guarded;
					if (step == DeviceProtocol.OverwriteStep.Ask)
					{
						screen.Ask(DeviceProtocol.OverwriteAsk(holds), yes =>
						{
							consent.Answer(yes);
							if (!yes) keep.Cancel();
							else screen.Say(DeviceProtocol.OverwriteTapAgain);
						});
						continue;
					}
					// A tap before the answer: the question stays on the screen.
					if (step == DeviceProtocol.OverwriteStep.WaitForAnswer) continue;
					// A write needs time for its read-back: it does not start when too little is left.
					if (call.Request.Deadline - DateTimeOffset.UtcNow < WriteNeeds)
						return DeviceProtocol.Failed("timeout: too little time was left to write the tag and read it back");
					screen.Say("Backup kept. Writing.");
					// A blank tag is formatted, and this Tag still lists no Ndef: only the next tap reads it back.
					var formatted = !NfcBridge.HasNdef(tag);
					// The backup took time: a call ended meanwhile writes nothing.
					if (call.Token.IsCancellationRequested) return DeviceProtocol.Failed(DeviceProtocol.WriteStopped(call.CancelledByPerson, call.Ended));
					try { await Task.Run(() => NfcBridge.WriteNdef(tag, message)); }
					catch (NfcBridge.BridgeError error) { return DeviceProtocol.Failed($"refused: {error.Message}"); }
					catch (Exception error)
					{
						call.Event(DeviceProtocol.TagLost(0, $"write: {error.GetType().Name}"));
						screen.Say("The write did not finish. Tap the tag again.");
						continue;
					}
					written = uid;
					if (formatted)
					{
						screen.Say("Written. Tap the tag again to read it back.");
						continue;
					}
				}
				else if (uid != written)
				{
					screen.Say("That is another tag. Tap the tag that was written.");
					continue;
				}
				quiet.LostError = null;
				var after = await Task.Run(() => NfcBridge.ReadTag(tag, quiet));
				if (quiet.LostError is not null)
				{
					call.Event(DeviceProtocol.TagLost(0, $"read back: {quiet.LostError}"));
					screen.Say("Written. Tap the tag again to read it back.");
					continue;
				}
				if ((after["records"] as JsonArray ?? new JsonArray()).ToJsonString() != wanted)
					return DeviceProtocol.Failed("read_back_mismatch: the tag holds other records than were written");
				screen.Say("Written. Sending the read-back.");
				try
				{
					var (key, readUid, readTech, missing) = await SendDump(call, tag, after);
					return DeviceProtocol.NfcResult(key, readUid, readTech, missing);
				}
				catch (OperationCanceledException) when (call.Token.IsCancellationRequested)
				{
					return DeviceProtocol.Failed(DeviceProtocol.WrittenNotSent(call.CancelledByPerson, call.Ended));
				}
			}
		}
		finally { NfcBridge.Instance.EndCall(onTap); }
	}

	/// <summary>Uploads a reading as a tag_dump, with no key trailers, and answers its key and what it holds.</summary>
	static async Task<(string Key, string Uid, string Tech, List<int> Missing)> SendDump(DeviceCall call, Tag tag, JsonObject reading)
	{
		var uid = Convert.ToHexString(tag.GetId() ?? []);
		if (uid.Length is < 8 or > 20) throw new CallFailed("uid_unreadable: the tag gave no UID of 4 to 10 bytes");
		var tech = NfcBridge.TechOf(tag);
		var blocks = (reading["mifare"]?["blocks"] as JsonArray ?? new JsonArray())
			.Select(b => (b!["index"]!.GetValue<int>(), b["dataHex"]!.GetValue<string>())).ToList();
		var missing = NfcBridge.IsClassic(tag) ? DeviceProtocol.MissingBlocks(BlockCount(tag), blocks.Select(b => b.Item1)) : [];
		var dump = DeviceProtocol.Dump(uid, tech, blocks, reading["records"] as JsonArray ?? new JsonArray());
		var key = await call.Upload(DeviceProtocol.TagDump, Encoding.UTF8.GetBytes(dump), "application/json");
		return (key, uid, tech, missing);
	}

	static int BlockCount(Tag tag)
	{
		using var classic = MifareClassic.Get(tag);
		return classic?.BlockCount ?? 64;
	}

	/// <summary>A photo with the camera (<c>MediaPicker</c>), uploaded as one scan_image blob.</summary>
	static async Task<JsonObject> Photo(DeviceCall call, string title)
	{
		if (call.Args.Count != 0) return DeviceProtocol.Failed($"bad_args: {call.Method} takes no args");
		FileResult? photo;
		try
		{
			photo = await MainThread.InvokeOnMainThreadAsync(() => MediaPicker.Default.CapturePhotoAsync(new MediaPickerOptions { Title = title }));
		}
		catch (PermissionException) { return DeviceProtocol.Failed("no_camera: the app may not use the camera; allow it in Android's settings"); }
		catch (FeatureNotSupportedException) { return DeviceProtocol.Failed("no_camera: this phone has no camera the app can use"); }
		// The camera cannot be stopped from here: a photo taken after the deadline, or after core
		// ended the call, is not sent.
		if (call.Token.IsCancellationRequested) return DeviceProtocol.Failed("timeout: the photo came after the call's deadline");
		if (photo is null) return DeviceProtocol.Failed("cancelled: no photo was taken");
		await using var stream = await photo.OpenReadAsync();
		using var copy = new MemoryStream();
		var buffer = new byte[81920];
		int n;
		while ((n = await stream.ReadAsync(buffer)) > 0)
		{
			copy.Write(buffer, 0, n);
			if (copy.Length > DeviceProtocol.PhotoMax) return DeviceProtocol.Failed("too_large: the photo is larger than 12 MiB");
		}
		if (call.Token.IsCancellationRequested) return DeviceProtocol.Failed("timeout: the photo came after the call's deadline");
		var type = photo.ContentType ?? "image/jpeg";
		var key = await call.Upload(DeviceProtocol.ScanImage, copy.ToArray(), type);
		return DeviceProtocol.PhotoResult(key, type);
	}

	// The time an nfc.write needs before the deadline: the margin DeviceLink keeps, then the write and a read-back tap.
	static readonly TimeSpan WriteNeeds = TimeSpan.FromSeconds(20);

	// One tap waits at a time; taps while a read runs are dropped.
	static Channel<Tag> Taps() => Channel.CreateBounded<Tag>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropWrite });

	/// <summary>The read's progress as call events and as the screen's text. A null screen says nothing.</summary>
	sealed class CallProgress(DeviceCall call, CallScreen? screen) : ITagProgress
	{
		/// <summary>The last tag_lost's error, null while the read goes on or after it ended well.</summary>
		public string? LostError { get; set; }

		public bool Stopped => call.Token.IsCancellationRequested;

		public void Found(string uid, string tech, int blocks, int resumeFrom)
		{
			if (screen is null) return;
			call.Event(DeviceProtocol.TagFound(uid, tech, blocks, resumeFrom));
			screen.Say(resumeFrom > 0 ? $"Tag found again. Going on from {resumeFrom} of {blocks} blocks." : blocks > 0 ? $"Tag found: {blocks} blocks. Hold it still." : "Tag found.");
		}

		public void Read(int read, int of)
		{
			if (screen is null) return;
			call.Event(DeviceProtocol.TagProgress(read, of));
			screen.Say($"Read {read} of {of} blocks. Hold it still.");
		}

		public void Lost(int read, string error)
		{
			LostError = error;
			if (screen is null) return;
			call.Event(DeviceProtocol.TagLost(read, error));
			screen.Say($"The tag moved after {read} blocks. Tap it again to go on.");
		}
	}
}

/// <summary>A call that ends with this error.</summary>
sealed class CallFailed(string error) : Exception(error);

/// <summary>
/// The full-screen view of a running NFC call: what to do, how it goes, and Cancel. A stream read
/// (#8778) adds the tally line, the choice buttons and Done.
/// </summary>
sealed class CallScreen : IAsyncDisposable
{
	readonly CallPage page;

	CallScreen(CallPage page) => this.page = page;

	/// <summary>Shows the call's screen. With <paramref name="done"/>, it has a Done button that calls it once.</summary>
	public static Task<CallScreen> Show(string title, string text, DeviceCall call, Action? done = null) =>
		MainThread.InvokeOnMainThreadAsync(async () =>
		{
			var page = new CallPage(title, text, call.CancelByPerson, done);
			if (Application.Current?.Windows.FirstOrDefault()?.Page?.Navigation is { } navigation)
				await navigation.PushModalAsync(page, false);
			return new CallScreen(page);
		});

	public void Say(string text) => MainThread.BeginInvokeOnMainThread(() => page.Status.Text = text);

	/// <summary>
	/// #8068: shows <paramref name="question"/> with the buttons "Keep the tag" and "Write over it".
	/// The first press hides them and calls <paramref name="answer"/> once, on the UI thread.
	/// </summary>
	public void Ask(string question, Action<bool> answer) => MainThread.BeginInvokeOnMainThread(() => page.Ask(question, answer));

	/// <summary>#8778: shows a stream read's reply, core's tally, on the tally line, with its detail below.</summary>
	public void Tally(string text, string? detail) => MainThread.BeginInvokeOnMainThread(() => page.ShowTally(text, detail));

	/// <summary>
	/// #8778: shows <paramref name="question"/> with one button per option (at most four). The
	/// first press hides them and calls <paramref name="chosen"/> once with the option's index, on
	/// the UI thread.
	/// </summary>
	public void Choose(string question, IReadOnlyList<string> options, Action<int> chosen) =>
		MainThread.BeginInvokeOnMainThread(() => page.Choose(question, options, chosen));

	public async ValueTask DisposeAsync() =>
		await MainThread.InvokeOnMainThreadAsync(async () =>
		{
			if (page.Navigation.ModalStack.Contains(page)) await page.Navigation.PopModalAsync(false);
		});

	sealed class CallPage : ContentPage
	{
		readonly Action cancel;
		readonly Button keepTag = new() { Text = "Keep the tag", IsVisible = false };
		readonly Button writeOver = new() { Text = "Write over it", IsVisible = false };
		readonly Label tally = new() { FontSize = 26, FontAttributes = FontAttributes.Bold, HorizontalTextAlignment = TextAlignment.Center, IsVisible = false };
		readonly Label detail = new() { FontSize = 18, HorizontalTextAlignment = TextAlignment.Center, IsVisible = false };
		readonly Label question = new() { FontSize = 22, HorizontalTextAlignment = TextAlignment.Center, IsVisible = false };
		readonly Button[] choices = new Button[4];
		Action<bool>? answer;
		Action<int>? chosen;
		public Label Status { get; }

		public CallPage(string title, string text, Action cancel, Action? done)
		{
			this.cancel = cancel;
			Title = title;
			Status = new Label { Text = text, FontSize = 22, HorizontalTextAlignment = TextAlignment.Center };
			var stop = new Button { Text = "Cancel" };
			stop.Clicked += (_, _) => cancel();
			keepTag.Clicked += (_, _) => Answer(false);
			writeOver.Clicked += (_, _) => Answer(true);
			var layout = new VerticalStackLayout
			{
				Padding = new Thickness(24),
				Spacing = 24,
				VerticalOptions = LayoutOptions.Center,
				Children = { new Label { Text = title, FontSize = 28, HorizontalTextAlignment = TextAlignment.Center }, Status, tally, detail, question },
			};
			for (var i = 0; i < choices.Length; i++)
			{
				var option = i;
				choices[i] = new Button { IsVisible = false };
				choices[i].Clicked += (_, _) => Chosen(option);
				layout.Children.Add(choices[i]);
			}
			layout.Children.Add(keepTag);
			layout.Children.Add(writeOver);
			if (done is not null)
			{
				var finish = new Button { Text = "Done" };
				finish.Clicked += (_, _) =>
				{
					finish.IsEnabled = false;
					Status.Text = "Ending the read.";
					done();
				};
				layout.Children.Add(finish);
			}
			layout.Children.Add(stop);
			Content = new ScrollView { Content = layout };
		}

		public void ShowTally(string text, string? more)
		{
			tally.Text = text;
			tally.IsVisible = true;
			detail.Text = more ?? "";
			detail.IsVisible = more is not null;
		}

		public void Choose(string text, IReadOnlyList<string> options, Action<int> onChosen)
		{
			chosen = onChosen;
			question.Text = text;
			question.IsVisible = true;
			for (var i = 0; i < choices.Length; i++)
			{
				choices[i].Text = i < options.Count ? options[i] : "";
				choices[i].IsVisible = i < options.Count;
			}
		}

		void Chosen(int option)
		{
			var picked = chosen;
			chosen = null;
			question.IsVisible = false;
			foreach (var choice in choices) choice.IsVisible = false;
			picked?.Invoke(option);
		}

		public void Ask(string question, Action<bool> onAnswer)
		{
			answer = onAnswer;
			Status.Text = question;
			keepTag.IsVisible = true;
			writeOver.IsVisible = true;
		}

		void Answer(bool yes)
		{
			var answered = answer;
			answer = null;
			keepTag.IsVisible = false;
			writeOver.IsVisible = false;
			answered?.Invoke(yes);
		}

		protected override bool OnBackButtonPressed()
		{
			cancel();
			return true;
		}
	}
}
