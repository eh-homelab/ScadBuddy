using System.Net;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace ScadBuddy;

/// <summary>
/// The phone as a paired device (#8244, spec docs/superpowers/specs/2026-11-27-devices-design.md).
/// While the app is in front, or while <see cref="TaskService"/> holds it, it holds ScadBuddy's
/// realtime socket with its device token, subscribed to its own topic <c>device:&lt;id&gt;</c> and
/// to <c>tasks</c> (#8574), and posts a heartbeat every 30 s that says whether the app is in front.
/// A call comes as the bus event <c>device.call_requested</c>; <see cref="DeviceMethods"/> runs it,
/// and its events, uploads and result go back over HTTP with the same token. Core sends a call
/// only to a phone with the app in front: Android gives NFC to the app in front only. A
/// <c>task.changed</c> goes to <see cref="TaskInbox"/>.
/// </summary>
public sealed class DeviceLink
{
	public static DeviceLink Instance { get; } = new();

	const string StoreKey = "scadbuddy.device";
	static readonly TimeSpan HeartbeatEvery = TimeSpan.FromSeconds(30);
	// A call's method stops this long before core's deadline, so its upload and result get there in time.
	static readonly TimeSpan Margin = TimeSpan.FromSeconds(5);
	const int FrameMax = 64 << 10;
	static readonly TimeSpan MaxCall = TimeSpan.FromMilliseconds(int.MaxValue - 1);
	// RFC 6455 close code realtime.SignedOut: the pairing ended (revoked, or its token expired).
	const int SignedOut = 4401;

	static readonly HttpClient Http = NewClient(TimeSpan.FromSeconds(30));

	readonly object gate = new();
	Pairing? pairing;
	bool loaded;
	// The stored pairing's writes (a pairing, a renewal) one at a time, so a renewal that ends
	// after a new pairing never stores the old one's token over it.
	readonly SemaphoreSlim storing = new(1, 1);
	// When the last heartbeat core accepted was sent, in Preferences (no secret), so a process
	// Android started again knows its token went idle (DeviceProtocol.RenewOnOpen).
	const string LastBeatKey = "scadbuddy.device.last_beat";
	// The token got a 401 (or 4401) whose renewal did not finish (no answer, a rate limit, a
	// server error): the next Open renews first, no earlier than renewNotBefore, and one retry
	// is scheduled (retryPending) for then. A 401 meanwhile waits for that retry.
	bool renewOwed;
	// Whether a refused token (a 401 or a 4401) waits for the owed renewal. One Open started for
	// an idle token has none, so its refusal opens the link as the token is (RenewOrEnd).
	bool renewOwedRefused;
	DateTimeOffset renewNotBefore;
	bool retryPending;
	// The renewal that runs, the pairing it renews, and whether a refused token (a 401 or a
	// 4401) waits for it. Every 401 of that pairing waits for the same renewal.
	Task<(DeviceProtocol.RenewStep Step, TimeSpan Wait)>? renewing;
	Pairing? renewingFor;
	bool renewingRefused;
	// Whether the app is in front: core sends an NFC call only then (the heartbeat says so).
	bool front;
	// Whether TaskService holds the socket: with it, the socket and the heartbeat go on with the
	// app behind, so flow questions still notify (#8574, spec §6.3).
	bool held;
	// Cancelled to send the next heartbeat at once: the app came to the front or went behind.
	CancellationTokenSource nap = new();
	// The task list is read again this often on an open socket, so a missed event or a phone
	// turned back on for tasks is caught up.
	static readonly TimeSpan TasksEvery = TimeSpan.FromMinutes(5);
	CancellationTokenSource? link;
	RunningCall? running;
	// The open link's catch-up: a call that ends while a listed call waited starts it, so a listed call that waited runs next.
	Action? catchUpNow;
	// Whether a listed call waits for the running one: only then does the call's end read the list.
	bool listedWaiting;
	// The calls already run: a call is never run twice, even if its frame comes again, or both
	// its frame and the open-calls list bring it. The socket gives no replay (its subscribe takes
	// no "since", and a "check" tells only that a topic changed), so after each "subscribed" for
	// the device's topic (every connect and reconnect) and each "resync", the app reads
	// GET /api/v1/devices/calls/open and runs the calls it missed (#8263).
	readonly Queue<string> seen = new();

	/// <summary>The pairing, read from SecureStorage once.</summary>
	async Task<Pairing?> Current()
	{
		lock (gate) if (loaded) return pairing;
		Pairing? stored = null;
		try { stored = DeviceProtocol.FromStored(await SecureStorage.Default.GetAsync(StoreKey)); }
		catch (Exception)
		{
			// A key store that cannot decrypt (a restored backup) has no pairing.
			SecureStorage.Default.Remove(StoreKey);
		}
		lock (gate) { if (!loaded) { pairing = stored; loaded = true; } return pairing; }
	}

	/// <summary>Claims a pairing code and keeps the token. It throws with a message the person can read.</summary>
	public async Task<Pairing> Pair(Uri claim)
	{
		// A renewal key of its own for this pairing (#10853), so a claim that fails leaves the
		// old pairing's key alone. A Keystore that cannot make one pairs without it.
		var alias = DeviceProtocol.NewKeyAlias();
		var publicKey = await Task.Run(() => DeviceKey.Create(alias));
		Pairing paired;
		try
		{
			var body = DeviceProtocol.ClaimBody(DeviceInfo.Current.Name, $"{DeviceInfo.Current.Manufacturer} {DeviceInfo.Current.Model}", AppInfo.Current.VersionString, publicKey);
			using var content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
			using var answer = await Http.PostAsync(claim, content);
			var text = await answer.Content.ReadAsStringAsync();
			if (answer.StatusCode is HttpStatusCode.Gone or HttpStatusCode.Unauthorized)
				throw new InvalidOperationException("That pairing code was used already, or it expired. Make a new one on ScadBuddy's Devices page.");
			if (!answer.IsSuccessStatusCode) throw new InvalidOperationException($"ScadBuddy answered {(int)answer.StatusCode}.");
			paired = DeviceProtocol.PairingOf(text, claim, publicKey is null ? null : alias) ?? throw new InvalidOperationException("ScadBuddy's answer was not a pairing.");
		}
		catch (Exception)
		{
			DeviceKey.Delete(alias);
			throw;
		}
		// Core kept no key (a core before #10853): the phone pairs as before, and cannot renew.
		if (paired.KeyAlias is null) DeviceKey.Delete(alias);
		var old = await Current();
		Close();
		// A call of the old pairing stops, so the new one's calls are not busy.
		lock (gate) running?.End();
		// The phone keeps one pairing: a new one replaces the old, which expires after its idle hour.
		await storing.WaitAsync();
		try
		{
			await SecureStorage.Default.SetAsync(StoreKey, DeviceProtocol.Stored(paired));
			lock (gate) { pairing = paired; loaded = true; renewOwed = false; renewOwedRefused = false; }
		}
		catch (Exception)
		{
			// Not stored: no pairing names the new key.
			DeviceKey.Delete(paired.KeyAlias);
			throw;
		}
		finally { storing.Release(); }
		Beat();
		if (old?.KeyAlias is { } previous && previous != paired.KeyAlias) DeviceKey.Delete(previous);
		// The old pairing's tasks are another owner's, maybe.
		TaskInbox.Instance.Clear();
		_ = PrintNotifications.Clear();
		_ = Open();
		TaskService.Start(Android.App.Application.Context);
		return paired;
	}

	/// <summary>The app came to the front: open the socket and start the heartbeat, which says the app is in front.</summary>
	public void Resume()
	{
		lock (gate) front = true;
		Wake();
		_ = Open();
	}

	/// <summary>
	/// The app went to the back. Without <see cref="TaskService"/> the socket and the heartbeat
	/// stop; with it they go on, and the heartbeat says the app is behind, so core sends no NFC
	/// call. A running call goes on (a photo pauses the app).
	/// </summary>
	public void Pause()
	{
		bool keep;
		lock (gate) { front = false; keep = held; }
		if (keep) Wake();
		else Close();
	}

	/// <summary>TaskService started (true) or stopped (false): it keeps the socket with the app behind.</summary>
	public void Hold(bool on)
	{
		bool close;
		lock (gate) { held = on; close = !on && !front; }
		if (close) Close();
		else _ = Open();
	}

	/// <summary>Whether the phone is paired.</summary>
	public async Task<bool> Paired() => await Current() is not null;

	/// <summary>The pairing the task routes use, or null.</summary>
	internal Task<Pairing?> PairingNow() => Current();

	void Wake()
	{
		CancellationTokenSource old;
		lock (gate) { old = nap; nap = new CancellationTokenSource(); }
		old.Cancel();
	}

	async Task Open()
	{
		var p = await Current();
		if (p is null) return;
		if (p.HardCapAt <= DateTimeOffset.UtcNow)
		{
			Forget(p, "This phone's pairing reached its end date. Pair it again from ScadBuddy's Devices page.");
			return;
		}
		bool owed, owedRefused;
		DateTimeOffset notBefore;
		lock (gate)
		{
			if (!front && !held || link is not null || pairing != p) return;
			owed = renewOwed;
			owedRefused = renewOwedRefused;
			notBefore = renewNotBefore;
		}
		// A token that went idle while Android had stopped the app is renewed before the link
		// opens. The renewal opens the link with the new token, or ends or keeps the pairing.
		if (DeviceProtocol.RenewOnOpen(p, owed, LastBeat(), DateTimeOffset.UtcNow))
		{
			// An owed renewal that core asked to wait for (a 429's Retry-After) waits for its retry.
			if (owed && DateTimeOffset.UtcNow < notBefore) return;
			await RenewOrEnd(p, refused: owed && owedRefused);
			return;
		}
		OpenLink(p);
	}

	/// <summary>Opens the heartbeat and the socket with <paramref name="p"/>'s token, as it is.</summary>
	void OpenLink(Pairing p)
	{
		CancellationTokenSource cts;
		lock (gate)
		{
			if (!front && !held || link is not null || pairing != p) return;
			link = cts = new CancellationTokenSource();
		}
		_ = Heartbeat(p, cts.Token);
		_ = Socket(p, cts.Token);
	}

	void Close()
	{
		CancellationTokenSource? cts;
		lock (gate) { cts = link; link = null; }
		// Not disposed: the heartbeat and the socket may still read its token as they end.
		cts?.Cancel();
	}

	async Task Heartbeat(Pairing p, CancellationToken stop)
	{
		// When the last accepted beat was sent (Environment.TickCount64), if it was a foreground
		// one; null before the first, or after a beat behind (DeviceProtocol.CatchUpAfterBeat).
		long? lastFront = null;
		while (!stop.IsCancellationRequested)
		{
			CancellationToken woken;
			bool inFront;
			lock (gate) { woken = nap.Token; inFront = front; }
			var sent = Environment.TickCount64;
			try
			{
				using var answer = await SendFirstAnswered(p, HttpMethod.Post, "/api/v1/devices/heartbeat",
					() => new StringContent(DeviceProtocol.Heartbeat(inFront), Encoding.UTF8, "application/json"), stop);
				if (answer.StatusCode == HttpStatusCode.Unauthorized)
				{
					Ended(p, null);
					return;
				}
				// Core lists open calls only to a device in front: the beat that puts it in front
				// reads them, as a subscribed read may have come first and found none (#8624).
				// With no catchUpNow yet (Socket has not started), no subscribed came yet either:
				// its read comes after this beat, so the order of Open's two starts does not matter.
				// A beat that failed or was refused moves nothing, so after the network dropped
				// for a minute or more, the next accepted beat reads too.
				var sinceLastFront = lastFront is { } at ? TimeSpan.FromMilliseconds(sent - at) : (TimeSpan?)null;
				if (DeviceProtocol.CatchUpAfterBeat(sinceLastFront, inFront, (int)answer.StatusCode))
				{
					Action? now;
					lock (gate) now = catchUpNow;
					now?.Invoke();
				}
				if (answer.IsSuccessStatusCode)
				{
					lastFront = inFront ? sent : null;
					Beat();
					// Not awaited: a slow read of the printers holds up no beat.
					_ = PrintNotifications.Read(p, stop);
				}
			}
			catch (Exception) when (!stop.IsCancellationRequested)
			{
				// Offline for now: the next beat tries again.
			}
			catch (OperationCanceledException) { return; }
			// The app came to the front or went behind: the next beat goes at once.
			using var either = CancellationTokenSource.CreateLinkedTokenSource(stop, woken);
			try { await Task.Delay(HeartbeatEvery, either.Token); }
			catch (OperationCanceledException) when (!stop.IsCancellationRequested) { }
			catch (OperationCanceledException) { return; }
		}
	}

	async Task Socket(Pairing p, CancellationToken stop)
	{
		// One per link: a read of the open calls left running by a dropped socket still frees it.
		var catchUp = new CatchUpGate();
		// A call that ends while a listed call waited reads the list again, so the listed calls run one after another.
		Action again = () => CatchUp(p, catchUp, stop);
		lock (gate) catchUpNow = again;
		try { await Dial(p, catchUp, stop); }
		finally { lock (gate) if (catchUpNow == again) catchUpNow = null; }
	}

	// The origin the socket last opened on, or a request last got an answer at (#8709): the
	// requests use it (DeviceProtocol.OriginFor), so a phone away from home sends them to the
	// away origin. It moves only on an open or an answer: once the away origin answered, a phone
	// back home sends its requests there until its socket opens at home again.
	static volatile string? reached;

	// How long a dial, or a request's connect, waits at the paired origin when the away origin
	// follows it: away from home, a LAN address that does not answer can hold a connect for the
	// system's TCP timeout. A request bounds its connect only (HomeHttp), so a slow answer at home
	// is still an answer and does not move the requests to the away origin (#11077).
	static readonly TimeSpan HomeWait = TimeSpan.FromSeconds(10);

	// The client of a request at an origin the away origin follows: Http's timeout, with the
	// connect bounded at HomeWait.
	static readonly HttpClient HomeHttp = new(new Traced(new Xamarin.Android.Net.AndroidMessageHandler { ConnectTimeout = HomeWait }))
	{
		Timeout = Http.Timeout,
	};

	async Task Dial(Pairing p, CatchUpGate catchUp, CancellationToken stop)
	{
		var wait = TimeSpan.Zero;
		// Each round starts at the paired origin, so the home network is tried first.
		var origin = p.Origin;
		while (!stop.IsCancellationRequested)
		{
			using var ws = new ClientWebSocket();
			ws.Options.SetRequestHeader("Authorization", "Bearer " + p.Token);
			ws.Options.CollectHttpResponseDetails = true;
			DateTime? opened = null;
			try
			{
				using (var connect = CancellationTokenSource.CreateLinkedTokenSource(stop))
				{
					if (DeviceProtocol.NextOrigin(p, origin, answered: false) is not null) connect.CancelAfter(HomeWait);
					await ws.ConnectAsync(DeviceProtocol.SocketOf(origin), connect.Token);
				}
				opened = DateTime.UtcNow;
				reached = origin;
				await SendText(ws, DeviceProtocol.Subscribe(p.DeviceId), stop);
				// The tasks on their own frame: core refuses them alone while this phone may not
				// answer tasks. Then the list is read, so a task opened while the socket was down
				// is not missed, and none notifies twice (TaskInbox).
				await SendText(ws, DeviceProtocol.SubscribeTasks, stop);
				ReloadTasks("connect");
				await Listen(ws, p, catchUp, stop);
				if (ws.CloseStatus is (WebSocketCloseStatus)SignedOut)
				{
					Ended(p, null);
					return;
				}
			}
			catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
			catch (Exception) when (ws.HttpStatusCode == HttpStatusCode.Unauthorized)
			{
				Ended(p, null);
				return;
			}
			catch (Exception error)
			{
				Android.Util.Log.Info(TaskInbox.LogTag, $"socket ended error={error.GetType().Name}");
				// No HTTP answer at the paired origin: the away origin is dialled at once.
				if (opened is null && DeviceProtocol.NextOrigin(p, origin, ws.HttpStatusCode != 0) is { } next)
				{
					origin = next;
					continue;
				}
			}
			finally
			{
				if (ws.State == WebSocketState.Open)
					try { await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None); } catch (Exception) { }
			}
			if (stop.IsCancellationRequested) return;
			origin = p.Origin;
			// A socket that failed partway (a frame too large) counts its open time too.
			wait = DeviceProtocol.RedialWait(wait, opened is { } at ? DateTime.UtcNow - at : TimeSpan.Zero);
			try { await Task.Delay(wait, stop); } catch (OperationCanceledException) { return; }
		}
	}

	async Task Listen(ClientWebSocket ws, Pairing p, CatchUpGate catchUp, CancellationToken stop)
	{
		var buffer = new byte[8 << 10];
		using var text = new MemoryStream();
		var tasksRead = DateTime.UtcNow;
		while (ws.State == WebSocketState.Open && !stop.IsCancellationRequested)
		{
			// Core pings every 25 s, so this runs on an idle socket too. The subscribe goes again:
			// a phone turned back on for tasks follows them without a new socket.
			if (DateTime.UtcNow - tasksRead >= TasksEvery)
			{
				tasksRead = DateTime.UtcNow;
				await SendText(ws, DeviceProtocol.SubscribeTasks, stop);
				ReloadTasks("tick");
			}
			var got = await ws.ReceiveAsync(buffer, stop);
			if (got.MessageType == WebSocketMessageType.Close) return;
			text.Write(buffer, 0, got.Count);
			if (text.Length > FrameMax) throw new InvalidDataException("A realtime frame is too large.");
			if (!got.EndOfMessage) continue;
			var frame = DeviceProtocol.Parse(Encoding.UTF8.GetString(text.GetBuffer(), 0, (int)text.Length), p.DeviceId);
			text.SetLength(0);
			switch (frame)
			{
				case PingFrame:
					await SendText(ws, DeviceProtocol.Pong, stop);
					break;
				case CallRequest call:
					Dispatch(p, call);
					break;
				case CallEnded ended:
					lock (gate) if (running?.Call.Call == ended.Call) running.End();
					break;
				case TaskChange change:
					_ = TaskInbox.Instance.OnChange(change.TaskId, change.State);
					break;
				case SubscribedFrame:
					// The socket hears the device's calls from now on: read the ones sent before.
					CatchUp(p, catchUp, stop);
					break;
				case ResyncFrame:
					// Events were lost: the calls and the task list are read again.
					CatchUp(p, catchUp, stop);
					ReloadTasks("resync");
					break;
			}
		}
	}

	/// <summary>Reads the open calls, unless a read runs: that one then reads once more.</summary>
	void CatchUp(Pairing p, CatchUpGate gate, CancellationToken stop)
	{
		if (gate.Request()) _ = CatchUpRun(p, gate, stop);
	}

	async Task CatchUpRun(Pairing p, CatchUpGate gate, CancellationToken stop)
	{
		do
		{
			try { await ReadOpenCalls(p, stop); }
			catch (Exception) { /* Stopped, or an error: the gate is freed below either way. */ }
		}
		while (gate.Next() && !stop.IsCancellationRequested);
	}

	/// <summary>
	/// GET /api/v1/devices/calls/open, tried again with backoff on a transient failure, and runs
	/// each call it lists, oldest first, through <see cref="Dispatch"/>: a call already seen does
	/// not run again. A 401 ends the pairing, as on the socket.
	/// </summary>
	async Task ReadOpenCalls(Pairing p, CancellationToken stop)
	{
		for (var attempt = 0; !stop.IsCancellationRequested; attempt++)
		{
			int? status = null;
			List<CallRequest>? calls = null;
			try
			{
				using var request = Request(p, HttpMethod.Get, DeviceProtocol.OpenCallsPath);
				using var answer = await Http.SendAsync(request, stop);
				status = (int)answer.StatusCode;
				if (answer.IsSuccessStatusCode)
					calls = DeviceProtocol.OpenCallsOf(await answer.Content.ReadAsStringAsync(stop), p.DeviceId);
			}
			catch (Exception) when (!stop.IsCancellationRequested)
			{
				// Offline, a timeout, or a body cut short: tried again.
				status = null;
				calls = null;
			}
			switch (DeviceProtocol.CatchUpStepOf(status, calls is not null, attempt))
			{
				case DeviceProtocol.CatchUpStep.Use:
					foreach (var call in calls!) Dispatch(p, call, listed: true);
					return;
				case DeviceProtocol.CatchUpStep.Ended:
					Ended(p, null);
					return;
				case DeviceProtocol.CatchUpStep.GiveUp:
					return;
			}
			await Task.Delay(DeviceProtocol.CatchUpWait(attempt), stop);
		}
	}

	static Task SendText(ClientWebSocket ws, string text, CancellationToken stop) =>
		ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, stop);

	/// <summary>
	/// Runs a call, one at a time: a call from the socket that comes while another runs ends with
	/// <c>busy</c>. A call from the open-calls list (<paramref name="listed"/>) waits instead: it
	/// is not marked seen, and the list is read again when the running call ends.
	/// </summary>
	void Dispatch(Pairing p, CallRequest call, bool listed = false)
	{
		RunningCall? started = null;
		lock (gate)
		{
			if (seen.Contains(call.Call)) return;
			if (listed && running is not null)
			{
				listedWaiting = true;
				return;
			}
			seen.Enqueue(call.Call);
			if (seen.Count > 64) seen.Dequeue();
			if (running is null)
			{
				// The call's context is made here, under the lock, so an end that comes at once
				// (core's call_done, a new pairing) always reaches it.
				var cancel = new CancellationTokenSource();
				running = started = new RunningCall(call, cancel, new DeviceCall(this, p, call, cancel.Token));
			}
		}
		if (started is null)
		{
			_ = Finish(p, call, DeviceProtocol.Failed("busy: another call is running on this phone"));
			return;
		}
		_ = Run(p, started);
	}

	async Task Run(Pairing p, RunningCall run)
	{
		var call = run.Call;
		using var span = Telemetry.Source.StartActivity("device.call");
		span?.SetTag("device.method", call.Method);
		var until = call.Deadline - Margin - DateTimeOffset.UtcNow;
		// CancelAfter takes at most int.MaxValue ms (about 24 days); core's deadlines are at most `StreamMaxTimeout` (tools/go/core/internal/devices/areas.go).
		run.Cancel.CancelAfter(until <= TimeSpan.Zero ? TimeSpan.Zero : until > MaxCall ? MaxCall : until);
		var context = run.Context;
		JsonObject result;
		try { result = await DeviceMethods.Run(context); }
		catch (Exception error) when (error is CallFailed or UploadFailed) { result = DeviceProtocol.Failed(error.Message); }
		// An upload stopped by a Cancel, by core, or by a new pairing.
		catch (OperationCanceledException) when (context.Token.IsCancellationRequested)
		{
			result = DeviceProtocol.Failed(DeviceProtocol.CallStopped(context.CancelledByPerson, context.Ended));
		}
		catch (Exception error) { result = DeviceProtocol.Failed($"failed: {error.GetType().Name}"); }
		await context.Flush();
		var outcome = result["outcome"]?.GetValue<string>() ?? "error";
		span?.SetTag("device.outcome", outcome);
		if (result["error"]?.GetValue<string>() is { } failure)
		{
			// The error's code only: an exception's text could name a tag.
			span?.SetTag("device.error", DeviceProtocol.CodeOf(failure));
			span?.SetStatus(System.Diagnostics.ActivityStatusCode.Error, DeviceProtocol.CodeOf(failure));
		}
		var sent = await Finish(p, call, result);
		span?.SetTag("device.result_sent", sent);
		Action? next;
		lock (gate)
		{
			if (running == run) running = null;
			next = listedWaiting ? catchUpNow : null;
			listedWaiting = false;
		}
		run.Cancel.Dispose();
		// A listed call that waited for this one runs now.
		next?.Invoke();
	}

	/// <summary>Posts a call's result. It says whether core took it.</summary>
	async Task<bool> Finish(Pairing p, CallRequest call, JsonObject result)
	{
		try
		{
			p = Fresh(p);
			using var request = Request(p, HttpMethod.Post, $"/api/v1/devices/calls/{call.Call}/result");
			request.Content = new StringContent(result.ToJsonString(), Encoding.UTF8, "application/json");
			using var answer = await Http.SendAsync(request);
			if (answer.StatusCode == HttpStatusCode.Unauthorized) Ended(p, null);
			return answer.IsSuccessStatusCode;
		}
		catch (Exception) { return false; }
	}

	/// <summary>
	/// Starts a reload of the task list and does not wait for it. A throw before the reload's own
	/// task exists (its type's initialiser) is logged, not lost in the discarded task (#9077).
	/// </summary>
	static void ReloadTasks(string why)
	{
		try { _ = TaskInbox.Instance.Reload(why); }
		catch (Exception error)
		{
			Android.Util.Log.Warn(TaskInbox.LogTag, $"reload trigger={why} outcome=not_started error={error.GetType().Name}");
		}
	}

	internal static HttpRequestMessage Request(Pairing p, HttpMethod method, string path) =>
		RequestAt(p, DeviceProtocol.OriginFor(p, reached), method, path);

	static HttpRequestMessage RequestAt(Pairing p, string origin, HttpMethod method, string path)
	{
		var request = new HttpRequestMessage(method, new Uri(new Uri(origin), path));
		request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", p.Token);
		request.Options.Set(Traced.Route, DeviceProtocol.RouteOf(path));
		return request;
	}

	/// <summary>
	/// Sends a request at each origin of <see cref="DeviceProtocol.RequestOrigins"/> in turn until
	/// one gives an HTTP answer, and moves <see cref="reached"/> there (#8709). The last origin's
	/// failure is thrown.
	/// </summary>
	static async Task<HttpResponseMessage> SendFirstAnswered(
		Pairing p, HttpMethod method, string path, Func<HttpContent?> content, CancellationToken stop)
	{
		var origins = DeviceProtocol.RequestOrigins(p, reached, path);
		for (var i = 0; ; i++)
		{
			var last = i == origins.Count - 1;
			using var request = RequestAt(p, origins[i], method, path);
			request.Content = content();
			try
			{
				var answer = await (last ? Http : HomeHttp).SendAsync(request, HttpCompletionOption.ResponseContentRead, stop);
				reached = origins[i];
				return answer;
			}
			catch (Exception) when (!last && !stop.IsCancellationRequested)
			{
				// No HTTP answer at the paired origin: the away origin is tried at once.
			}
		}
	}

	/// <summary>An HttpClient whose every request is a client span (<see cref="Traced"/>).</summary>
	internal static HttpClient NewClient(TimeSpan timeout) => new(new Traced()) { Timeout = timeout };

	internal static HttpClient Client => Http;

	/// <summary>
	/// The token was refused (401, or close code 4401). A pairing with a renewal key renews it
	/// first (#10853), and ends only when core will not renew it; one without a key ends.
	/// </summary>
	internal void Ended(Pairing p, string? why)
	{
		if (p.KeyAlias is null)
		{
			Forget(p, why);
			return;
		}
		// A renewal that could not finish has its retry scheduled: a late 401 of a request that
		// was already out waits for it.
		lock (gate)
		{
			if (pairing == p && renewOwed)
			{
				renewOwedRefused = true;
				return;
			}
		}
		_ = RenewOrEnd(p, refused: true);
	}

	/// <summary>The pairing now when it is <paramref name="p"/> renewed, else <paramref name="p"/> (DeviceProtocol.Fresh).</summary>
	internal Pairing Fresh(Pairing p)
	{
		lock (gate) return DeviceProtocol.Fresh(p, pairing);
	}

	/// <summary>
	/// Renews <paramref name="p"/>'s token, one renewal at a time: every 401 of the pairing waits
	/// for the same one. Renewed, the link opens again with the new token. Refused, the pairing
	/// ends when a refused token (<paramref name="refused"/>, a 401 or a 4401) waits for the
	/// renewal; a renewal <see cref="Open"/> started for an idle token opens the link with the
	/// token as it is, and its first 401 renews again. Not finished (no answer, a rate limit, a
	/// server error), the pairing stays, and one retry is scheduled after the step's wait
	/// (DeviceProtocol.RenewWait); the next <see cref="Open"/> renews first.
	/// </summary>
	async Task RenewOrEnd(Pairing p, bool refused)
	{
		Task<(DeviceProtocol.RenewStep Step, TimeSpan Wait)> run;
		lock (gate)
		{
			if (pairing != p) return;
			if (renewing is null || renewingFor != p)
			{
				renewingFor = p;
				renewingRefused = false;
				renewing = Task.Run(() => Renew(p));
			}
			renewingRefused |= refused;
			run = renewing;
		}
		(DeviceProtocol.RenewStep Step, TimeSpan Wait) outcome;
		try { outcome = await run; }
		catch (Exception error)
		{
			Android.Util.Log.Warn(TaskInbox.LogTag, $"device.renew outcome=failed error={error.GetType().Name}");
			outcome = (DeviceProtocol.RenewStep.Later, DeviceProtocol.RenewRetry);
		}
		bool first, wasRefused;
		lock (gate)
		{
			first = renewing == run;
			wasRefused = renewingRefused;
			if (first) { renewing = null; renewingFor = null; renewingRefused = false; }
		}
		if (!first) return;
		switch (outcome.Step)
		{
			case DeviceProtocol.RenewStep.Use:
				return;
			case DeviceProtocol.RenewStep.Refused:
				// The owed state ends with this answer: a 401 that Ended held back while the
				// renewal ran ends the pairing, and the next 401 after OpenLink renews afresh.
				bool owedRefused;
				lock (gate)
				{
					if (pairing != p) return;
					owedRefused = renewOwedRefused;
					renewOwed = false;
					renewOwedRefused = false;
				}
				if (DeviceProtocol.RefusalEnds(wasRefused, owedRefused)) Forget(p, null);
				else OpenLink(p);
				return;
			default:
				bool schedule;
				lock (gate)
				{
					if (pairing != p) return;
					renewOwedRefused = DeviceProtocol.OwedRefused(renewOwed, renewOwedRefused, wasRefused);
					renewOwed = true;
					renewNotBefore = DateTimeOffset.UtcNow + outcome.Wait;
					schedule = !retryPending;
					retryPending = true;
				}
				Close();
				if (schedule) _ = RetryRenewal(outcome.Wait);
				return;
		}
	}

	/// <summary>The one scheduled retry of a renewal that could not finish.</summary>
	async Task RetryRenewal(TimeSpan wait)
	{
		while (true)
		{
			await Task.Delay(wait);
			lock (gate)
			{
				// A later 429 may have moved the time on.
				var left = renewNotBefore - DateTimeOffset.UtcNow;
				if (left <= TimeSpan.Zero) { retryPending = false; break; }
				wait = left;
			}
		}
		await Open();
	}

	/// <summary>
	/// One renewal: a challenge asked with the pairing's token, signed with its Keystore key, and
	/// sent back for a new token, which it stores (<see cref="Keep"/>). A spent or expired
	/// challenge is asked for again once (DeviceProtocol.RenewStepOf).
	/// </summary>
	async Task<(DeviceProtocol.RenewStep Step, TimeSpan Wait)> Renew(Pairing p)
	{
		using var span = Telemetry.Source.StartActivity("device.renew");
		var outcome = await RenewSteps(p);
		span?.SetTag("device.renew_step", outcome.Step.ToString());
		Android.Util.Log.Info(TaskInbox.LogTag, $"device.renew step={outcome.Step}");
		return outcome;
	}

	async Task<(DeviceProtocol.RenewStep Step, TimeSpan Wait)> RenewSteps(Pairing p)
	{
		var retry = DeviceProtocol.RenewRetry;
		if (p.KeyAlias is not { } alias || p.HardCapAt <= DateTimeOffset.UtcNow) return (DeviceProtocol.RenewStep.Refused, retry);
		for (var retried = false; ; retried = true)
		{
			var (status, text, retryAfter) = await Post(p, DeviceProtocol.RenewalChallengePath, null);
			var challenge = text is null ? null : DeviceProtocol.ChallengeOf(text);
			var step = DeviceProtocol.RenewStepOf(status, challenge is not null, retried);
			if (step == DeviceProtocol.RenewStep.Retry) continue;
			if (step != DeviceProtocol.RenewStep.Use) return (step, DeviceProtocol.RenewWait(status, retryAfter));
			byte[]? signature;
			try { signature = DeviceKey.Sign(alias, DeviceProtocol.RenewalMessage(p.DeviceId, challenge!)); }
			catch (Exception error)
			{
				// A Keystore that failed this once may sign at the next try.
				Android.Util.Log.Warn(TaskInbox.LogTag, $"device.renew sign=failed error={error.GetType().Name}");
				return (DeviceProtocol.RenewStep.Later, retry);
			}
			// The Keystore has no key under the alias (a cleared credential store): this pairing cannot renew.
			if (signature is null) return (DeviceProtocol.RenewStep.Refused, retry);
			(status, text, retryAfter) = await Post(p, DeviceProtocol.RenewalPath, DeviceProtocol.RenewalBody(challenge!, signature));
			var renewed = text is null ? null : DeviceProtocol.RenewedOf(text, p);
			step = DeviceProtocol.RenewStepOf(status, renewed is not null, retried);
			if (step == DeviceProtocol.RenewStep.Retry) continue;
			if (step != DeviceProtocol.RenewStep.Use) return (step, DeviceProtocol.RenewWait(status, retryAfter));
			// A pairing that changed meanwhile (a new pairing, a forget) keeps what it has.
			if (!await Keep(p, renewed!)) return (DeviceProtocol.RenewStep.Refused, retry);
			Close();
			_ = Open();
			return (DeviceProtocol.RenewStep.Use, retry);
		}
	}

	/// <summary>A renewal request's status, body and Retry-After, or nulls when no answer came.</summary>
	static async Task<(int? Status, string? Body, TimeSpan? RetryAfter)> Post(Pairing p, string path, string? body)
	{
		try
		{
			using var answer = await SendFirstAnswered(p, HttpMethod.Post, path,
				() => body is null ? null : new StringContent(body, Encoding.UTF8, "application/json"), CancellationToken.None);
			return ((int)answer.StatusCode, await answer.Content.ReadAsStringAsync(), answer.Headers.RetryAfter?.Delta);
		}
		catch (Exception) { return (null, null, null); }
	}

	/// <summary>
	/// Stores the renewed pairing in place of <paramref name="old"/>, unless the pairing changed
	/// meanwhile. It says whether the renewed one is the pairing now.
	/// </summary>
	async Task<bool> Keep(Pairing old, Pairing renewed)
	{
		await storing.WaitAsync();
		try
		{
			lock (gate) if (pairing != old) return false;
			await SecureStorage.Default.SetAsync(StoreKey, DeviceProtocol.Stored(renewed));
			bool kept;
			lock (gate)
			{
				kept = pairing == old;
				if (kept)
				{
					pairing = renewed;
					renewOwed = false; renewOwedRefused = false;
				}
			}
			if (kept)
			{
				Beat();
				return true;
			}
			// Forgotten while the token was stored: the stored pairing goes too.
			SecureStorage.Default.Remove(StoreKey);
			return false;
		}
		finally { storing.Release(); }
	}

	/// <summary>Records that core accepted the token now (a heartbeat, a claim, a renewal).</summary>
	static void Beat() => Preferences.Default.Set(LastBeatKey, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

	/// <summary>When core last accepted the token, or null when no time is on record.</summary>
	static DateTimeOffset? LastBeat()
	{
		var at = Preferences.Default.Get(LastBeatKey, 0L);
		return at > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(at) : null;
	}

	/// <summary>The pairing ended: forget the token and the key, and tell the person.</summary>
	void Forget(Pairing p, string? why)
	{
		lock (gate)
		{
			if (pairing != p) return;
			pairing = null;
			renewOwed = false; renewOwedRefused = false;
		}
		Close();
		SecureStorage.Default.Remove(StoreKey);
		Preferences.Default.Remove(LastBeatKey);
		DeviceKey.Delete(p.KeyAlias);
		// No pairing, no questions: the list empties, its notifications go, and so does the service.
		TaskInbox.Instance.Clear();
		_ = PrintNotifications.Clear();
		TaskService.Stop(Android.App.Application.Context);
		NfcBridge.Notify(why ?? "This phone's pairing with ScadBuddy ended. Pair it again from ScadBuddy's Devices page.");
	}

	sealed class RunningCall(CallRequest call, CancellationTokenSource cancel, DeviceCall context)
	{
		public CallRequest Call { get; } = call;
		public CancellationTokenSource Cancel { get; } = cancel;
		public DeviceCall Context { get; } = context;

		/// <summary>Core ended the call, or a new pairing replaced its own: stop it, uploads too.</summary>
		public void End() => Context.End();
	}
}

/// <summary>
/// One running call as <see cref="DeviceMethods"/> sees it: its args, a token that fires before
/// its deadline (or when core ends it, or the person cancels it), its events in order, and its uploads.
/// </summary>
public sealed class DeviceCall
{
	readonly DeviceLink link;
	readonly Pairing pairing;
	readonly Channel<JsonObject> events = Channel.CreateUnbounded<JsonObject>(new UnboundedChannelOptions { SingleReader = true });
	readonly Task pump;
	readonly CancellationTokenSource cancel;
	static readonly HttpClient Uploads = DeviceLink.NewClient(Timeout.InfiniteTimeSpan);
	readonly CancellationTokenSource ended = new();

	internal DeviceCall(DeviceLink link, Pairing pairing, CallRequest call, CancellationToken token)
	{
		this.link = link;
		this.pairing = pairing;
		Request = call;
		cancel = CancellationTokenSource.CreateLinkedTokenSource(token);
		pump = Pump();
	}

	public CallRequest Request { get; }
	public string Method => Request.Method;
	public JsonObject Args => Request.Args;
	public CancellationToken Token => cancel.Token;
	/// <summary>Whether the person stopped the call on the phone.</summary>
	public bool CancelledByPerson { get; private set; }

	public void CancelByPerson()
	{
		CancelledByPerson = true;
		End();
	}

	/// <summary>Queues an event; they are posted in order, a few at a time.</summary>
	public void Event(JsonObject e) => events.Writer.TryWrite(e);

	async Task Pump()
	{
		var batch = new List<JsonObject>();
		while (await events.Reader.WaitToReadAsync())
		{
			batch.Clear();
			while (batch.Count < DeviceProtocol.EventsPerPost && events.Reader.TryRead(out var e)) batch.Add(e);
			foreach (var body in DeviceProtocol.EventBodies(batch))
			{
				try
				{
					var p = link.Fresh(pairing);
					using var request = DeviceLink.Request(p, HttpMethod.Post, $"/api/v1/devices/calls/{Request.Call}/events");
					request.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
					using var answer = await DeviceLink.Client.SendAsync(request);
					// 409: core ended the call (its deadline, or a revoke): stop the method.
					if (answer.StatusCode == HttpStatusCode.Conflict) End();
					if (answer.StatusCode == HttpStatusCode.Unauthorized) { End(); link.Ended(p, null); }
				}
				catch (Exception)
				{
					// An event that does not get there is lost; the result still tells the end.
				}
			}
		}
	}

	/// <summary>Posts every queued event, before the result.</summary>
	internal async Task Flush()
	{
		events.Writer.TryComplete();
		await pump;
		cancel.Dispose();
		ended.Dispose();
	}

	/// <summary>
	/// Ends the call before its deadline: the person cancelled it, core ended it, or its pairing
	/// went. Unlike the deadline's margin, this stops an upload in flight too.
	/// </summary>
	internal void End()
	{
		try
		{
			ended.Cancel();
			cancel.Cancel();
		}
		catch (ObjectDisposedException) { }
	}

	/// <summary>Whether the call was ended before its deadline (<see cref="End"/>).</summary>
	public bool Ended => ended.IsCancellationRequested;

	/// <summary>Uploads what the call read as one blob of <paramref name="kind"/>, and answers its key.</summary>
	public async Task<string> Upload(string kind, byte[] body, string mediaType)
	{
		var p = link.Fresh(pairing);
		using var request = DeviceLink.Request(p, HttpMethod.Post, $"/api/v1/devices/uploads?call={Request.Call}&kind={kind}");
		request.Content = new ByteArrayContent(body);
		request.Content.Headers.ContentType = new MediaTypeHeaderValue(mediaType);
		// A photo on a slow link takes longer than the shared client's 30 s, and core takes the
		// upload only until the call's deadline.
		var left = Request.Deadline - DateTimeOffset.UtcNow;
		using var until = CancellationTokenSource.CreateLinkedTokenSource(ended.Token);
		until.CancelAfter(left > TimeSpan.FromSeconds(1) ? left : TimeSpan.FromSeconds(1));
		using var answer = await Uploads.SendAsync(request, until.Token);
		// 409: core ended the call: it stops, as on a post.
		if (answer.StatusCode == HttpStatusCode.Conflict) End();
		if (answer.StatusCode == HttpStatusCode.Unauthorized) link.Ended(p, null);
		if (!answer.IsSuccessStatusCode) throw new UploadFailed((int)answer.StatusCode);
		var key = (JsonNode.Parse(await answer.Content.ReadAsStringAsync()) as JsonObject)?["key"]?.GetValue<string>();
		return key ?? throw new UploadFailed((int)answer.StatusCode);
	}

	/// <summary>
	/// Posts a stream call's JSON body to <paramref name="path"/> (<c>call-read</c>, <c>call-answer</c>)
	/// and answers the status and the body. A 409 means core ended the call: it stops. A 401 ends
	/// the pairing. It throws when no answer came, or when the call ended before (core, or Cancel).
	/// </summary>
	public async Task<(int Status, string Body)> Post(string path, JsonObject body)
	{
		var p = link.Fresh(pairing);
		using var request = DeviceLink.Request(p, HttpMethod.Post, path);
		request.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
		using var answer = await DeviceLink.Client.SendAsync(request, ended.Token);
		if (answer.StatusCode == HttpStatusCode.Conflict) End();
		if (answer.StatusCode == HttpStatusCode.Unauthorized) { End(); link.Ended(p, null); }
		return ((int)answer.StatusCode, await answer.Content.ReadAsStringAsync());
	}
}

/// <summary>An upload core did not take.</summary>
public sealed class UploadFailed(int status) : Exception($"upload_failed: ScadBuddy answered {status}")
{
	public int Status { get; } = status;
}

/// <summary>
/// A device request as a client span (#9077): <c>http.request.method</c>, <c>http.route</c> (the
/// template, <see cref="DeviceProtocol.RouteOf"/>), the status or the error's type, and a
/// <c>traceparent</c>, so core's server span joins it. No token, query or body is recorded.
/// </summary>
sealed class Traced(HttpMessageHandler inner) : DelegatingHandler(inner)
{
	public Traced() : this(new HttpClientHandler()) { }

	public static readonly HttpRequestOptionsKey<string> Route = new("scadbuddy.route");

	protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
	{
		var route = request.Options.TryGetValue(Route, out var r) ? r : "other";
		using var span = Telemetry.Source.StartActivity($"{request.Method.Method} {route}", System.Diagnostics.ActivityKind.Client);
		if (span is not null)
		{
			span.SetTag("http.request.method", request.Method.Method);
			span.SetTag("http.route", route);
			span.SetTag("server.address", request.RequestUri?.Host);
			request.Headers.Remove("traceparent");
			request.Headers.TryAddWithoutValidation("traceparent", $"00-{span.TraceId.ToHexString()}-{span.SpanId.ToHexString()}-{(span.Recorded ? "01" : "00")}");
		}
		try
		{
			var answer = await base.SendAsync(request, token);
			span?.SetTag("http.response.status_code", (int)answer.StatusCode);
			if ((int)answer.StatusCode >= 400) span?.SetStatus(System.Diagnostics.ActivityStatusCode.Error);
			return answer;
		}
		catch (Exception error)
		{
			span?.SetTag("error.type", error.GetType().FullName);
			span?.SetStatus(System.Diagnostics.ActivityStatusCode.Error);
			throw;
		}
	}
}
