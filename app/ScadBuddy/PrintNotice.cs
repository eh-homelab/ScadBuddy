using System.Text.Json;
using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>A progress bar of a notice.</summary>
public sealed record NoticeProgress(string Label, int Value, int Max);

/// <summary>
/// What a printer has to say (#11911), as core's <c>GET /api/v1/devices/notices</c> gives it: a
/// Gooey <c>notification</c> surface from the package that the web's bell runs
/// (<c>tools/go/gooeypages/printers</c>). Which printers have one, and the words, are decided
/// there; the phone only draws it.
/// </summary>
/// <param name="Id">The surface's id: a later read brings the same notice up to date.</param>
/// <param name="Attention">A person has to look, so the phone may make a sound.</param>
/// <param name="News">The same for as long as the notice says the same thing, a print's progress aside.</param>
/// <param name="Path">The web page that a tap opens.</param>
public sealed record PrintNotice(string Id, bool Attention, string News, string Path, string Title, string Body, NoticeProgress? Progress)
{
	/// <summary>The notices of an answer, or null when it is not one. A surface that is no notification is left out.</summary>
	public static NoticesRead? ReadOf(string body)
	{
		try
		{
			var answer = JsonNode.Parse(body);
			if (answer?["notices"] is not JsonArray list) return null;
			var unread = answer["unread"] is JsonArray ids ? ids.Select(id => id?.GetValue<string>()).OfType<string>().ToList() : [];
			return new(list.Select(One).OfType<PrintNotice>().ToList(), unread);
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException or FormatException) { return null; }
	}

	static PrintNotice? One(JsonNode? entry)
	{
		var snapshot = entry?["snapshot"];
		var id = entry?["id"]?.GetValue<string>();
		if (string.IsNullOrEmpty(id) || snapshot?["surface"]?["kind"]?.GetValue<string>() != "notification") return null;
		// Gooey's notification: the first text is the title and the second the body, and at most
		// one progress bar (its docs/specs/2026-12-19-role-set-v1.md, "Notification shape").
		var texts = new List<string>();
		NoticeProgress? progress = null;
		void Walk(JsonNode? node)
		{
			switch (node?["role"]?.GetValue<string>())
			{
				case "text":
					texts.Add(Name(node));
					break;
				case "progress":
					if (Int(node["value"]) is { } value) progress = new NoticeProgress(Name(node), value, Int(node["hints"]?["max"]) ?? 100);
					break;
			}
			if (node?["children"] is JsonArray children)
				foreach (var child in children) Walk(child);
		}
		Walk(snapshot["node"]);
		if (texts.Count == 0 || texts[0].Length == 0) return null;
		return new PrintNotice(id, entry!["attention"]?.GetValue<bool>() ?? false, entry["news"]?.GetValue<string>() ?? "",
			entry["path"]?.GetValue<string>() ?? "", texts[0], texts.ElementAtOrDefault(1) ?? "", progress);
	}

	// Empty fields are left out of the JSON.
	static string Name(JsonNode node) => node["name"]?.GetValue<string>() ?? "";

	// A TypedValue in the proto JSON mapping: a 64-bit integer is a string.
	static int? Int(JsonNode? value) =>
		int.TryParse(value?["intValue"]?.GetValue<string>(), out var n) ? n : null;

	/// <summary>
	/// The page <paramref name="path"/> names, on the web view's own origin, or null: a path with
	/// one slash first, so it can name no other host.
	/// </summary>
	public static Uri? PageOf(string? path) =>
		path is ['/', not ('/' or '\\'), ..] or "/" && Uri.TryCreate(path, UriKind.Relative, out var page) ? page : null;
}

/// <summary>One read of the notices.</summary>
/// <param name="Unread">The ids of the printers whose state could not be read. What the phone shows of them stays.</param>
public sealed record NoticesRead(List<PrintNotice> Notices, List<string> Unread)
{
	public static readonly NoticesRead None = new([], []);
}

/// <summary>What to do with a notice's notification.</summary>
public enum NoticeStep
{
	/// <summary>It says something new: post it afresh, so that it alerts as its channel does.</summary>
	Post,
	/// <summary>It is on the screen and says the same thing: bring its progress up to date, silently.</summary>
	Update,
	/// <summary>The person swiped it away, and it says nothing new.</summary>
	Leave,
}

/// <summary>
/// What was posted for each notice, by its id: the <see cref="PrintNotice.News"/> of it. It is
/// kept across processes, so a notice that was swiped away does not come back when Android starts
/// the app again.
/// </summary>
public sealed class NoticesSaid
{
	readonly Dictionary<string, string> said;

	NoticesSaid(Dictionary<string, string> said) => this.said = said;

	public static NoticesSaid Of(string? stored)
	{
		try { return new(JsonSerializer.Deserialize<Dictionary<string, string>>(stored ?? "{}") ?? []); }
		catch (JsonException) { return new([]); }
	}

	public string Stored => JsonSerializer.Serialize(said);

	/// <summary>What to do with <paramref name="notice"/>, which is <paramref name="shown"/> or not.</summary>
	public NoticeStep StepFor(PrintNotice notice, bool shown) =>
		!said.TryGetValue(notice.Id, out var news) || news != notice.News ? NoticeStep.Post : shown ? NoticeStep.Update : NoticeStep.Leave;

	public void Posted(PrintNotice notice) => said[notice.Id] = notice.News;

	/// <summary>
	/// Forgets the notices that a read no longer has, and answers their ids. A printer that could
	/// not be read keeps its own: forgotten, one that was swiped away would come back with a sound.
	/// </summary>
	public List<string> Over(NoticesRead read)
	{
		var gone = said.Keys.Except(read.Notices.Select(n => n.Id)).Except(read.Unread).ToList();
		foreach (var id in gone) said.Remove(id);
		return gone;
	}
}
