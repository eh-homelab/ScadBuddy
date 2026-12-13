using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>
/// The open flow questions this phone follows (#8574, spec
/// docs/superpowers/specs/2026-11-28-native-task-screens-design.md §6.3), read over core's
/// device task routes with the device token. <see cref="DeviceLink"/> calls <see cref="Reload"/>
/// on every connect, every resync and every few minutes, and <see cref="OnChange"/> for each
/// <c>task.changed</c>. A task newly open raises <see cref="Arrived"/> once per id in a
/// process, so a reconnect never notifies twice. A server without the routes (404) has no
/// tasks; a 403 <c>device_tasks_off</c> empties the list and notifies nothing.
/// Nothing here logs a task's title, schema, context or answer.
/// </summary>
public sealed class TaskInbox
{
	public static TaskInbox Instance { get; } = new();

	const string Tasks = "/api/v1/devices/tasks";
	const string One = "/api/v1/devices/task";
	const string AnswerPath = "/api/v1/devices/task-answer";
	const string PhotoPath = "/api/v1/devices/task-photo";
	const string ScanPath = "/api/v1/devices/task-scan";
	const string ImagePath = "/api/v1/devices/task-image";
	const string PhotosPath = "/api/v1/devices/task-photos";
	const string LabelsPath = "/api/v1/devices/task-labels";

	// A photo on a slow link takes longer than the shared client's 30 s.
	static readonly HttpClient Uploads = DeviceLink.NewClient(TimeSpan.FromMinutes(2));

	/// <summary>The logcat tag of each reload's outcome (#9077). It names no task.</summary>
	public const string LogTag = "ScadBuddyTasks";

	// The list's reads and changes, one at a time; each bounded, so one that never ends (a
	// request parked after the network went away) cannot stop every later read (#9077).
	readonly TaskReadGate reading = new(TimeSpan.FromSeconds(60));
	readonly OpenTasks open = new();

	/// <summary>The open tasks, oldest first.</summary>
	public IReadOnlyList<DeviceTask> Open => open.All;

	/// <summary>
	/// Runs <paramref name="post"/> while the task is open, under the list's lock, so a change of
	/// the list never lands between the check and the post (#9816). It answers whether it ran.
	/// </summary>
	public bool WhileOpen(string id, Action post) => open.WhileOpen(id, post);

	/// <summary>Whether core said this phone may not answer tasks (the setting, or this device's switch).</summary>
	public bool Off { get; private set; }

	/// <summary>The list changed.</summary>
	public event Action? Changed;

	/// <summary>A task newly open, with its context cards: once per id in this process.</summary>
	public event Action<DeviceTask>? Arrived;

	/// <summary>
	/// A task left the list (answered, cancelled, expired, or no longer this phone's). It is
	/// raised for a task.changed or a read that says so even when the list did not hold the
	/// task: an earlier process may have posted its notification (#8788).
	/// </summary>
	public event Action<string>? Left;

	/// <summary>The whole list was read (or emptied): the ids of its open tasks.</summary>
	public event Action<IReadOnlyCollection<string>>? Listed;

	/// <summary>
	/// Reads the list again. It answers false when the list could not be read (offline, a server
	/// error, too slow). Each reload is a <c>tasks.reload</c> span and one logcat line (tag
	/// <see cref="LogTag"/>) saying how it ended (#9077): never a task's id, title or content.
	/// </summary>
	public async Task<bool> Reload(string why = "page")
	{
		using var span = Telemetry.Source.StartActivity("tasks.reload");
		var started = Environment.TickCount64;
		long? turnAt = null;
		string? outcome = null;
		int? status = null;
		string? error = null;
		int? count = null;
		int? dropped = null;
		var read = false;
		try
		{
			var p = await DeviceLink.Instance.PairingNow();
			if (p is null)
			{
				outcome = "no_pairing";
				return false;
			}
			// Offline or too slow: the list stays as it was, and the next connect reads it again.
			// The turn writes outcome, status, error, count, dropped and read only through Commit. After Run
			// answers, the turn has ended and Commit refuses each write, so a late write cannot
			// change the values the finally block logs.
			var ended = await reading.Run(async turn =>
			{
				turnAt = Environment.TickCount64;
				try
				{
					using var request = DeviceLink.Request(p, HttpMethod.Get, Tasks);
					using var answer = await DeviceLink.Client.SendAsync(request, turn.Token);
					var code = (int)answer.StatusCode;
					turn.Commit(() => status = code);
					var body = await answer.Content.ReadAsStringAsync(turn.Token);
					if (answer.StatusCode == HttpStatusCode.Unauthorized)
					{
						turn.Commit(() => outcome = "unauthorized");
						DeviceLink.Instance.Ended(p, null);
						return;
					}
					if (answer.StatusCode == HttpStatusCode.Forbidden && TaskForm.TasksOff(body))
					{
						turn.Commit(() =>
						{
							Off = true;
							Replace([]);
							outcome = "tasks_off";
							count = 0;
							read = true;
						});
						return;
					}
					// A ScadBuddy without the task routes yet: no tasks, nothing to notify.
					if (answer.StatusCode == HttpStatusCode.NotFound)
					{
						turn.Commit(() =>
						{
							Off = false;
							Replace([]);
							outcome = "not_found";
							count = 0;
							read = true;
						});
						return;
					}
					if (!answer.IsSuccessStatusCode)
					{
						turn.Commit(() => outcome = "status");
						return;
					}
					if (TaskForm.ListOf(body, out var left) is not { } tasks)
					{
						var headers = answer.Content.Headers;
						var shape = $"{TaskForm.ListShape(body)} type={headers.ContentType?.MediaType ?? "-"} encoding={string.Join('+', headers.ContentEncoding)} chars={body.Length}";
						turn.Commit(() =>
						{
							outcome = "parse_failed";
							error = shape;
						});
						return;
					}
					// The list has no context cards: a new task is read whole for its notification.
					var fresh = new List<DeviceTask>();
					foreach (var task in tasks.Where(t => t.State == "open"))
					{
						var existing = open.Find(task.Id);
						// The list has no context_view: a known task keeps the cards it was read with.
						if (existing is not null) fresh.Add(task with { ContextView = existing.ContextView });
						else fresh.Add(await ReadOrNull(p, task.Id, turn.Token) ?? task);
					}
					turn.Commit(() =>
					{
						Off = false;
						Replace(fresh);
						outcome = "ok";
						count = fresh.Count;
						dropped = left;
						read = true;
					});
				}
				catch (Exception e)
				{
					// A request that honours the turn's token throws a cancel at the limit: that is the gate's timeout, not an error.
					var kind = turn.TimedOut(e) ? "gate_timeout" : "error";
					var type = e.GetType().Name;
					turn.Commit(() =>
					{
						outcome ??= kind;
						error = type;
					});
					throw;
				}
			});
			// The turn ran past its limit, and Commit refused its writes: WaitAsync let go of it.
			if (!ended && outcome is null) outcome = "gate_timeout";
			return read;
		}
		catch (Exception e)
		{
			outcome ??= "error";
			error ??= e.GetType().Name;
			return false;
		}
		finally
		{
			var ms = Environment.TickCount64 - started;
			var waited = turnAt is { } at ? at - started : (long?)null;
			span?.SetTag("tasks.trigger", why);
			span?.SetTag("tasks.outcome", outcome);
			if (status is { } s) span?.SetTag("http.response.status_code", s);
			if (error is not null) span?.SetTag("error.type", error);
			if (count is { } c) span?.SetTag("tasks.open", c);
			if (dropped is { } d) span?.SetTag("tasks.dropped", d);
			if (waited is { } w) span?.SetTag("tasks.gate_wait_ms", w);
			if (outcome is not ("ok" or "not_found" or "tasks_off")) span?.SetStatus(System.Diagnostics.ActivityStatusCode.Error, outcome);
			Android.Util.Log.Info(LogTag,
				$"reload trigger={why} outcome={outcome} status={status?.ToString() ?? "-"} open={count?.ToString() ?? "-"} dropped={dropped?.ToString() ?? "-"} error={error ?? "-"} gate_wait_ms={waited?.ToString() ?? "-"} ms={ms} trace={span?.TraceId.ToHexString() ?? "-"}");
		}
	}

	/// <summary>
	/// A task.changed frame: the task is read again, or dropped when it is not open. It waits
	/// for a running <see cref="Reload"/>, whose list was read before the change, so the reload
	/// never drops a task the change just added (and its notification with it).
	/// </summary>
	public Task OnChange(string id, string state) => reading.Run(turn => Change(turn, id, state));

	async Task Change(TaskReadGate.Turn turn, string id, string state)
	{
		if (state != "open")
		{
			turn.Commit(() => Remove(id));
			return;
		}
		var p = await DeviceLink.Instance.PairingNow();
		if (p is null) return;
		DeviceTask? task;
		try { task = await Read(p, id, turn.Token); }
		catch (Exception) { return; }
		// Not this phone's (another person's, another place) or gone meanwhile.
		if (task is null || task.State != "open")
		{
			turn.Commit(() => Remove(id));
			return;
		}
		turn.Commit(() =>
		{
			Off = false;
			var arrived = open.Put(task);
			Changed?.Invoke();
			if (arrived is not null) Arrived?.Invoke(arrived);
		});
	}

	/// <summary>
	/// One task, with its context cards, or null when this phone does not follow it. It throws
	/// <see cref="NotPairedException"/> when the phone has no pairing.
	/// </summary>
	public async Task<DeviceTask?> Get(string id)
	{
		var p = await DeviceLink.Instance.PairingNow() ?? throw new NotPairedException();
		var task = await Read(p, id);
		if (task is null || task.State != "open") Remove(id);
		return task;
	}

	/// <summary>
	/// One task, or null when this phone does not follow it (404, 403). Any other failure (a
	/// 5xx during a rollout, no network) throws, so a task still open is never taken as gone.
	/// </summary>
	async Task<DeviceTask?> Read(Pairing p, string id, CancellationToken token = default)
	{
		using var request = DeviceLink.Request(p, HttpMethod.Get, $"{One}?id={Uri.EscapeDataString(id)}");
		using var answer = await DeviceLink.Client.SendAsync(request, token);
		if (answer.StatusCode == HttpStatusCode.Unauthorized) DeviceLink.Instance.Ended(p, null);
		if (answer.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.Forbidden) return null;
		answer.EnsureSuccessStatusCode();
		return TaskForm.OneOf(await answer.Content.ReadAsStringAsync(token));
	}

	// A new task's whole read for the list; on any failure the list's own entry stands in.
	async Task<DeviceTask?> ReadOrNull(Pairing p, string id, CancellationToken token)
	{
		try { return await Read(p, id, token); }
		catch (Exception) { return null; }
	}

	/// <summary>
	/// Sends an answer with its idempotency key, the same on every try of one answer. Status 0
	/// is no answer from ScadBuddy (offline). 200 and 202 took it; 409 means the task was
	/// answered elsewhere; 422 carries the problems. A task that took an answer leaves the list.
	/// </summary>
	public async Task<AnswerResult> Answer(string id, JsonObject answer, string idempotencyKey)
	{
		var p = await DeviceLink.Instance.PairingNow();
		if (p is null) return new AnswerResult(401, []);
		try
		{
			using var request = DeviceLink.Request(p, HttpMethod.Post, $"{AnswerPath}?id={Uri.EscapeDataString(id)}");
			request.Headers.Add("Idempotency-Key", idempotencyKey);
			request.Content = new StringContent(new JsonObject { ["answer"] = answer.DeepClone() }.ToJsonString(), Encoding.UTF8, "application/json");
			using var reply = await DeviceLink.Client.SendAsync(request);
			var status = (int)reply.StatusCode;
			if (status == 401) DeviceLink.Instance.Ended(p, null);
			if (status is 200 or 202 or 409 or 404)
			{
				// Under the reload's lock, so a reload read before the answer does not put it back.
				await reading.Run(turn =>
				{
					turn.Commit(() => Remove(id));
					return Task.CompletedTask;
				});
			}
			if (status == 403 && TaskForm.TasksOff(await reply.Content.ReadAsStringAsync()))
			{
				Off = true;
				Replace([]);
			}
			var problems = status == 422 ? TaskForm.ProblemsOf(await reply.Content.ReadAsStringAsync()) : [];
			return new AnswerResult(status, problems);
		}
		catch (Exception)
		{
			return new AnswerResult(0, []);
		}
	}

	/// <summary>
	/// Uploads a photo for a photo field and answers its attachment id. With <c>attach_to</c>
	/// (#9003) core keeps it on that entity; <paramref name="source"/> is the code its scan field
	/// holds. It throws with a message the person can read.
	/// </summary>
	public async Task<string> UploadPhoto(string id, FieldSpec field, string? source, byte[] photo, string mediaType)
	{
		var p = await DeviceLink.Instance.PairingNow() ?? throw new InvalidOperationException("This phone is not paired.");
		using var request = DeviceLink.Request(p, HttpMethod.Post, $"{PhotoPath}?id={Uri.EscapeDataString(id)}{TaskForm.PhotoQuery(field, source)}");
		request.Content = new ByteArrayContent(photo);
		request.Content.Headers.ContentType = new MediaTypeHeaderValue(mediaType);
		using var reply = await Uploads.SendAsync(request);
		if (reply.StatusCode == HttpStatusCode.Unauthorized) DeviceLink.Instance.Ended(p, null);
		if (!reply.IsSuccessStatusCode)
			throw new InvalidOperationException(TaskForm.PhotoRefusal(TaskForm.ProblemCode(await reply.Content.ReadAsStringAsync()))
				?? $"The photo was not taken: ScadBuddy answered {(int)reply.StatusCode}.");
		return TaskForm.AttachmentOf(await reply.Content.ReadAsStringAsync()) ?? throw new InvalidOperationException("ScadBuddy's answer named no photo.");
	}

	/// <summary>#9003 — the photos of the entity a photo field attaches to, newest first; empty when they could not be read.</summary>
	public async Task<List<(string Id, string Filename)>> Photos(string id, FieldSpec field, string? source)
	{
		var p = await DeviceLink.Instance.PairingNow();
		if (p is null) return [];
		try
		{
			using var request = DeviceLink.Request(p, HttpMethod.Get, $"{PhotosPath}?id={Uri.EscapeDataString(id)}{TaskForm.PhotoQuery(field, source)}");
			using var reply = await Uploads.SendAsync(request);
			return reply.IsSuccessStatusCode ? TaskForm.PhotosOf(await reply.Content.ReadAsStringAsync()) ?? [] : [];
		}
		catch (Exception) { return []; }
	}

	/// <summary>#9003 — the bytes of one photo of the entity a photo field attaches to, or null.</summary>
	public Task<byte[]?> FieldImage(string id, string attachment, FieldSpec field, string? source) =>
		ImageAt($"{ImagePath}?id={Uri.EscapeDataString(id)}&attachment={Uri.EscapeDataString(attachment)}{TaskForm.PhotoQuery(field, source)}");

	/// <summary>Sends what the phone read for a scan or entity field: a tag's dump, or a photo of a code. It throws with a message the person can read.</summary>
	public async Task<ScanResult> Scan(string id, string field, string? tagDump, byte[]? image, string? mediaType)
	{
		var p = await DeviceLink.Instance.PairingNow() ?? throw new InvalidOperationException("This phone is not paired.");
		using var request = DeviceLink.Request(p, HttpMethod.Post, $"{ScanPath}?id={Uri.EscapeDataString(id)}&field={Uri.EscapeDataString(field)}");
		if (tagDump is not null)
			request.Content = new StringContent($$"""{"tag":{{tagDump}}}""", Encoding.UTF8, "application/json");
		else
		{
			request.Content = new ByteArrayContent(image ?? []);
			request.Content.Headers.ContentType = new MediaTypeHeaderValue(mediaType ?? "image/jpeg");
		}
		using var reply = await Uploads.SendAsync(request);
		if (reply.StatusCode == HttpStatusCode.Unauthorized) DeviceLink.Instance.Ended(p, null);
		if (!reply.IsSuccessStatusCode) throw new InvalidOperationException($"The read was not looked up: ScadBuddy answered {(int)reply.StatusCode}.");
		return TaskForm.ScanOf(await reply.Content.ReadAsStringAsync()) ?? throw new InvalidOperationException("ScadBuddy's answer was not a lookup.");
	}

	/// <summary>
	/// #10360 — prints the labels of the task's print_labels block at <paramref name="block"/> on
	/// the saved label queue, and says what happened (<see cref="TaskForm.LabelsReply"/>).
	/// </summary>
	public async Task<(bool Sent, string Text)> PrintLabels(string id, int block)
	{
		var p = await DeviceLink.Instance.PairingNow();
		if (p is null) return (false, "This phone is not paired.");
		try
		{
			using var request = DeviceLink.Request(p, HttpMethod.Post, $"{LabelsPath}?id={Uri.EscapeDataString(id)}&block={block}");
			using var reply = await Uploads.SendAsync(request);
			if (reply.StatusCode == HttpStatusCode.Unauthorized) DeviceLink.Instance.Ended(p, null);
			return TaskForm.LabelsReply((int)reply.StatusCode, await reply.Content.ReadAsStringAsync());
		}
		catch (Exception error) when (error is HttpRequestException or TaskCanceledException)
		{
			return (false, "The labels were not printed: ScadBuddy did not answer.");
		}
	}

	/// <summary>An image block's bytes, or null.</summary>
	public Task<byte[]?> Image(string id, string attachment) =>
		ImageAt($"{ImagePath}?id={Uri.EscapeDataString(id)}&attachment={Uri.EscapeDataString(attachment)}");

	async Task<byte[]?> ImageAt(string path)
	{
		var p = await DeviceLink.Instance.PairingNow();
		if (p is null) return null;
		try
		{
			using var request = DeviceLink.Request(p, HttpMethod.Get, path);
			using var reply = await Uploads.SendAsync(request);
			return reply.IsSuccessStatusCode ? await reply.Content.ReadAsByteArrayAsync() : null;
		}
		catch (Exception) { return null; }
	}

	/// <summary>The pairing ended or changed: no tasks, and their notifications go.</summary>
	public void Clear()
	{
		Replace([]);
		open.Forget();
	}

	void Replace(List<DeviceTask> tasks)
	{
		var (gone, arrived) = open.Replace(tasks);
		Changed?.Invoke();
		foreach (var id in gone) Left?.Invoke(id);
		foreach (var task in arrived) Arrived?.Invoke(task);
		Listed?.Invoke(tasks.Select(t => t.Id).ToList());
	}

	void Remove(string id)
	{
		if (open.Remove(id)) Changed?.Invoke();
		Left?.Invoke(id);
	}
}

/// <summary>An answer's reply: its HTTP status (0: no reply), and a 422's problems by field.</summary>
public sealed record AnswerResult(int Status, IReadOnlyList<(string Field, string Message)> Problems);

/// <summary>The phone has no pairing: a task cannot be read.</summary>
public sealed class NotPairedException : Exception;
