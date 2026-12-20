using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ScadBuddy;

/// <summary>
/// The pure part of the device link (#8244): the claim, the realtime socket's frames, a call's
/// events and result, and the tag dump, as core's devices area takes them
/// (tools/go/core/internal/devices, internal/realtime). It uses no MAUI or Android type, so
/// ScadBuddy.Tests compiles this file on its own (net10.0).
/// </summary>
public static partial class DeviceProtocol
{
	/// <summary>The four methods the app announces. ScadBuddy is not a device platform: there are no others.</summary>
	public static readonly string[] Methods = ["camera.capture", "code.scan", "nfc.read", "nfc.write"];

	/// <summary>Core takes at most this many events in one POST.</summary>
	public const int EventsPerPost = 20;

	/// <summary>Core takes an error of at most this many characters.</summary>
	public const int ErrorMax = 200;

	/// <summary>The realtime socket's device path on the device's origin. Only a device token
	/// opens it; the person's path, /api/v1/ws, refuses one.</summary>
	public const string SocketPath = "/api/v1/devices/ws";

	/// <summary>The blob kinds: a tag read and a photo.</summary>
	public const string TagDump = "tag_dump";
	public const string ScanImage = "scan_image";

	/// <summary>Core's limit for a scan_image upload (blobstore.Kinds).</summary>
	public const long PhotoMax = 12 << 20;

	public const string Pong = """{"type":"pong"}""";

	static readonly Regex Uuid = new("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOptions.CultureInvariant);
	static readonly Regex Token = new("^sbdev_[A-Za-z0-9_-]{43}$", RegexOptions.CultureInvariant);

	/// <summary>
	/// The claim's body: what the app is and the methods it answers, and, when the phone made
	/// one, the public half of its renewal key (#10853): an ECDSA P-384 SubjectPublicKeyInfo
	/// in DER, as <c>public_key</c> in standard base64.
	/// </summary>
	public static JsonObject ClaimBody(string name, string model, string appVersion, byte[]? publicKey = null)
	{
		var body = new JsonObject
		{
			["name"] = Cut(string.IsNullOrWhiteSpace(name) ? "Phone" : name.Trim(), 100),
			["model"] = Cut(model.Trim(), 100),
			["app_version"] = Cut(appVersion.Trim(), 50),
			["capabilities"] = new JsonArray(Methods.Select(m => (JsonNode)m).ToArray()),
		};
		if (publicKey is not null) body["public_key"] = Convert.ToBase64String(publicKey);
		return body;
	}

	/// <summary>
	/// The pairing a claim's answer gives, or null when the answer is not one. It keeps
	/// <paramref name="keyAlias"/> only when core answered <c>renewable: true</c>: core kept the
	/// key, so the token may be renewed with it. It keeps core's <c>away_origin</c> (#8709)
	/// only when it is an https origin other than the claim's own.
	/// </summary>
	public static Pairing? PairingOf(string answer, Uri claim, string? keyAlias = null)
	{
		try
		{
			var o = JsonNode.Parse(answer) as JsonObject;
			var id = o?["device_id"]?.GetValue<string>();
			var token = o?["token"]?.GetValue<string>();
			var cap = o?["hard_cap_at"]?.GetValue<string>();
			if (id is null || !Uuid.IsMatch(id) || token is null || !Token.IsMatch(token) || !TryTime(cap, out var hardCap)) return null;
			var renewable = o?["renewable"] is JsonValue v && v.TryGetValue<bool>(out var r) && r;
			var origin = DeepLink.OriginOf(claim);
			var away = AwayOriginOf(o?["away_origin"] is JsonValue a && a.TryGetValue<string>(out var text) ? text : null, origin);
			return new Pairing(origin, id, token, hardCap, renewable ? keyAlias : null, away);
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException)
		{
			return null;
		}
	}

	/// <summary>The pairing as the app stores it (SecureStorage). The key alias names a Keystore entry; it is no secret.</summary>
	public static string Stored(Pairing p)
	{
		var o = new JsonObject
		{
			["origin"] = p.Origin,
			["device_id"] = p.DeviceId,
			["token"] = p.Token,
			["hard_cap_at"] = p.HardCapAt.ToString("O", CultureInfo.InvariantCulture),
		};
		if (p.KeyAlias is not null) o["key_alias"] = p.KeyAlias;
		if (p.AwayOrigin is not null) o["away_origin"] = p.AwayOrigin;
		return o.ToJsonString();
	}

	/// <summary>
	/// <paramref name="text"/> as an origin when it is an https origin with no path, query or
	/// user, other than <paramref name="origin"/>; else null.
	/// </summary>
	public static string? AwayOriginOf(string? text, string origin)
	{
		if (text is null || !Uri.TryCreate(text, UriKind.Absolute, out var u) || u.Scheme != "https") return null;
		if (u.AbsolutePath != "/" || u.Query != "" || u.Fragment != "" || u.UserInfo != "") return null;
		var away = DeepLink.OriginOf(u);
		return string.Equals(away, origin, StringComparison.OrdinalIgnoreCase) ? null : away;
	}

	/// <summary>
	/// The origin a pairing's requests use (#8709): <paramref name="reached"/>, the origin the
	/// socket last opened on, when it is one of the pairing's own; else the paired origin.
	/// </summary>
	public static string OriginFor(Pairing p, string? reached) =>
		reached is not null && (reached == p.Origin || reached == p.AwayOrigin) ? reached : p.Origin;

	/// <summary>
	/// The origin to dial next in the same round after <paramref name="tried"/> failed, or null
	/// when the round ends. Only a dial that got no HTTP answer moves on (<paramref name="answered"/>
	/// false): an answer, a 401 or a 5xx included, came from core at that origin. A round starts at
	/// the paired origin, so the home network is tried first.
	/// </summary>
	public static string? NextOrigin(Pairing p, string tried, bool answered) =>
		!answered && tried == p.Origin && p.AwayOrigin is not null ? p.AwayOrigin : null;

	/// <summary>
	/// The origins a request to <paramref name="path"/> tries in turn (#8709): <see cref="OriginFor"/>,
	/// then the one <see cref="NextOrigin"/> gives after it when it got no HTTP answer. So a request
	/// made before any socket opened (a renewal's challenge, a heartbeat) still reaches core away
	/// from home. A request that is not <see cref="Resendable"/> tries <see cref="OriginFor"/> alone.
	/// </summary>
	public static IReadOnlyList<string> RequestOrigins(Pairing p, string? reached, string path)
	{
		var first = OriginFor(p, reached);
		return Resendable(path) && NextOrigin(p, first, answered: false) is { } next ? [first, next] : [first];
	}

	/// <summary>
	/// Whether a request to <paramref name="path"/> may be sent again at the next origin when the
	/// first gave no answer. A request with no answer may still have reached core. The renewal spends
	/// its challenge and stops the old token, so a second send is refused and the refusal ends the
	/// pairing. It goes to the origin its challenge reached, which <see cref="OriginFor"/> gives.
	/// </summary>
	public static bool Resendable(string path) => path != RenewalPath;

	static readonly Regex KeyAliasPattern = new(@"^scadbuddy\.device\.[0-9a-f]{32}$", RegexOptions.CultureInvariant);

	/// <summary>A new alias for a pairing's Keystore key: one per pairing, so a claim that fails leaves the old pairing's key alone.</summary>
	public static string NewKeyAlias() => "scadbuddy.device." + Guid.NewGuid().ToString("N");

	// Token renewal (#10853, spec docs/superpowers/specs/2026-11-27-devices-design.md "Token
	// renewal"; core's side is tools/go/core/internal/devices/renew.go).

	public const string RenewalChallengePath = "/api/v1/devices/renewal-challenge";
	public const string RenewalPath = "/api/v1/devices/renewal";

	/// <summary>Starts the signed message; core's RenewalDomain.</summary>
	public const string RenewalDomain = "scadbuddy-device-renewal-v1";

	/// <summary>
	/// The app renews before it opens its link when its last accepted heartbeat is at least this
	/// old: under core's default idle hour (SCADBUDDY_DEVICE_IDLE), so the socket, the heartbeat
	/// and the task reads start with a live token, not with three 401s at once.
	/// </summary>
	public static readonly TimeSpan RenewAfterIdle = TimeSpan.FromMinutes(50);

	static readonly Regex ChallengePattern = new("^[A-Za-z0-9_-]{43}$", RegexOptions.CultureInvariant);

	/// <summary>The bytes the key signs (SHA384withECDSA): the domain, the device's id and the challenge, one per line, in UTF-8. Core's RenewalMessage.</summary>
	public static byte[] RenewalMessage(string deviceId, string challenge) =>
		Encoding.UTF8.GetBytes(RenewalDomain + "\n" + deviceId + "\n" + challenge);

	/// <summary>The challenge of <c>renewal-challenge</c>'s answer, or null when the answer is not one.</summary>
	public static string? ChallengeOf(string answer)
	{
		try
		{
			var challenge = (JsonNode.Parse(answer) as JsonObject)?["challenge"]?.GetValue<string>();
			return challenge is not null && ChallengePattern.IsMatch(challenge) ? challenge : null;
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException)
		{
			return null;
		}
	}

	/// <summary><c>renewal</c>'s body: the challenge and the ASN.1 signature, in standard base64.</summary>
	public static string RenewalBody(string challenge, byte[] signature) =>
		new JsonObject { ["challenge"] = challenge, ["signature"] = Convert.ToBase64String(signature) }.ToJsonString();

	/// <summary><paramref name="p"/> with the token <c>renewal</c> answered, or null when the answer is not one. The hard cap stays: a renewal never moves it.</summary>
	public static Pairing? RenewedOf(string answer, Pairing p)
	{
		try
		{
			var token = (JsonNode.Parse(answer) as JsonObject)?["token"]?.GetValue<string>();
			return token is not null && Token.IsMatch(token) && token != p.Token ? p with { Token = token } : null;
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException)
		{
			return null;
		}
	}

	/// <summary>What a renewal does after one of its two requests.</summary>
	public enum RenewStep
	{
		/// <summary>The answer is the one wanted: go on (sign the challenge, or keep the new token).</summary>
		Use,
		/// <summary>The challenge was spent or expired (410): ask for a new one, once.</summary>
		Retry,
		/// <summary>Core will not renew this pairing (revoked, past its hard cap, no key, a bad signature), or an answer that is not core's: the pairing ends, as before #10853.</summary>
		Refused,
		/// <summary>No answer, a rate limit or a server error: keep the pairing and try again later.</summary>
		Later,
	}

	/// <summary>
	/// The step after a renewal request: its status (null when no answer came), whether its body
	/// was what the request wants (a challenge, a token), and whether the renewal already asked
	/// again for a challenge. A 200 that is not core's answer (a sign-in page on the SSO host
	/// before the route is public there) ends the pairing.
	/// </summary>
	public static RenewStep RenewStepOf(int? status, bool parsed, bool retried) => status switch
	{
		null => RenewStep.Later,
		>= 200 and < 300 => parsed ? RenewStep.Use : RenewStep.Refused,
		410 => retried ? RenewStep.Refused : RenewStep.Retry,
		408 or 429 or >= 500 => RenewStep.Later,
		_ => RenewStep.Refused,
	};

	/// <summary>
	/// Whether the app renews before it opens its link: only a pairing core keeps a key for, and
	/// then when a renewal is owed (a 401 whose renewal could not finish) or the last accepted
	/// heartbeat is <see cref="RenewAfterIdle"/> old or older. With no heartbeat on record (an app
	/// that has not sent one since it was updated), it opens as it is, and a 401 renews.
	/// </summary>
	public static bool RenewOnOpen(Pairing p, bool owed, DateTimeOffset? lastBeat, DateTimeOffset now) =>
		p.KeyAlias is not null && (owed || lastBeat is { } at && now - at >= RenewAfterIdle);

	/// <summary>The wait before a renewal that could not finish is tried again, unless core named a longer one.</summary>
	public static readonly TimeSpan RenewRetry = TimeSpan.FromMinutes(1);

	/// <summary>The longest wait a 429's Retry-After sets: core's rate limit counts one hour.</summary>
	public static readonly TimeSpan RenewWaitMax = TimeSpan.FromHours(1);

	/// <summary>
	/// The wait before a renewal that could not finish (<see cref="RenewStep.Later"/>) is tried
	/// again: a 429's Retry-After, held between <see cref="RenewRetry"/> and <see cref="RenewWaitMax"/>,
	/// else <see cref="RenewRetry"/>.
	/// </summary>
	public static TimeSpan RenewWait(int? status, TimeSpan? retryAfter) =>
		status == 429 && retryAfter is { } wait
			? wait < RenewRetry ? RenewRetry : wait > RenewWaitMax ? RenewWaitMax : wait
			: RenewRetry;

	/// <summary>
	/// Whether a refused token (a 401 or a 4401) waits for an owed renewal once a renewal that
	/// could not finish leaves it owed: <paramref name="wasRefused"/> says one waited for this
	/// renewal; an owed renewal's earlier refusal (<paramref name="owed"/>,
	/// <paramref name="owedRefused"/>) still counts.
	/// </summary>
	public static bool OwedRefused(bool owed, bool owedRefused, bool wasRefused) => wasRefused || owed && owedRefused;

	/// <summary>
	/// Whether core's refusal of a renewal ends the pairing: only when a refused token waited for
	/// the renewal (<paramref name="wasRefused"/>) or for the owed renewal it retried
	/// (<paramref name="owedRefused"/>). Else the renewal was for an idle token whose own 401
	/// has not come, and the link opens with it as it is.
	/// </summary>
	public static bool RefusalEnds(bool wasRefused, bool owedRefused) => wasRefused || owedRefused;

	/// <summary>
	/// The pairing a request of <paramref name="held"/> (a running call's, kept from its start)
	/// uses: <paramref name="now"/> when it is the same device on the same origin (a renewal gave
	/// it a new token), else <paramref name="held"/>.
	/// </summary>
	public static Pairing Fresh(Pairing held, Pairing? now) =>
		now is not null && now.Origin == held.Origin && now.DeviceId == held.DeviceId ? now : held;

	/// <summary>A stored pairing, or null when the text is not one.</summary>
	public static Pairing? FromStored(string? text)
	{
		if (string.IsNullOrEmpty(text)) return null;
		try
		{
			var o = JsonNode.Parse(text) as JsonObject;
			var origin = o?["origin"]?.GetValue<string>();
			var id = o?["device_id"]?.GetValue<string>();
			var token = o?["token"]?.GetValue<string>();
			if (origin is null || !Uri.TryCreate(origin, UriKind.Absolute, out var parsed) || parsed.Scheme != "https") return null;
			if (id is null || !Uuid.IsMatch(id) || token is null || !Token.IsMatch(token) || !TryTime(o?["hard_cap_at"]?.GetValue<string>(), out var cap)) return null;
			// A pairing stored before #10853 has no key: it cannot renew.
			var alias = o?["key_alias"]?.GetValue<string>();
			var away = AwayOriginOf(o?["away_origin"] is JsonValue a && a.TryGetValue<string>(out var stored) ? stored : null, origin);
			return new Pairing(origin, id, token, cap, alias is not null && KeyAliasPattern.IsMatch(alias) ? alias : null, away);
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException)
		{
			return null;
		}
	}

	/// <summary>The realtime socket's address on the device's origin.</summary>
	public static Uri SocketOf(string origin) => new($"wss://{new Uri(origin).Authority}{SocketPath}");

	/// <summary>The first wait before the socket dials again, and the longest.</summary>
	public static readonly TimeSpan RedialFirst = TimeSpan.FromSeconds(2), RedialMax = TimeSpan.FromSeconds(30);

	/// <summary>A socket open this long was a good connection: the backoff starts again after it.</summary>
	public static readonly TimeSpan StableFor = TimeSpan.FromMinutes(1);

	/// <summary>
	/// The wait before the socket dials again. <paramref name="last"/> is the wait before this
	/// dial (zero before the first). <paramref name="openFor"/> is how long the socket stayed
	/// open (zero when the dial failed). A server that accepts and then closes at once does
	/// not reset the backoff, so it is not dialled every 2 s.
	/// </summary>
	public static TimeSpan RedialWait(TimeSpan last, TimeSpan openFor) =>
		last <= TimeSpan.Zero || openFor >= StableFor ? RedialFirst
		: last * 2 < RedialMax ? last * 2 : RedialMax;

	/// <summary>The subscribe frame for the device's own topic, the only one core lets it follow.</summary>
	public static string Subscribe(string deviceId) =>
		new JsonObject { ["type"] = "subscribe", ["topics"] = new JsonArray("device:" + deviceId) }.ToJsonString();

	/// <summary>
	/// The subscribe frame for the open tasks (#8574). It goes on its own, after the device's
	/// topic: core refuses it with an error frame while the phone may not answer tasks, and
	/// the device's topic stays.
	/// </summary>
	public const string SubscribeTasks = """{"type":"subscribe","topics":["tasks"]}""";

	/// <summary>The heartbeat's body: whether the app is in front, the only time core sends it an NFC call.</summary>
	public static string Heartbeat(bool foreground) => new JsonObject { ["foreground"] = foreground }.ToJsonString();

	/// <summary>
	/// A foreground beat accepted this long ago or longer may have left core's front_at stale:
	/// core lists open calls only while front_at is under 75 s old (OnlineWindow). This is under
	/// 75 s by a margin, and over the 30 s between beats, so a regular beat reads nothing.
	/// </summary>
	public static readonly TimeSpan FrontStaleAfter = TimeSpan.FromSeconds(60);

	/// <summary>
	/// Whether a heartbeat's answer starts a read of the open calls. Core lists the open calls
	/// only to a device in front (front_at, #8624). The socket's <c>subscribed</c> (on a resume,
	/// or a reconnect after the network dropped) can come before the next foreground beat, and
	/// its read then gets an empty list. So an accepted (2xx) foreground beat reads again when
	/// core may have seen the device behind before it: no foreground beat was accepted on this
	/// link yet, the last accepted beat was behind, or the last accepted foreground beat is
	/// <see cref="FrontStaleAfter"/> old or older (failed beats between do not count).
	/// <paramref name="sinceLastFront"/> is the time since the last accepted beat when it was a
	/// foreground one, else null.
	/// </summary>
	public static bool CatchUpAfterBeat(TimeSpan? sinceLastFront, bool foreground, int status) =>
		status is >= 200 and < 300 && foreground && (sinceLastFront is not { } since || since >= FrontStaleAfter);

	static readonly string[] TaskStates = ["open", "answered", "cancelled", "expired", "ended"];

	/// <summary>
	/// What a socket frame means to the device: a call for it, a ping, the end of a call (core
	/// ended it: done, or failed at its deadline), a task that changed, a resync, or nothing.
	/// </summary>
	public static Frame Parse(string text, string deviceId)
	{
		JsonObject? o;
		try { o = JsonNode.Parse(text) as JsonObject; }
		catch (JsonException) { return Frame.Ignored; }
		try
		{
			var type = o?["type"]?.GetValue<string>();
			if (type == "ping") return Frame.Ping;
			if (type == "resync") return Frame.Resync;
			// The answer that names the device's own topic: the socket now hears its calls, so
			// the app reads the calls sent before it (#8263). A "tasks" answer is not one.
			if (type == "subscribed")
				return o!["topics"] is JsonArray topics && topics.Any(t => t is JsonValue v && v.TryGetValue<string>(out var s) && s == "device:" + deviceId)
					? Frame.Subscribed : Frame.Ignored;
			if (type != "event" || o!["data"] is not JsonObject data) return Frame.Ignored;
			var kind = o["kind"]?.GetValue<string>();
			if (kind == "task.changed")
			{
				// Ids only: the phone reads the task again (GET /devices/task).
				var task = data["task_id"]?.GetValue<string>();
				var state = data["state"]?.GetValue<string>();
				return string.IsNullOrEmpty(task) || task.Length > 200 || state is null || !TaskStates.Contains(state) ? Frame.Ignored : new TaskChange(task, state);
			}
			var call = data["call"]?.GetValue<string>();
			if (data["device"]?.GetValue<string>() != deviceId || call is null || !Uuid.IsMatch(call)) return Frame.Ignored;
			if (kind is "device.call_done" or "device.call_failed") return new CallEnded(call);
			if (kind != "device.call_requested") return Frame.Ignored;
			return RequestOf(data, deviceId) ?? Frame.Ignored;
		}
		catch (InvalidOperationException)
		{
			// A field of another JSON type than the frame's.
			return Frame.Ignored;
		}
	}

	/// <summary>
	/// A device.call_requested's fields (<c>call</c>, <c>device</c>, <c>method</c>, <c>args</c>,
	/// <c>deadline</c>) as a call for this device, or null when they are not one.
	/// </summary>
	static CallRequest? RequestOf(JsonObject data, string deviceId)
	{
		var call = data["call"]?.GetValue<string>();
		if (data["device"]?.GetValue<string>() != deviceId || call is null || !Uuid.IsMatch(call)) return null;
		var method = data["method"]?.GetValue<string>();
		if (method is null || !Methods.Contains(method)) return null;
		if (data["args"] is not JsonObject args || !TryTime(data["deadline"]?.GetValue<string>(), out var deadline)) return null;
		return new CallRequest(call, method, (JsonObject)args.DeepClone(), deadline);
	}

	/// <summary>
	/// The device route that lists its open calls: sent, not ended, before their deadline, the
	/// first sent first (core's devices <c>openCalls</c>, #8263).
	/// </summary>
	public const string OpenCallsPath = "/api/v1/devices/calls/open";

	/// <summary>
	/// A device request's route template for its client span (#9077): the path without its query
	/// (a task id), and a call's id as <c>{call}</c>, so a span names no id.
	/// </summary>
	public static string RouteOf(string path)
	{
		var at = path.IndexOf('?');
		var route = at < 0 ? path : path[..at];
		return CallSegment().Replace(route, "/calls/{call}");
	}

	[GeneratedRegex("/calls/(?!open(?:/|$))[^/]+")]
	private static partial Regex CallSegment();

	/// <summary>
	/// The calls of an open-calls answer (<c>{"calls": [...]}</c>), in its order, or null when the
	/// answer is not one. An item that is not a call for this device is left out, as a frame would be.
	/// </summary>
	public static List<CallRequest>? OpenCallsOf(string answer, string deviceId)
	{
		try
		{
			if (JsonNode.Parse(answer) is not JsonObject o || o["calls"] is not JsonArray calls) return null;
			var found = new List<CallRequest>();
			foreach (var item in calls)
			{
				try
				{
					if (item is JsonObject data && RequestOf(data, deviceId) is { } call) found.Add(call);
				}
				catch (InvalidOperationException)
				{
					// A field of another JSON type: this item only is left out.
				}
			}
			return found;
		}
		catch (JsonException)
		{
			return null;
		}
	}

	/// <summary>How many times the app reads the open calls before it waits for the next trigger.</summary>
	public const int CatchUpTries = 5;

	/// <summary>What the app does with an answer of the open-calls route.</summary>
	public enum CatchUpStep { Use, Retry, Ended, GiveUp }

	/// <summary>
	/// The next step after try <paramref name="attempt"/> (from 0) of the open-calls read.
	/// <paramref name="status"/> is the HTTP status, or null when no answer came (offline, a
	/// timeout). A 401 ends the pairing, as on the socket and the heartbeat. No answer, 408, 429
	/// and 5xx are tried again, at most <see cref="CatchUpTries"/> times in all. Any other answer
	/// (a 404 from a core without the route) is given up: the socket still brings new calls.
	/// <paramref name="parsed"/> says whether a 2xx answer's body was a list of calls.
	/// </summary>
	public static CatchUpStep CatchUpStepOf(int? status, bool parsed, int attempt)
	{
		if (status is >= 200 and < 300)
		{
			// A body that is not a list of calls (a proxy's page) is tried again.
			if (parsed) return CatchUpStep.Use;
		}
		else if (status == 401) return CatchUpStep.Ended;
		else if (status is not (null or 408 or 429 or >= 500)) return CatchUpStep.GiveUp;
		return attempt + 1 < CatchUpTries ? CatchUpStep.Retry : CatchUpStep.GiveUp;
	}

	/// <summary>The wait after failed try <paramref name="attempt"/> (from 0): 1 s, 2 s, 4 s, 8 s, then at most 15 s.</summary>
	public static TimeSpan CatchUpWait(int attempt) =>
		TimeSpan.FromSeconds(Math.Min(15, 1 << Math.Clamp(attempt, 0, 4)));

	static bool TryTime(string? text, out DateTimeOffset at) =>
		DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out at);

	/// <summary>
	/// tag_found: the tag, its tech, and its data blocks. A resumed read names in
	/// <c>resume_from</c> how many data blocks it has already, a count as <c>tag_progress.read</c>
	/// is (spec: <c>read: 8</c>, then <c>resume_from: 8</c>), not a block index.
	/// </summary>
	public static JsonObject TagFound(string uid, string tech, int blocks, int resumeFrom, string? backup = null)
	{
		var data = new JsonObject { ["uid"] = uid, ["tech"] = tech, ["blocks"] = blocks };
		if (resumeFrom > 0) data["resume_from"] = resumeFrom;
		if (backup is not null) data["backup"] = backup;
		return Event("tag_found", data);
	}

	/// <summary>tag_progress: the data blocks read so far, of all.</summary>
	public static JsonObject TagProgress(int read, int of) => Event("tag_progress", new JsonObject { ["read"] = read, ["of"] = of });

	/// <summary>tag_lost: the transfer failed after this many blocks; the next tap resumes.</summary>
	public static JsonObject TagLost(int read, string error) => Event("tag_lost", new JsonObject { ["read"] = read, ["error"] = Cut(error, ErrorMax) });

	static JsonObject Event(string kind, JsonObject data) => new() { ["kind"] = kind, ["data"] = data };

	/// <summary>The events in POST bodies of at most <see cref="EventsPerPost"/> each, in order.</summary>
	public static IEnumerable<JsonObject> EventBodies(IReadOnlyList<JsonObject> events)
	{
		for (var at = 0; at < events.Count; at += EventsPerPost)
			yield return new JsonObject { ["events"] = new JsonArray(events.Skip(at).Take(EventsPerPost).Select(e => (JsonNode)e.DeepClone()).ToArray()) };
	}

	/// <summary>
	/// Whether block <paramref name="index"/> of a MIFARE Classic tag is a sector trailer, which
	/// holds the sector's keys: every 4th block of the first 32 sectors, then every 16th.
	/// </summary>
	public static bool IsTrailer(int index) => index < 128 ? index % 4 == 3 : index % 16 == 15;

	/// <summary>The data blocks (every block but the trailers) of a tag with this many blocks.</summary>
	public static int DataBlocks(int blockCount) => Enumerable.Range(0, blockCount).Count(i => !IsTrailer(i));

	/// <summary>The data blocks of a tag with <paramref name="blockCount"/> blocks that the read does not have.</summary>
	public static List<int> MissingBlocks(int blockCount, IEnumerable<int> read)
	{
		var have = read.ToHashSet();
		return Enumerable.Range(0, blockCount).Where(i => !IsTrailer(i) && !have.Contains(i)).ToList();
	}

	/// <summary>
	/// A tag_dump blob: <c>{uid, tech, blocks: [{index, data_hex}], records}</c>. It never holds a
	/// sector trailer (core refuses a dump with one): a trailer given here is left out.
	/// </summary>
	public static string Dump(string uid, string tech, IEnumerable<(int Index, string Hex)> blocks, JsonArray records) => new JsonObject
	{
		["uid"] = uid,
		["tech"] = tech,
		["blocks"] = new JsonArray(blocks.Where(b => !IsTrailer(b.Index)).OrderBy(b => b.Index)
			.Select(b => (JsonNode)new JsonObject { ["index"] = b.Index, ["data_hex"] = b.Hex }).ToArray()),
		["records"] = new JsonArray(records.Select(r => (JsonNode)ApiRecord(r!.AsObject())).ToArray()),
	}.ToJsonString();

	/// <summary>
	/// One record as the API's <c>NdefRecord</c> takes it (snake case, <c>data_hex</c> never null):
	/// core hands a dump's records to <c>POST /filament/tags/reads</c> as they are, and that body
	/// refuses the Web NFC wire's <c>recordType</c> and <c>dataHex</c>.
	/// </summary>
	public static JsonObject ApiRecord(JsonObject record) => new()
	{
		["record_type"] = record["recordType"]?.GetValue<string>(),
		["media_type"] = record["mediaType"]?.GetValue<string>(),
		["id"] = record["id"]?.GetValue<string>(),
		["encoding"] = record["encoding"]?.GetValue<string>(),
		["lang"] = record["lang"]?.GetValue<string>(),
		["data_hex"] = record["dataHex"]?.GetValue<string>() ?? "",
	};

	/// <summary>An nfc.read's or an nfc.write's result: the uploaded dump and what it holds.</summary>
	public static JsonObject NfcResult(string blobKey, string uid, string tech, IReadOnlyList<int> missing) => Done(ReadOf(blobKey, uid, tech, missing));

	static JsonObject ReadOf(string blobKey, string uid, string tech, IReadOnlyList<int> missing) => new()
	{
		["blob_key"] = blobKey,
		["uid"] = uid,
		["tech"] = tech,
		["complete"] = missing.Count == 0,
		["missing_blocks"] = new JsonArray(missing.Select(i => (JsonNode)i).ToArray()),
	};

	/// <summary>A code.scan's or a camera.capture's result: the uploaded photo.</summary>
	public static JsonObject PhotoResult(string blobKey, string mediaType) =>
		Done(new JsonObject { ["blob_key"] = blobKey, ["media_type"] = mediaType });

	static JsonObject Done(JsonObject read) => new() { ["outcome"] = "done", ["result"] = new JsonObject { ["read"] = read } };

	/// <summary>Core's limit for a stream's title, in characters (tools/go/core/internal/devices/stream.go <c>titleMax</c>).</summary>
	public const int StreamTitleMax = 80;

	/// <summary>What the phone says when a tag it already sent in this stream is tapped again.</summary>
	public const string StreamAlreadyRead = "Already read";

	/// <summary>What the phone says when a stream read did not reach ScadBuddy.</summary>
	public const string StreamNotSent = "Not sent: tap it again";

	/// <summary>What the phone says when ScadBuddy refused a stream read with a 4xx, which a new tap may not change.</summary>
	public const string StreamRefused = "Not sent: ScadBuddy refused this read. Tap it again, or go on with the next tag";

	/// <summary>
	/// How a stream call ends (plan Rulings T6-1, T6-5). The person's Cancel ends it
	/// <c>cancelled</c>. Done, or any end after a <c>call-read</c> post went out
	/// (<paramref name="posted"/>, answered or not), ends it done, and core keeps its own count of
	/// the reads (T1-3). With no post: core's end is <c>ended</c>, tags tapped but none sent is
	/// <c>not_sent</c>, and no tap is <c>no_tag</c>.
	/// </summary>
	public static JsonObject StreamEnd(bool cancelledByPerson, bool done, bool posted, bool tapped, bool ended, int reads) =>
		cancelledByPerson ? Failed("cancelled: the person stopped the read on the phone")
		: done || posted ? StreamResult(reads)
		: ended ? Failed(CallStopped(false, true))
		: tapped ? Failed("not_sent: tags were tapped, but no read reached ScadBuddy before the deadline")
		: Failed("no_tag: no tag was tapped before the deadline");

	/// <summary>
	/// An nfc.read's args (#8778): <c>{}</c> is one read; <c>{stream: true, title?}</c> reads tag after
	/// tag until the person presses Done, with a title of 1 to 80 characters and no control
	/// character, as core checks them (devices <c>streamArgsOf</c>). Any other value is <c>Bad</c>.
	/// </summary>
	public static (bool Stream, string? Title, string? Bad) ReadArgs(JsonObject args)
	{
		const string bad = "bad_args: nfc.read takes {} or {stream: true, title?}";
		if (args.Count == 0) return (false, null, null);
		if (args["stream"] is not JsonValue s || !s.TryGetValue<bool>(out var stream) || !stream) return (false, null, bad);
		string? title = null;
		foreach (var (key, value) in args)
		{
			if (key == "stream") continue;
			if (key != "title" || value is not JsonValue v || !v.TryGetValue<string>(out title)) return (false, null, bad);
			var runes = title.EnumerateRunes().ToList();
			if (runes.Count is < 1 or > StreamTitleMax || runes.Any(Rune.IsControl)) return (false, null, bad);
		}
		return (true, title, null);
	}

	/// <summary>The stream route that takes one tag's read (core's devices <c>callRead</c>).</summary>
	public static string CallReadPath(string call) => "/api/v1/devices/call-read?call=" + call;

	/// <summary>The stream route that takes the person's choice (core's devices <c>callAnswer</c>).</summary>
	public static string CallAnswerPath(string call) => "/api/v1/devices/call-answer?call=" + call;

	/// <summary>
	/// <c>call-read</c>'s body: <c>{read: {blob_key, uid, tech, complete, missing_blocks}}</c>, the read
	/// a single read's result holds (plan Ruling T1-1).
	/// </summary>
	public static JsonObject StreamRead(string blobKey, string uid, string tech, IReadOnlyList<int> missing) =>
		new() { ["read"] = ReadOf(blobKey, uid, tech, missing) };

	/// <summary>
	/// <c>call-read</c>'s answer, <c>{read_id, say: {text, detail?}, ask?: {id, question, options}}</c>,
	/// or null when it is not one (a proxy's page, a field of another type, an ask without 2 to 4
	/// options).
	/// </summary>
	public static StreamReply? ReplyOf(JsonNode? body)
	{
		static string? Str(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) && s.Length > 0 ? s : null;
		if (body is not JsonObject o || Str(o["read_id"]) is not { } readId || o["say"] is not JsonObject say || Str(say["text"]) is not { } text) return null;
		string? detail = null;
		if (say["detail"] is { } d)
		{
			if (d is not JsonValue dv || !dv.TryGetValue<string>(out var given)) return null;
			detail = given.Length > 0 ? given : null;
		}
		StreamAsk? ask = null;
		if (o["ask"] is { } a)
		{
			if (a is not JsonObject ao || Str(ao["id"]) is not { } id || Str(ao["question"]) is not { } question || ao["options"] is not JsonArray options) return null;
			var texts = options.Select(Str).ToList();
			if (texts.Count is < 2 or > 4 || texts.Any(t => t is null)) return null;
			ask = new StreamAsk(readId, id, question, texts.Select(t => t!).ToList());
		}
		return new StreamReply(readId, text, detail, ask);
	}

	/// <summary>
	/// A stream call's end when the person pressed Done: <c>{outcome: "done", result: {reads}}</c>.
	/// Core keeps its own count of the call's reads (plan Ruling T1-3).
	/// </summary>
	public static JsonObject StreamResult(int reads) =>
		new() { ["outcome"] = "done", ["result"] = new JsonObject { ["reads"] = reads } };

	/// <summary><c>call-answer</c>'s body: the option (from 0) the person chose for the ask of a read.</summary>
	public static JsonObject AnswerBody(string readId, string askId, int option) =>
		new() { ["read_id"] = readId, ["ask_id"] = askId, ["option"] = option };

	/// <summary>
	/// Why a read that ended (by its last tap, or at the deadline) is not sent, or null to send it.
	/// A MIFARE Classic read cut short is sent: its <c>missing_blocks</c> say it is partial. An
	/// NDEF read whose last tap failed holds no records worth sending: it is a failed call.
	/// </summary>
	public static string? UnsentRead(bool classic, string? lostError) =>
		lostError is null || classic ? null : "tag_lost: the tag moved before its records were read";

	/// <summary>
	/// The last tap an nfc.write saw before its deadline. <c>Guarded</c>: the screen asked whether to
	/// write over a tag's data, and the person did not say yes (#8068). <c>Confirmed</c>: the person
	/// pressed "Write over it", and the tag was not tapped again.
	/// </summary>
	public enum WriteTap { None, Classic, Lost, Written, Guarded, Confirmed }

	/// <summary>
	/// #8068: what an nfc.write does with one tap (<see cref="OverwriteConsent.Tap"/>). <c>Write</c>
	/// writes it; <c>Ask</c> shows the question; <c>WaitForAnswer</c> and <c>OtherTag</c> write
	/// nothing and wait for the next tap; <c>Kept</c> ends the call <see cref="OverwriteKept"/>.
	/// </summary>
	public enum OverwriteStep { Write, Ask, WaitForAnswer, OtherTag, Kept }

	/// <summary>
	/// The tap an nfc.write names at its deadline. An open question, not yet answered with "Write
	/// over it", is <c>Guarded</c>. When the last tap was the tap asked about (<c>Guarded</c>) and the
	/// person then pressed "Write over it" (<paramref name="confirmed"/>), it is <c>Confirmed</c>.
	/// </summary>
	public static WriteTap LastWriteTap(bool written, bool waiting, bool confirmed, WriteTap last) =>
		written ? WriteTap.Written
		: waiting ? WriteTap.Guarded
		: confirmed && last == WriteTap.Guarded ? WriteTap.Confirmed
		: last;

	/// <summary>The error of an nfc.write that the person stopped with "Keep the tag".</summary>
	public const string OverwriteKept = "overwrite_not_confirmed: the person chose to keep the tag's data on the phone; nothing was written";

	/// <summary>What the phone's screen says after "Write over it".</summary>
	public const string OverwriteTapAgain = "Lift the tag and tap the same tag again to write it.";

	/// <summary>
	/// What an nfc.write would replace on a tag (#8068). <c>RawData</c> (#9566): the tag reads as
	/// blank, but its memory holds data outside an NDEF message (<see cref="TagMemory"/>).
	/// </summary>
	public enum WriteHolds { None, OpenPrintTag, OtherData, RawData }

	/// <summary>The OpenPrintTag record's media type (tools/go/core/internal/openprinttag <c>MediaType</c>).</summary>
	public const string OpenPrintTagMedia = "application/vnd.openprinttag";

	/// <summary>
	/// #8068: what a tag holds that an nfc.write would replace. <paramref name="records"/> are the
	/// tag's records as NfcBridge reads them (<c>NdefWire.Parse</c>), and <paramref name="wanted"/> is
	/// the records to write, read the same way, as JSON. A blank tag (no record, or only empty ones)
	/// and a tag that already holds the records to write are <c>None</c>. Core sends records only, so
	/// the app cannot know which spool a record is of: any other record is data the write replaces.
	/// A blank tag whose raw memory holds other data (<paramref name="rawData"/>,
	/// <see cref="TagMemory.HoldsRawData"/>) is <c>RawData</c> (#9566).
	/// </summary>
	public static WriteHolds WriteGuard(JsonArray records, string wanted, bool rawData = false)
	{
		if (records.ToJsonString() == wanted) return WriteHolds.None;
		static string? Str(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
		var held = records.Where(r => r is not JsonObject o || Str(o["recordType"]) != "empty").ToList();
		if (held.Count == 0) return rawData ? WriteHolds.RawData : WriteHolds.None;
		var openPrintTag = held.Any(r => r is JsonObject o && string.Equals(Str(o["mediaType"])?.Trim(), OpenPrintTagMedia, StringComparison.OrdinalIgnoreCase));
		return openPrintTag ? WriteHolds.OpenPrintTag : WriteHolds.OtherData;
	}

	/// <summary>
	/// The question the phone's screen asks, with the buttons "Write over it" and "Keep the tag", when a tag holds data.
	/// The backup holds the tag's records only, so for <c>RawData</c> it says the backup does not keep that data.
	/// </summary>
	public static string OverwriteAsk(WriteHolds holds) => holds switch
	{
		WriteHolds.OpenPrintTag => "This tag holds OpenPrintTag data. Its backup is kept.",
		WriteHolds.RawData => "This tag holds data outside an NDEF message, maybe another app's. Its backup does not keep that data.",
		_ => "This tag holds data that the write would replace. Its backup is kept.",
	} + " Write over it, or keep the tag as it is?";

	/// <summary>The error of an nfc.write whose deadline came: what its last tap was says why.</summary>
	public static string WriteTimedOut(WriteTap last) => last switch
	{
		WriteTap.Written => "no_read_back: the tag was written, but not read back before the deadline",
		WriteTap.Guarded => "overwrite_not_confirmed: the tag holds data, and the person did not choose to write over it on the phone; nothing was written",
		WriteTap.Confirmed => "overwrite_not_tapped: the person chose to write over the tag on the phone, but the tag was not tapped again before the deadline; nothing was written",
		WriteTap.Classic => "bambu_tag: the last tag tapped was MIFARE Classic, such as a Bambu spool's; ScadBuddy never writes one",
		WriteTap.Lost => "tag_lost: the tag moved before it was written",
		_ => "no_tag: no tag was tapped before the deadline",
	};

	/// <summary>The error of a call stopped before its deadline's margin, or at it: who or what stopped it.</summary>
	public static string CallStopped(bool byPerson, bool ended) =>
		byPerson ? "cancelled: the person stopped the call on the phone"
		: ended ? "ended: the call ended before the phone was done"
		: "timeout: the call's deadline came before the phone was done";

	/// <summary>The error of an nfc.write stopped after its backup and before it wrote: nothing was written.</summary>
	public static string WriteStopped(bool byPerson, bool ended) =>
		byPerson ? "cancelled: the person stopped the write on the phone; nothing was written"
		: ended ? "ended: the call ended before the write; nothing was written"
		: "timeout: the call's deadline came before the write; nothing was written";

	/// <summary>The error of an nfc.write stopped while its read-back went up: the tag holds the new records.</summary>
	public static string WrittenNotSent(bool byPerson, bool ended) =>
		"written_not_sent: the tag was written, but its read-back was not sent: " +
		(byPerson ? "the person stopped the call on the phone" : ended ? "the call ended" : "the call's deadline came");

	/// <summary>A failed call's result. The error starts with its code, as <c>no_tag: …</c>.</summary>
	public static JsonObject Failed(string error) => new() { ["outcome"] = "error", ["error"] = Cut(error, ErrorMax) };

	/// <summary>The code of an error (its text before the first colon): what telemetry may carry.</summary>
	public static string CodeOf(string error)
	{
		var code = error.Split(':', 2)[0].Trim();
		return Regex.IsMatch(code, "^[a-z_]{1,40}$") ? code : "error";
	}

	static readonly Regex External = new("^[a-z0-9][a-z0-9.-]{0,62}:[A-Za-z0-9_.-]{1,63}$", RegexOptions.CultureInvariant);
	static readonly Regex LowerHex = new("^(?:[0-9a-f]{2})*$", RegexOptions.CultureInvariant);
	static readonly Regex Lang = new("^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8}){0,4}$", RegexOptions.CultureInvariant);
	static readonly Regex Media = new("^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$", RegexOptions.CultureInvariant);

	/// <summary>
	/// An nfc.write's records, or null and why. Core sends only the records it parsed strictly
	/// (devices/ndef.go); the app checks them again, so a record of another shape is never
	/// written: text, url, absolute-url, mime, an external type, or empty, with only their keys.
	/// </summary>
	public static JsonArray? WriteRecords(JsonObject args, out string? error)
	{
		error = null;
		if (args.Count != 1 || args["records"] is not JsonArray records || records.Count is < 1 or > 16)
		{
			error = "bad_args: nfc.write takes {records} with 1 to 16 records";
			return null;
		}
		for (var i = 0; i < records.Count; i++)
		{
			var issue = records[i] is JsonObject r ? RecordIssue(r) : "not an object";
			if (issue is null) continue;
			error = $"bad_args: record {i}: {issue}";
			return null;
		}
		return (JsonArray)records.DeepClone();
	}

	static string? RecordIssue(JsonObject r)
	{
		string? Str(string key) => r[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
		var type = Str("recordType");
		if (type is null) return "no recordType";
		var data = type == "mime" || External.IsMatch(type);
		string[] keys = type switch
		{
			"text" => ["recordType", "text", "lang", "encoding"],
			"url" or "absolute-url" => ["recordType", "text"],
			"empty" => ["recordType"],
			"mime" => ["recordType", "mediaType", "text", "hex"],
			_ when data => ["recordType", "text", "hex"],
			_ => [],
		};
		if (keys.Length == 0) return $"type {type} is not one the app writes";
		foreach (var (key, value) in r)
		{
			if (!keys.Contains(key)) return $"a {type} record takes no key {key}";
			if (value is not JsonValue v || !v.TryGetValue<string>(out _)) return $"{key} is not a string";
		}
		if (type is ("text" or "url" or "absolute-url") && Str("text") is null) return $"a {type} record needs text";
		if (type == "mime" && (Str("mediaType") is not { } media || !Media.IsMatch(media))) return "a mime record needs a mediaType";
		if (data && (Str("text") is null) == (Str("hex") is null)) return $"a {type} record holds exactly one of text and hex";
		if (Str("hex") is { } hex && !LowerHex.IsMatch(hex)) return "hex is lower-case hex bytes";
		if (Str("lang") is { } lang && !Lang.IsMatch(lang)) return "lang is a language tag";
		if (Str("encoding") is { } encoding && encoding is not ("utf-8" or "utf-16")) return "encoding is utf-8 or utf-16";
		if (type is ("url" or "absolute-url") && !Uri.TryCreate(Str("text"), UriKind.Absolute, out _)) return "a URI record holds an absolute URI";
		return null;
	}

	static string Cut(string text, int max) => text.Length <= max ? text : text[..max];
}

/// <summary>
/// One read of the open calls at a time, per socket: a request while a read runs makes that
/// read run once more when it ends, so a resync during a read is never lost and the reads do
/// not pile up.
/// </summary>
public sealed class CatchUpGate
{
	readonly object gate = new();
	bool running, again;

	/// <summary>True when the caller starts a read now; false when one runs, which then reads once more.</summary>
	public bool Request()
	{
		lock (gate)
		{
			if (running) { again = true; return false; }
			running = true;
			return true;
		}
	}

	/// <summary>The read ended: true when it reads again (a request came during it); false frees the gate.</summary>
	public bool Next()
	{
		lock (gate)
		{
			if (again) { again = false; return true; }
			running = false;
			return false;
		}
	}
}

/// <summary>
/// #8068: the person's consent to an nfc.write over a tag's data. Only the button "Write over it"
/// on the call's screen is consent; a second tap is not, so a tag that leaves the field and comes
/// back is never written by chance. Once the screen asked about a tag, every other tag is refused,
/// and the tag asked about is written only after "Write over it" and only while it holds the
/// records the person was asked about. "Keep the tag" ends the call. The screen's buttons answer on
/// the UI thread while the call's loop taps on another, so every member takes the lock.
/// </summary>
public sealed class OverwriteConsent
{
	readonly object gate = new();
	string? askedUid, askedRecords;
	bool confirmed, kept;

	/// <summary>True while the screen asks and the person has not answered "Write over it".</summary>
	public bool Waiting
	{
		get { lock (gate) return askedUid is not null && !confirmed && !kept; }
	}

	/// <summary>True once the person answered "Write over it" to the open question about the tag's records.</summary>
	public bool Confirmed
	{
		get { lock (gate) return askedUid is not null && confirmed && !kept; }
	}

	/// <summary>True once the person answered "Keep the tag".</summary>
	public bool Kept
	{
		get { lock (gate) return kept; }
	}

	/// <summary>True when the screen asked about another tag than <paramref name="uid"/>: the call reads nothing of it.</summary>
	public bool Refuses(string uid)
	{
		lock (gate) return askedUid is not null && uid != askedUid;
	}

	/// <summary>
	/// The step for a tap of <paramref name="uid"/> whose records (as JSON) are
	/// <paramref name="records"/> and hold <paramref name="holds"/> (<see cref="DeviceProtocol.WriteGuard"/>).
	/// </summary>
	public DeviceProtocol.OverwriteStep Tap(string uid, string records, DeviceProtocol.WriteHolds holds)
	{
		lock (gate)
		{
			if (kept) return DeviceProtocol.OverwriteStep.Kept;
			if (askedUid is null)
			{
				if (holds == DeviceProtocol.WriteHolds.None) return DeviceProtocol.OverwriteStep.Write;
				(askedUid, askedRecords) = (uid, records);
				return DeviceProtocol.OverwriteStep.Ask;
			}
			if (uid != askedUid) return DeviceProtocol.OverwriteStep.OtherTag;
			if (records != askedRecords)
			{
				// The tag changed since the question: the answer was about other data.
				(askedRecords, confirmed) = (records, false);
				return holds == DeviceProtocol.WriteHolds.None ? DeviceProtocol.OverwriteStep.Write : DeviceProtocol.OverwriteStep.Ask;
			}
			return confirmed ? DeviceProtocol.OverwriteStep.Write : DeviceProtocol.OverwriteStep.WaitForAnswer;
		}
	}

	/// <summary>The person's answer: true is "Write over it", false is "Keep the tag". With no open question, or after "Keep the tag", it changes nothing.</summary>
	public void Answer(bool yes)
	{
		lock (gate)
		{
			if (askedUid is null || kept) return;
			if (yes) confirmed = true;
			else kept = true;
		}
	}
}

/// <summary>
/// #9585: the backup an nfc.write took, a <c>tag_dump</c> upload. A tap of the same UID whose records
/// did not change uses that backup again, so the taps while the screen asks, and the tap that writes
/// after "Write over it", upload no more dumps. A tap of another UID, or a tag whose records changed,
/// needs a backup of its own. <c>DeviceMethods.NfcWrite</c>'s call loop takes each tap through <see cref="Tap"/>.
/// </summary>
public sealed class WriteBackup
{
	string? uid, records, key;

	/// <summary>
	/// One tap of an nfc.write: <paramref name="upload"/> backs the tag up when no backup holds
	/// <paramref name="records"/> of <paramref name="uid"/>, then <paramref name="consent"/> gives the
	/// tap's step. An upload that throws takes no step and keeps no backup.
	/// </summary>
	public async Task<(string Backup, DeviceProtocol.OverwriteStep Step)> Tap(
		OverwriteConsent consent, string uid, string records, DeviceProtocol.WriteHolds holds, Func<Task<string>> upload)
	{
		var backup = KeyFor(uid, records);
		if (backup is null)
		{
			backup = await upload();
			Took(uid, records, backup);
		}
		return (backup, consent.Tap(uid, records, holds));
	}

	/// <summary>The key of the backup of <paramref name="uid"/> that holds <paramref name="records"/> (as JSON), or null when the tap needs a new backup.</summary>
	public string? KeyFor(string uid, string records) => uid == this.uid && records == this.records ? key : null;

	/// <summary>Keeps <paramref name="key"/> as the backup of <paramref name="uid"/> that holds <paramref name="records"/>.</summary>
	public void Took(string uid, string records, string key) => (this.uid, this.records, this.key) = (uid, records, key);
}

/// <summary>
/// #8778: the UIDs a stream call has sent, so a tag tapped again in the same call is not read and
/// sent again. A tap whose read did not reach ScadBuddy, or reached it partial, is forgotten, so
/// the next tap of that tag reads and sends it.
/// </summary>
public sealed class StreamSeen
{
	readonly HashSet<string> sent = new(StringComparer.OrdinalIgnoreCase);

	/// <summary>True when the call has not sent <paramref name="uid"/>: the tap reads it, and the UID counts as sent from now.</summary>
	public bool Take(string uid) => sent.Add(uid);

	/// <summary>The read of <paramref name="uid"/> failed, or was partial: the next tap of it sends again.</summary>
	public void Forget(string uid) => sent.Remove(uid);
}

/// <summary>
/// #8778: the choices a stream call's reads ask for. One shows at a time; a choice that comes while
/// another is open waits behind it, in the order the reads came. The screen's buttons answer on the
/// UI thread while the call's loop reads on another, so every member takes the lock.
/// </summary>
public sealed class StreamAsks
{
	readonly object gate = new();
	readonly LinkedList<StreamAsk> waiting = new();
	StreamAsk? open;

	/// <summary>Takes a read's choice: true when the screen shows it now, false when it waits behind the open one.</summary>
	public bool Offer(StreamAsk ask)
	{
		lock (gate)
		{
			if (open is null)
			{
				open = ask;
				return true;
			}
			waiting.AddLast(ask);
			return false;
		}
	}

	/// <summary>The open choice was sent: the next one to show, or null when none waits.</summary>
	public StreamAsk? Answered()
	{
		lock (gate)
		{
			open = waiting.First?.Value;
			if (open is not null) waiting.RemoveFirst();
			return open;
		}
	}

	/// <summary>The choice the screen shows, or null. A choice whose answer was not sent stays open.</summary>
	public StreamAsk? Open
	{
		get { lock (gate) return open; }
	}
}

/// <summary><c>call-read</c>'s answer: the read's id, what the phone says, and at most one choice.</summary>
public sealed record StreamReply(string ReadId, string Say, string? Detail, StreamAsk? Ask);

/// <summary>A choice of a stream read: its read, its id, its question and its 2 to 4 options.</summary>
public sealed record StreamAsk(string ReadId, string Id, string Question, IReadOnlyList<string> Options);

/// <summary>
/// A pairing: the origin it belongs to, the device's id, its token and its hard cap, and the
/// alias of its Keystore renewal key when core keeps the key's public half (#10853), else null.
/// <c>AwayOrigin</c> is the origin tried when <c>Origin</c> gives no answer (#8709), else null.
/// </summary>
public sealed record Pairing(string Origin, string DeviceId, string Token, DateTimeOffset HardCapAt, string? KeyAlias = null, string? AwayOrigin = null);

/// <summary>What a realtime socket frame means to the device.</summary>
public abstract record Frame
{
	public static readonly Frame Ignored = new IgnoredFrame();
	public static readonly Frame Ping = new PingFrame();
	public static readonly Frame Resync = new ResyncFrame();
	public static readonly Frame Subscribed = new SubscribedFrame();
}

/// <summary>Core lost track of what the socket follows: the device reads its state again.</summary>
public sealed record ResyncFrame : Frame;

/// <summary>Core follows the device's own topic for this socket: the device reads its open calls.</summary>
public sealed record SubscribedFrame : Frame;

/// <summary>task.changed: a task the device may follow moved to <paramref name="State"/>.</summary>
public sealed record TaskChange(string TaskId, string State) : Frame;

/// <summary>A frame the device does nothing with.</summary>
public sealed record IgnoredFrame : Frame;

/// <summary>The socket's keepalive: the device answers with <see cref="DeviceProtocol.Pong"/>.</summary>
public sealed record PingFrame : Frame;

/// <summary>device.call_requested for this device: a call to run before its deadline.</summary>
public sealed record CallRequest(string Call, string Method, JsonObject Args, DateTimeOffset Deadline) : Frame;

/// <summary>device.call_done or device.call_failed for this device: core ended the call.</summary>
public sealed record CallEnded(string Call) : Frame;
