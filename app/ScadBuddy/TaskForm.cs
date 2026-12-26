using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>
/// The pure part of the native task screens (#8574, spec
/// docs/superpowers/specs/2026-11-28-native-task-screens-design.md §6.4): a task as core's
/// device task routes send it, the control each schema field takes, the answer the controls
/// give, and the context blocks. It uses no MAUI or Android type, so ScadBuddy.Tests compiles
/// this file on its own (net10.0). The rules follow the web form (#8181,
/// frontend/src/lib/flowInputs.ts, components/flows/ContextBlocks.tsx).
/// </summary>
public static class TaskForm
{
	/// <summary>The string formats a text entry draws: none, email, date and date-time.</summary>
	static readonly string?[] Formats = [null, "email", "date", "date-time"];
	static readonly string[] Scalars = ["string", "number", "integer", "boolean"];
	static readonly string[] States = ["open", "answered", "cancelled", "expired", "ended"];

	/// <summary>A task from core's JSON, or null when the object is not one.</summary>
	public static DeviceTask? TaskOf(JsonObject o)
	{
		try
		{
			var id = Str(o, "id");
			var run = Str(o, "run_id");
			var title = Str(o, "title");
			var state = Str(o, "state");
			// No run_id: a task of an entry the assistant parked on its owner (#9275).
			if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(title) || state is null || !States.Contains(state)) return null;
			if (o["schema"] is not JsonObject schema) return null;
			var context = o["context"] as JsonArray ?? [];
			return new DeviceTask(
				id, run, title, (JsonObject)schema.DeepClone(), (JsonArray)context.DeepClone(),
				Str(o, "place"), Str(o, "ui"), state,
				o["native"] is JsonValue n && n.TryGetValue<bool>(out var native) && native,
				Str(o, "fallback_url") ?? "/station",
				(o["context_view"] as JsonArray)?.DeepClone() as JsonArray);
		}
		catch (InvalidOperationException)
		{
			return null;
		}
	}

	/// <summary>The nesting <see cref="ListOf"/> parses. Deeper text is no list.</summary>
	public const int ListDepth = 64;
	static readonly JsonDocumentOptions ListOptions = new() { MaxDepth = ListDepth };

	/// <summary>The tasks of <c>GET /devices/tasks</c>'s answer; a task of another shape is left out. Null when the text is no list.</summary>
	public static List<DeviceTask>? ListOf(string text) => ListOf(text, out _);

	/// <summary>As <see cref="ListOf(string)"/>, and how many items it left out (0 when the text is no list).</summary>
	public static List<DeviceTask>? ListOf(string text, out int dropped)
	{
		dropped = 0;
		try
		{
			if (JsonNode.Parse(text, documentOptions: ListOptions) is not JsonObject o || o["tasks"] is not JsonArray tasks) return null;
			var list = tasks.Select(ItemOf).OfType<DeviceTask>().ToList();
			dropped = tasks.Count - list.Count;
			return list;
		}
		catch (JsonException) { return null; }
	}

	/// <summary>One item of the list as a task, or null when <see cref="ListOf"/> leaves it out.</summary>
	static DeviceTask? ItemOf(JsonNode? item) => item is JsonObject o ? TaskOf(o) : null;

	/// <summary>
	/// The shape of a list answer, for the reload's log (#9077): <c>empty</c>,
	/// <c>not_json</c> (with the byte it stopped at), <c>too_deep</c>, <c>not_object</c>,
	/// <c>no_tasks_array</c>, <c>items_invalid</c> (an item is one that <see cref="ListOf(string)"/>
	/// leaves out), or <c>ok</c>. It names no field and no value. The reload reads it only when
	/// <see cref="ListOf(string)"/> took no list; it logs the items left out of a list it took
	/// as <c>dropped</c>.
	/// </summary>
	public static string ListShape(string text)
	{
		if (string.IsNullOrWhiteSpace(text)) return "empty";
		if (TooDeep(text)) return "too_deep";
		try
		{
			if (JsonNode.Parse(text, documentOptions: ListOptions) is not JsonObject o) return "not_object";
			if (o["tasks"] is not JsonArray tasks) return "no_tasks_array";
			return tasks.All(t => ItemOf(t) is not null) ? "ok" : "items_invalid";
		}
		catch (JsonException e) { return $"not_json@{e.LineNumber}:{e.BytePositionInLine}"; }
	}

	/// <summary>
	/// Whether the text opens an object or an array deeper than <see cref="ListDepth"/> before it
	/// stops being JSON. A reader counts the nesting; no exception text is read.
	/// </summary>
	static bool TooDeep(string text)
	{
		// The bytes go in a pooled buffer, so a large answer does not allocate a copy.
		var buffer = ArrayPool<byte>.Shared.Rent(Encoding.UTF8.GetMaxByteCount(text.Length));
		try
		{
			var length = Encoding.UTF8.GetBytes(text.AsSpan(), buffer.AsSpan());
			// The reader's own limit is above ListDepth, so the count finds the deep level first.
			var reader = new Utf8JsonReader(buffer.AsSpan(0, length), new JsonReaderOptions { MaxDepth = ListDepth * 2 });
			try
			{
				while (reader.Read())
				{
					if (reader.TokenType is JsonTokenType.StartObject or JsonTokenType.StartArray && reader.CurrentDepth >= ListDepth) return true;
				}
			}
			catch (JsonException) { }
			return false;
		}
		finally
		{
			ArrayPool<byte>.Shared.Return(buffer);
		}
	}

	/// <summary>One task's answer (<c>GET /devices/task</c>), or null.</summary>
	public static DeviceTask? OneOf(string text)
	{
		try { return JsonNode.Parse(text) is JsonObject o ? TaskOf(o) : null; }
		catch (JsonException) { return null; }
	}

	/// <summary>
	/// The controls of a task's schema, in its order, or null when one field is not one the app
	/// draws (then the phone opens the web screen, never a half form). The server says so first
	/// (<c>native</c>); this is the second guard.
	/// </summary>
	public static IReadOnlyList<FieldSpec>? Fields(JsonObject schema)
	{
		try
		{
			if (Str(schema, "type") is { } type && type != "object") return null;
			var properties = schema["properties"] as JsonObject ?? [];
			var required = (schema["required"] as JsonArray ?? []).Select(r => r is JsonValue v && v.TryGetValue<string>(out var s) ? s : null).ToHashSet();
			var fields = new List<FieldSpec>();
			foreach (var (name, node) in properties)
			{
				if (node is not JsonObject prop) return null;
				var field = FieldOf(name, prop, required.Contains(name));
				if (field is null) return null;
				fields.Add(field);
			}
			return fields;
		}
		catch (InvalidOperationException) { return null; }
	}

	static FieldSpec? FieldOf(string name, JsonObject prop, bool required)
	{
		var type = Str(prop, "type");
		var label = Str(prop, "title") is { Length: > 0 } title ? title : name.Replace('_', ' ');
		var spec = new FieldSpec(name, label, ControlKind.Text, required, prop["default"]?.DeepClone(), null, Num(prop, "minimum"), Num(prop, "maximum"), null, null)
		{
			Type = type ?? "",
			Description = Str(prop, "description"),
			// #8787: only false opts out; the server refuses any value that is not a boolean.
			AutoSubmit = prop["x-sb-autosubmit"] is not JsonValue auto || !auto.TryGetValue<bool>(out var on) || on,
		};
		if (prop.ContainsKey("x-sb-widget"))
		{
			var widget = Str(prop, "x-sb-widget");
			return widget switch
			{
				"confirm" when type == "boolean" => spec with { Kind = ControlKind.Confirm },
				"scan" when type == "string" => spec with { Kind = ControlKind.Scan, Expects = (prop["expects"] as JsonObject)?.DeepClone() as JsonObject },
				"photo" when type == "string" => spec with
				{
					Kind = ControlKind.Photo,
					// #9003: a fixed entity, or the scan or entity field whose code names it.
					AttachTo = Str(prop, "attach_to"),
					AttachField = prop["attach_to"] is JsonObject to ? Str(to, "field") : null,
				},
				"entity" when type == "string" && Str(prop, "kind") is "spool" or "location" => spec with { Kind = ControlKind.Entity, EntityKind = Str(prop, "kind") },
				"weight" when type is "number" or "integer" => spec with { Kind = ControlKind.Weight },
				// file, an entity of a library file, and any widget the app does not know.
				_ => null,
			};
		}
		if (prop["enum"] is JsonArray choices)
		{
			if (type is not ("string" or "number" or "integer") || choices.Count == 0 || choices.Any(c => c is not JsonValue)) return null;
			return spec with { Kind = ControlKind.Choice, Enum = (JsonArray)choices.DeepClone() };
		}
		switch (type)
		{
			case "string":
				var format = Str(prop, "format");
				if (!Formats.Contains(format)) return null;
				return spec with { Kind = format switch { "email" => ControlKind.Email, "date" => ControlKind.Date, "date-time" => ControlKind.DateTime, _ => ControlKind.Text } };
			case "boolean":
				return spec with { Kind = ControlKind.Switch };
			case "number" or "integer":
				return spec with { Kind = ControlKind.Number };
			case "array":
				var items = prop["items"] as JsonObject;
				var itemType = items is null ? "string" : Str(items, "type");
				if (itemType is null || !Scalars.Contains(itemType)) return null;
				return spec with { Kind = ControlKind.Lines, ItemType = itemType };
			default:
				return null;
		}
	}

	/// <summary>
	/// The answer the controls give. A control's value is text (what was typed, picked or read),
	/// a bool (a switch), or null. An optional field left empty is left out; a confirm answers
	/// true; a number, a weight and a numeric choice answer a number; lines answer an array.
	/// </summary>
	public static JsonObject Answer(IReadOnlyList<FieldSpec> fields, IReadOnlyDictionary<string, JsonNode?> values)
	{
		var answer = new JsonObject();
		foreach (var field in fields)
		{
			if (field.Kind == ControlKind.Confirm)
			{
				answer[field.Name] = true;
				continue;
			}
			values.TryGetValue(field.Name, out var value);
			if (Typed(field, value) is { } typed) answer[field.Name] = typed;
		}
		return answer;
	}

	/// <summary>
	/// What the phone can tell before it sends: a required field left empty, a number that is
	/// not one, or out of its bounds. The server checks the answer again (its 422 is shown the same way).
	/// </summary>
	public static List<(string Field, string Message)> Check(IReadOnlyList<FieldSpec> fields, IReadOnlyDictionary<string, JsonNode?> values)
	{
		var problems = new List<(string, string)>();
		foreach (var field in fields)
		{
			if (field.Kind is ControlKind.Confirm or ControlKind.Switch) continue;
			values.TryGetValue(field.Name, out var value);
			var text = TextOf(value);
			if (string.IsNullOrWhiteSpace(text))
			{
				if (field.Required) problems.Add((field.Name, $"{field.Label} is needed."));
				continue;
			}
			if (field.Kind is not (ControlKind.Number or ControlKind.Weight)) continue;
			if (!double.TryParse(text.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var number))
			{
				problems.Add((field.Name, "Give a number."));
				continue;
			}
			if (field.Type == "integer" && number != Math.Floor(number))
			{
				problems.Add((field.Name, "Give a whole number."));
				continue;
			}
			if (field.Min is { } min && number < min) problems.Add((field.Name, $"Give at least {Show(min)}."));
			else if (field.Max is { } max && number > max) problems.Add((field.Name, $"Give at most {Show(max)}."));
		}
		return problems;
	}

	static JsonNode? Typed(FieldSpec field, JsonNode? value)
	{
		if (field.Kind == ControlKind.Switch)
			return value is JsonValue v && v.TryGetValue<bool>(out var on) ? on : field.Required ? false : null;
		var text = TextOf(value);
		if (string.IsNullOrWhiteSpace(text)) return null;
		switch (field.Kind)
		{
			case ControlKind.Number or ControlKind.Weight:
				return NumberOf(text.Trim(), field.Type == "integer");
			case ControlKind.Choice:
				return field.Enum!.FirstOrDefault(c => ChoiceText(c) == text)?.DeepClone();
			case ControlKind.Lines:
				var items = new JsonArray();
				foreach (var line in text.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0))
				{
					JsonNode? item = field.ItemType switch
					{
						"number" or "integer" => NumberOf(line, field.ItemType == "integer"),
						"boolean" => line.Equals("true", StringComparison.OrdinalIgnoreCase) ? true : line.Equals("false", StringComparison.OrdinalIgnoreCase) ? false : line,
						_ => line,
					};
					// A line that is not of the item type goes as text: the server says what is wrong with it.
					items.Add(item ?? line);
				}
				return items.Count == 0 ? null : items;
			default:
				return field.Kind is ControlKind.Text ? text : text.Trim();
		}
	}

	static JsonNode? NumberOf(string text, bool integer)
	{
		if (integer && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var whole)) return whole;
		if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)) return number;
		return text;
	}

	static string? TextOf(JsonNode? value) => value is JsonValue v && v.TryGetValue<string>(out var s) ? s : value?.ToJsonString();

	/// <summary>A choice's text, as its button shows it.</summary>
	public static string ChoiceText(JsonNode? choice) =>
		choice is JsonValue v && v.TryGetValue<string>(out var s) ? s : choice?.ToJsonString() ?? "";

	static string Show(double number) => number.ToString(CultureInfo.InvariantCulture);

	/// <summary>A date-time answer: the local time with its offset, as RFC 3339.</summary>
	public static string DateTimeText(DateTime local, TimeSpan offset) =>
		new DateTimeOffset(DateTime.SpecifyKind(local, DateTimeKind.Unspecified), offset).ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture);

	/// <summary>A date answer: the day only.</summary>
	public static string DateText(DateTime day) => day.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

	/// <summary>
	/// The context as the screen draws it: an item with one key of text, entity, image, table,
	/// checklist, expect, print_labels or write_tag is that block, any other is a list of names and values (as the web).
	/// An entity block takes its card from <c>context_view</c>, at the same index.
	/// </summary>
	public static List<ContextBlock> Blocks(DeviceTask task)
	{
		var blocks = new List<ContextBlock>();
		for (var i = 0; i < task.Context.Count; i++)
		{
			if (task.Context[i] is not JsonObject item || item.Count == 0) continue;
			var view = task.ContextView is { } views && i < views.Count ? views[i] as JsonObject : null;
			blocks.Add(BlockOf(item, view, i) ?? Pairs(item));
		}
		return blocks;
	}

	static ContextBlock? BlockOf(JsonObject item, JsonObject? view, int index)
	{
		if (item.Count != 1) return null;
		var (key, value) = item.First();
		try
		{
			switch (key)
			{
				case "text" when value is JsonValue v && v.TryGetValue<string>(out var text):
					return new TextBlock(text);
				case "entity" when value is JsonValue v && v.TryGetValue<string>(out var reference):
					if (view is not null && Str(view, "title") is { Length: > 0 } title)
						return new EntityBlock(reference, Str(view, "kind"), Str(view, "code"), title, Str(view, "subtitle"), Str(view, "rgba"));
					var parts = reference.Split(':', 2);
					var label = view is not null && Str(view, "label") is { Length: > 0 } l ? l : parts.Length == 2 ? $"{parts[0].Replace('_', ' ')} {parts[1]}" : reference;
					return new EntityBlock(reference, parts[0], null, label, null, null);
				case "image" when value is JsonObject image && Str(image, "attachment_id") is { Length: > 0 } attachment:
					return new ImageBlock(Str(image, "entity") ?? "", attachment);
				case "table" when value is JsonObject table && table["columns"] is JsonArray columns && table["rows"] is JsonArray rows:
					var heads = columns.Select(c => c is JsonValue cv && cv.TryGetValue<string>(out var s) ? s : null).ToList();
					if (heads.Contains(null)) return null;
					var cells = new List<string[]>();
					foreach (var row in rows)
					{
						if (row is not JsonArray r || r.Count != heads.Count || r.Any(c => c is JsonObject or JsonArray)) return null;
						cells.Add(r.Select(c => c is null ? "—" : ChoiceText(c)).ToArray());
					}
					return new TableBlock(heads!.ToArray<string>(), cells);
				case "checklist" when value is JsonArray list && list.All(e => e is JsonValue ev && ev.TryGetValue<string>(out _)):
					return new ChecklistBlock(list.Select(e => e!.GetValue<string>()).ToArray());
				case "expect" when value is JsonObject expect && Num(expect, "weight_g") is { } weight:
					var tolerance = Num(expect, "tolerance_g");
					return new ExpectBlock($"Expect {Show(weight)} g{(tolerance is { } t ? $" ± {Show(t)} g" : "")}");
				case "print_labels" when value is JsonArray refs && refs.Count > 0 && refs.All(e => e is JsonValue ev && ev.TryGetValue<string>(out _)):
					return new LabelsBlock(index, refs.Select(e => e!.GetValue<string>()).ToArray());
				case "write_tag" when value is JsonValue v && v.TryGetValue<string>(out var place) && place.StartsWith("location:", StringComparison.Ordinal) && place.Length > "location:".Length:
					return new WriteTagBlock(place["location:".Length..]);
			}
		}
		catch (InvalidOperationException) { }
		return null;
	}

	static PairsBlock Pairs(JsonObject item) =>
		new(item.Select(p => (p.Key, PlainText(p.Value))).ToList());

	/// <summary>A value as text: a list of plain values as they read, anything deeper as JSON.</summary>
	static string PlainText(JsonNode? value)
	{
		if (value is null) return "—";
		if (value is JsonValue v && v.TryGetValue<string>(out var s)) return s;
		if (value is JsonArray list && list.Count > 0 && list.All(e => e is JsonValue)) return string.Join(", ", list.Select(ChoiceText));
		return value.ToJsonString();
	}

	/// <summary>A notification's text: the first entity card's title, or none (spec §6.5).</summary>
	public static string? NotificationText(DeviceTask task) =>
		Blocks(task).OfType<EntityBlock>().FirstOrDefault(b => b.Code is not null)?.Title;

	/// <summary>
	/// The tags of the posted question notifications to cancel (#8788): each one on
	/// <paramref name="channel"/> with <paramref name="id"/> whose task is not in
	/// <paramref name="open"/>, the list core just gave. That includes a question an earlier
	/// process posted, which this process's inbox never knew.
	/// </summary>
	public static List<string> QuestionsToCancel(IEnumerable<(string? Tag, int Id, string? Channel)> posted, int id, string channel, IEnumerable<string> open)
	{
		var keep = open.ToHashSet();
		return posted
			.Where(n => n.Id == id && n.Channel == channel && n.Tag is not null && !keep.Contains(n.Tag))
			.Select(n => n.Tag!)
			.ToList();
	}

	/// <summary>The problems of a 422 <c>invalid-answer</c>, each with its field ("" for the whole answer).</summary>
	public static List<(string Field, string Message)> ProblemsOf(string body)
	{
		try
		{
			if (JsonNode.Parse(body) is not JsonObject o || o["problems"] is not JsonArray problems) return [];
			return problems.OfType<JsonObject>()
				.Select(p => (Str(p, "field") ?? "", Str(p, "message") ?? ""))
				.Where(p => p.Item2.Length > 0).ToList();
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return []; }
	}

	/// <summary>Whether a 403 says this phone may not answer tasks (the setting, or the device's switch).</summary>
	public static bool TasksOff(string body)
	{
		try { return JsonNode.Parse(body) is JsonObject o && Str(o, "reason") == "device_tasks_off"; }
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return false; }
	}

	/// <summary>
	/// A problem's code: core's <c>reason</c>, else the last part of the problem's <c>type</c>
	/// (Python's, such as <c>…/task_does_not_attach_here</c>). Null when the body names none.
	/// </summary>
	public static string? ProblemCode(string body)
	{
		try
		{
			if (JsonNode.Parse(body) is not JsonObject o) return null;
			if (Str(o, "reason") is { Length: > 0 } reason) return reason;
			if (Str(o, "type") is not { Length: > 0 } type || type == "about:blank") return null;
			var last = type[(type.LastIndexOf('/') + 1)..];
			return last.Length > 0 ? last : null;
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return null; }
	}

	/// <summary>#9003 — what a refused photo upload says, by the problem's code; null for a code it does not know.</summary>
	public static string? PhotoRefusal(string? code) => code switch
	{
		"attach_source_unresolved" => "The photo was not kept: the code in the field it goes on names nothing that field takes.",
		"field_not_upload" => "The photo was not kept: that field of the task takes no photo. Open the task again.",
		"not_a_photo" => "The photo was not kept: it is not a JPEG, PNG or WebP image.",
		"task_does_not_attach_here" => "The photo was not kept: the task is closed, or does not put its photo there.",
		"upload_too_large" => "The photo was not kept: it is too large.",
		_ => null,
	};

	/// <summary>#10360 — a print_labels block's button: one label, or how many.</summary>
	public static string LabelsButton(LabelsBlock block) =>
		block.Refs.Length == 1 ? "Print label" : $"Print {block.Refs.Length} labels";

	/// <summary>
	/// #10365 — a write_tag block's page: the place's own page on the web view's origin, with
	/// <c>?write=tag</c>, which opens the write at once. The page takes an id or a code.
	/// </summary>
	public static string WriteTagPath(WriteTagBlock block) =>
		$"/filament/locations/{Uri.EscapeDataString(block.Place)}?write=tag";

	/// <summary>#10365 — the line over a write_tag block's button: the place's code, when the block names one.</summary>
	public static string WriteTagText(WriteTagBlock block) =>
		Guid.TryParse(block.Place, out _) ? "Write this place's NFC tag." : $"Write the NFC tag of {block.Place}.";

	/// <summary>
	/// #10360 — what <c>task-labels</c> answered, as the person reads it: the job sent, or core's
	/// <c>detail</c> of why not (no queue saved, the print server or printer refused).
	/// </summary>
	public static (bool Sent, string Text) LabelsReply(int status, string body)
	{
		try
		{
			if (JsonNode.Parse(body) is JsonObject o)
			{
				if (status == 202)
				{
					var count = Num(o, "labels") is { } n ? (int)n : 0;
					var queue = Str(o, "queue_name") is { Length: > 0 } q ? q : Str(o, "queue") ?? "the label printer";
					var job = Num(o, "job_id") is { } id ? $" (job {Show(id)})" : "";
					return (true, $"Sent {(count == 1 ? "1 label" : $"{count} labels")} to {queue}{job}.");
				}
				if (Str(o, "detail") is { Length: > 0 } detail) return (false, detail);
			}
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException) { }
		return status == 202 ? (true, "The labels were sent.") : (false, $"The labels were not printed: ScadBuddy answered {status}.");
	}

	/// <summary><c>task-scan</c>'s answer: the code read, what it names, and whether it fits the field.</summary>
	public static ScanResult? ScanOf(string body)
	{
		try
		{
			if (JsonNode.Parse(body) is not JsonObject o) return null;
			var resolved = o["resolved"] as JsonObject;
			return new ScanResult(
				Str(o, "code"),
				resolved is null ? null : Str(resolved, "name"),
				resolved is null ? null : Str(resolved, "kind"),
				Flag(o, "fits"),
				GroupsOf(o["find"] as JsonObject));
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return null; }
	}

	/// <summary>#9505 — the hits of a finder's reply, or null when there is no reply (a core from before the finder). A hit with no ref or title is left out.</summary>
	static FindGroup[]? GroupsOf(JsonObject? find)
	{
		if (find?["groups"] is not JsonArray groups) return null;
		return groups.OfType<JsonObject>().Select(g => new FindGroup(
			g["code"] is JsonObject code ? Str(code, "text") : null,
			(g["sections"] as JsonArray ?? []).OfType<JsonObject>().Select(s => new FindSection(
				Str(s, "kind") ?? "",
				Str(s, "label") ?? "",
				(int)(Num(s, "count") ?? 0),
				Flag(s, "asked_for"),
				Flag(s, "folded"),
				(s["hits"] as JsonArray ?? []).OfType<JsonObject>().Select(HitOf).OfType<FindHit>().ToArray())).ToArray())).ToArray();
	}

	static FindHit? HitOf(JsonObject h)
	{
		if (Str(h, "ref") is not { Length: > 0 } id || Str(h, "title") is not { Length: > 0 } title) return null;
		var match = h["match"] as JsonObject;
		var badge = (h["badges"] as JsonArray)?.OfType<JsonObject>().FirstOrDefault();
		return new FindHit(id, Str(h, "code"), title, Str(h, "subtitle"), Str(h, "swatch"), badge is null ? null : Str(badge, "text"),
			match is null ? "" : Str(match, "label") ?? "", match is null ? "" : Str(match, "value") ?? "",
			(match?["spans"] as JsonArray ?? []).OfType<JsonArray>()
				.Select(span => span.OfType<JsonValue>().Select(v => v.TryGetValue<int>(out var n) ? n : -1).ToArray())
				.Where(span => span.Length == 2).ToArray(),
			Flag(h, "fits"), Flag(h, "archived"));
	}

	/// <summary>
	/// #9505 — a matched value in parts, each marked when it is what matched. The spans are
	/// [start, end) in Unicode code points, as core writes them; one outside the value is ignored.
	/// </summary>
	public static List<(string Text, bool Matched)> Marked(string value, int[][] spans)
	{
		var parts = new List<(string Text, bool Matched)>();
		var at = 0;
		foreach (var rune in value.EnumerateRunes())
		{
			var matched = spans.Any(s => s.Length == 2 && at >= s[0] && at < s[1]);
			if (parts.Count > 0 && parts[^1].Matched == matched) parts[^1] = (parts[^1].Text + rune, matched);
			else parts.Add((rune.ToString(), matched));
			at++;
		}
		return parts;
	}

	/// <summary><c>task-photo</c>'s answer: the attachment id a photo field answers.</summary>
	public static string? AttachmentOf(string body)
	{
		try { return JsonNode.Parse(body) is JsonObject o && Str(o, "attachment_id") is { Length: > 0 } id ? id : null; }
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return null; }
	}

	/// <summary>#9003 — <c>task-photos</c>' answer: the entity's photos, newest first, as (id, file name). Null when the text is no list.</summary>
	public static List<(string Id, string Filename)>? PhotosOf(string body)
	{
		try
		{
			if (JsonNode.Parse(body) is not JsonObject o || o["photos"] is not JsonArray photos) return null;
			return photos.OfType<JsonObject>()
				.Select(p => (Id: Str(p, "id") ?? "", Filename: Str(p, "filename") ?? ""))
				.Where(p => p.Id.Length > 0).ToList();
		}
		catch (Exception error) when (error is JsonException or InvalidOperationException) { return null; }
	}

	/// <summary>
	/// #9003 — why a photo field cannot take a photo yet, or null when it can: a field whose
	/// <c>attach_to</c> names a scan or entity field waits until that field holds a code.
	/// Core resolves the code on the upload and refuses one the field does not take.
	/// </summary>
	public static string? PhotoWaits(IReadOnlyList<FieldSpec> fields, IReadOnlyDictionary<string, JsonNode?> values, FieldSpec photo)
	{
		if (photo.AttachField is not { } name) return null;
		values.TryGetValue(name, out var value);
		if (!string.IsNullOrWhiteSpace(TextOf(value))) return null;
		var label = fields.FirstOrDefault(f => f.Name == name)?.Label ?? name;
		return $"Scan {label} first: the photo goes on what it names.";
	}

	/// <summary>The query a photo field's upload, photo list and image reads add: <c>&amp;field=</c>, and with <c>attach_to</c> a field, <c>&amp;source=</c> its code.</summary>
	public static string PhotoQuery(FieldSpec photo, string? source) =>
		$"&field={Uri.EscapeDataString(photo.Name)}" + (photo.AttachField is not null ? $"&source={Uri.EscapeDataString(source ?? "")}" : "");

	/// <summary>The web task screen on the set origin. A fallback that is not a path of it opens the station page.</summary>
	public static string FallbackOf(string origin, string fallback)
	{
		var path = fallback.StartsWith('/') && !fallback.StartsWith("//") && !fallback.Contains('\\') ? fallback : "/station";
		return new Uri(new Uri(origin), path).ToString();
	}

	static readonly System.Text.RegularExpressions.Regex Code = new("^([A-Z])-?([0-9]{1,10})$", System.Text.RegularExpressions.RegexOptions.CultureInvariant);

	/// <summary>The kind each code prefix names (backend codes/resolve.py PREFIXES).</summary>
	static readonly Dictionary<char, string> Kinds = new() { ['L'] = "location", ['S'] = "spool", ['T'] = "spool_type", ['I'] = "item", ['K'] = "item_kind" };

	/// <summary>A typed code as the server writes it (<c>s03</c> is <c>S-3</c>); other text upper case, as the web's <c>canonicalCode</c>.</summary>
	public static string CanonicalCode(string text)
	{
		var upper = text.Trim().ToUpperInvariant();
		var found = Code.Match(upper);
		return found.Success && long.TryParse(found.Groups[2].Value, CultureInfo.InvariantCulture, out var n) ? $"{found.Groups[1].Value}-{n}" : upper;
	}

	/// <summary>Whether a typed code fits a field's <c>expects</c> (the web's <c>misfit</c> rule): one of its codes, or of its kinds, or it names neither.</summary>
	public static bool CodeFits(string text, JsonObject? expects)
	{
		var codes = (expects?["codes"] as JsonArray ?? []).Select(c => CanonicalCode(ChoiceText(c))).ToList();
		var kinds = (expects?["kinds"] as JsonArray ?? []).Select(ChoiceText).ToList();
		if (codes.Count == 0 && kinds.Count == 0) return true;
		var code = CanonicalCode(text);
		if (codes.Contains(code)) return true;
		return code.Length > 0 && Kinds.TryGetValue(code[0], out var kind) && Code.IsMatch(code) && kinds.Contains(kind);
	}

	/// <summary>
	/// #8787 — whether a read or a photo that matched <paramref name="field"/> sends the answer by
	/// itself, as the web's <c>lib/scanAutoSend.ts</c> <c>autoSends</c>: the field does not opt out
	/// (<c>x-sb-autosubmit</c> false), the form has no confirm (that is its own send button), and
	/// with the read in <paramref name="values"/> the phone's own check finds nothing.
	/// </summary>
	public static bool AutoSends(IReadOnlyList<FieldSpec> fields, IReadOnlyDictionary<string, JsonNode?> values, FieldSpec field) =>
		field.AutoSubmit && fields.All(f => f.Kind != ControlKind.Confirm) && Check(fields, values).Count == 0;

	/// <summary>
	/// #8787 — what a tag or code-photo read (<c>task-scan</c>'s answer) does: it fills the field
	/// (a code that names a row the field takes), it opens the spool picker (any other read, in a
	/// field that takes spools: no code, an unknown or unbound tag, a place for a spool field), or
	/// it only says why it does not fit. #9505: a read with hits the field takes, but no one
	/// answer, shows them to pick from.
	/// </summary>
	public static ReadOutcome OutcomeOf(ScanResult result, JsonObject? expects) =>
		PickFills(result) ? ReadOutcome.Match
		: (result.Groups ?? []).Any(g => g.Sections.Any(s => s.Hits.Any(h => h.Fits && h.Code is not null))) ? ReadOutcome.Hits
		: TakesSpools(expects) ? ReadOutcome.Picker : ReadOutcome.Refuse;

	/// <summary>
	/// #8828 — whether a lookup (<c>task-scan</c>'s answer) fills the field and may send the
	/// answer: it names a row, and the field takes that row. The pick step looks a typed code up
	/// first, so an unknown code never sends by itself.
	/// </summary>
	public static bool PickFills(ScanResult lookup) => lookup is { Code: not null, Fits: true };

	/// <summary>
	/// #8828 — whether a whole typed code is the field's answer. Outside the pick step, a code of
	/// the right shape is (core checks what it names when the answer is sent). In the pick step,
	/// only a lookup that fills the field (<see cref="PickFills"/>) makes an answer: before Enter,
	/// during the lookup and after a failed one, the typed code answers nothing, so another
	/// field's match cannot send it.
	/// </summary>
	public static bool TypedIsAnswer(string canonical, JsonObject? expects, bool picking) =>
		!picking && CodeFits(canonical, expects);

	/// <summary>
	/// #8940 — whether a control's own problem holds another field's matched read, as the web's
	/// <c>autoSends</c> does: any problem holds it (a code that does not fit, a pick-step code not
	/// looked up yet), but a code that was looked up and refused does not. That field answers
	/// nothing, and a manual Send still shows why it was refused.
	/// </summary>
	public static bool HoldsRead(string? problem, bool refused) => problem is not null && !refused;

	/// <summary>#8828 — what a manual Send says for a pick-step code not looked up yet.</summary>
	public const string PickNotLookedUp = "Press Enter to look this code up first.";

	/// <summary>
	/// What the pick step says for a code that names nothing. A field that takes no spool reaches
	/// the step from its hit list (#11448), so there it does not speak of spools.
	/// </summary>
	public static string UnknownCode(JsonObject? expects) =>
		$"{(TakesSpools(expects) ? "No spool" : "Nothing")} has that code. Check the label and type it again.";

	/// <summary>
	/// #8828 — a typed code as <c>task-scan</c> looks it up: a tag with one UTF-8 text record that
	/// holds the code, and no UID (core's <c>tagDump</c>, the record in the API's NdefRecord shape, as
	/// <see cref="DeviceProtocol.Dump"/> writes a read tag's records). The app calls no other device route that looks a code up.
	/// </summary>
	public static string CodeTag(string code) => new JsonObject
	{
		["uid"] = "",
		["tech"] = "typed",
		["blocks"] = new JsonArray(),
		["records"] = new JsonArray(new JsonObject
		{
			["record_type"] = "text",
			["encoding"] = "utf-8",
			["data_hex"] = Convert.ToHexString(System.Text.Encoding.UTF8.GetBytes(code)).ToLowerInvariant(),
		}),
	}.ToJsonString();

	/// <summary>The spool picker's search for a read with no match: the code it named (<c>L-29</c>), else nothing.</summary>
	public static string PickerSearch(ScanResult result) => result.Code ?? "";

	/// <summary>Whether a field that expects <paramref name="expects"/> takes a spool: it names no kind or code, the spool kind, or a spool's code.</summary>
	public static bool TakesSpools(JsonObject? expects)
	{
		var codes = (expects?["codes"] as JsonArray ?? []).Select(c => CanonicalCode(ChoiceText(c))).ToList();
		var kinds = (expects?["kinds"] as JsonArray ?? []).Select(ChoiceText).ToList();
		if (codes.Count == 0 && kinds.Count == 0) return true;
		return kinds.Contains("spool") || codes.Any(c => c.StartsWith("S-", StringComparison.Ordinal) && Code.IsMatch(c));
	}

	/// <summary>The send button's text: a form of one confirm is that one large button (spec §6.4).</summary>
	public static string SendText(IReadOnlyList<FieldSpec> fields) =>
		fields is [{ Kind: ControlKind.Confirm } only] ? only.Label : "Send";

	static string? Str(JsonObject o, string key) => o[key] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

	static bool Flag(JsonObject o, string key) => o[key] is JsonValue v && v.TryGetValue<bool>(out var on) && on;

	static double? Num(JsonObject o, string key) =>
		o[key] is JsonValue v && v.TryGetValue<double>(out var d) ? d : null;
}

/// <summary>A task as core's device routes send it (JSON names as #8181's <c>TaskQuestion</c>, plus <c>native</c>, <c>fallback_url</c>, <c>context_view</c>).</summary>
public sealed record DeviceTask(string Id, string? RunId, string Title, JsonObject Schema, JsonArray Context, string? Place, string? Ui, string State, bool Native, string FallbackUrl, JsonArray? ContextView);

/// <summary>The native control a field takes (spec §6.4).</summary>
public enum ControlKind { Text, Email, Date, DateTime, Choice, Switch, Number, Lines, Confirm, Scan, Photo, Entity, Weight }

/// <summary>One field of a task's form.</summary>
public sealed record FieldSpec(string Name, string Label, ControlKind Kind, bool Required, JsonNode? Default, JsonArray? Enum, double? Min, double? Max, JsonObject? Expects, string? EntityKind)
{
	/// <summary>The field's JSON type.</summary>
	public string Type { get; init; } = "";
	/// <summary>A <see cref="ControlKind.Lines"/> field's item type.</summary>
	public string? ItemType { get; init; }
	public string? Description { get; init; }
	/// <summary>#8787 — false when <c>x-sb-autosubmit</c> is false: a matching read waits for Send.</summary>
	public bool AutoSubmit { get; init; } = true;
	/// <summary>#9003 — a photo field's fixed <c>attach_to</c> entity (<c>spool:&lt;id&gt;</c>).</summary>
	public string? AttachTo { get; init; }
	/// <summary>#9003 — the scan or entity field whose code names the entity a photo attaches to.</summary>
	public string? AttachField { get; init; }
	/// <summary>#9003 — whether the photo goes on an entity, not the task: the control then offers the entity's photos.</summary>
	public bool Attached => AttachTo is not null || AttachField is not null;
	/// <summary>A choice's options as its buttons show them.</summary>
	public string[]? Options => Enum?.Select(TaskForm.ChoiceText).ToArray();
}

/// <summary>#8787 — what a read does: fill the field, show the hits to pick from (#9505), open the spool picker, or only say why it does not fit.</summary>
public enum ReadOutcome { Match, Hits, Picker, Refuse }

/// <summary>What a scan or a code photo named, and the finder's hits (#9505; null from a core with no finder).</summary>
public sealed record ScanResult(string? Code, string? Name, string? Kind, bool Fits, FindGroup[]? Groups = null);

/// <summary>#9505 — one code's hits by kind; no code for typed text's.</summary>
public sealed record FindGroup(string? Code, FindSection[] Sections);
/// <summary>The hits of one kind. <c>Count</c> is all of them; core sends the first of a long list.</summary>
public sealed record FindSection(string Kind, string Label, int Count, bool AskedFor, bool Folded, FindHit[] Hits);
/// <summary>One thing the read may be, and the field and value that matched.</summary>
public sealed record FindHit(string Ref, string? Code, string Title, string? Subtitle, string? Swatch, string? Badge, string MatchLabel, string MatchValue, int[][] Spans, bool Fits, bool Archived = false);

/// <summary>A context block as the screen draws it.</summary>
public abstract record ContextBlock;
public sealed record TextBlock(string Text) : ContextBlock;
public sealed record EntityBlock(string Ref, string? Kind, string? Code, string Title, string? Subtitle, string? Rgba) : ContextBlock;
public sealed record ImageBlock(string Entity, string AttachmentId) : ContextBlock;
public sealed record TableBlock(string[] Columns, List<string[]> Rows) : ContextBlock;
public sealed record ChecklistBlock(string[] Items) : ContextBlock;
public sealed record ExpectBlock(string Text) : ContextBlock;
/// <summary>#10360 — the labels a task's Print label button prints; <c>Index</c> is the block's place in the context.</summary>
public sealed record LabelsBlock(int Index, string[] Refs) : ContextBlock;
public sealed record WriteTagBlock(string Place) : ContextBlock;
public sealed record PairsBlock(List<(string Name, string Value)> Pairs) : ContextBlock;

/// <summary>
/// #9077 — the one lock of the task list's reads and changes (<c>TaskInbox</c>): a reload, a
/// <c>task.changed</c> and an answer's removal run one at a time, so a reload read before a
/// change never undoes it. Each turn's work is bounded by <c>limit</c>, whether or not its
/// requests honour their token: on Android a request parked in a Java read (a network lost
/// mid-answer) can ignore cancellation, and with the lock held every later reload would wait
/// behind it. A turn past its limit frees the lock, and its
/// late result is dropped (<see cref="Turn.Commit"/>).
/// </summary>
public sealed class TaskReadGate(TimeSpan limit)
{
	readonly SemaphoreSlim gate = new(1, 1);

	/// <summary>
	/// Runs <paramref name="work"/> alone. It answers true when the work ended in time, false when
	/// it threw or ran past the limit. The work changes the list only through <see cref="Turn.Commit"/>.
	/// </summary>
	public async Task<bool> Run(Func<Turn, Task> work)
	{
		await gate.WaitAsync();
		var turn = new Turn(limit);
		try
		{
			// WaitAsync, not only the token: a request that ignores its token still frees the lock.
			await work(turn).WaitAsync(limit);
			return true;
		}
		catch (Exception) { return false; }
		finally
		{
			turn.End();
			gate.Release();
		}
	}

	/// <summary>One holder of the lock: its requests' token, and its changes while it still holds it.</summary>
	public sealed class Turn
	{
		readonly CancellationTokenSource cancel;
		readonly object sync = new();
		bool ended;

		internal Turn(TimeSpan limit) => cancel = new CancellationTokenSource(limit);

		/// <summary>Cancelled when the turn runs past its limit: each request of the turn takes it.</summary>
		public CancellationToken Token => cancel.Token;

		/// <summary>
		/// Whether <paramref name="e"/> is a cancel that came from this turn's limit. Then the turn
		/// timed out: the request honoured <see cref="Token"/>, and the error is not its own.
		/// </summary>
		public bool TimedOut(Exception e) => e is OperationCanceledException && cancel.IsCancellationRequested;

		/// <summary>Applies a change while the turn holds the lock. A turn past its limit changes nothing: it answers false.</summary>
		public bool Commit(Action apply)
		{
			lock (sync)
			{
				if (ended) return false;
				apply();
				return true;
			}
		}

		internal void End()
		{
			lock (sync) ended = true;
			cancel.Cancel();
		}
	}
}

/// <summary>
/// The open tasks of <c>TaskInbox</c>, and the ids it has announced, under one lock. A
/// notification is posted through <see cref="WhileOpen"/>, under that lock, so a list change
/// either lands before the post (and the task is skipped) or after it (and its <c>Left</c>
/// cancels what was posted): a post never puts back a question a change just cancelled (#9816).
/// </summary>
public sealed class OpenTasks
{
	readonly object gate = new();
	List<DeviceTask> open = [];
	// The ids already announced: a task notifies once per process.
	readonly HashSet<string> announced = [];

	/// <summary>The open tasks, oldest first.</summary>
	public IReadOnlyList<DeviceTask> All { get { lock (gate) return open.ToList(); } }

	/// <summary>The open task with this id, or null.</summary>
	public DeviceTask? Find(string id)
	{
		lock (gate) return open.Find(o => o.Id == id);
	}

	/// <summary>The list becomes <paramref name="tasks"/>: the ids that left it, and the tasks not announced before.</summary>
	public (List<string> Gone, List<DeviceTask> Arrived) Replace(List<DeviceTask> tasks)
	{
		lock (gate)
		{
			var gone = open.Where(o => tasks.All(t => t.Id != o.Id)).Select(o => o.Id).ToList();
			var arrived = tasks.Where(t => announced.Add(t.Id)).ToList();
			open = tasks;
			return (gone, arrived);
		}
	}

	/// <summary>Puts the task in the list, in its place or last: the task when it was not announced before, else null.</summary>
	public DeviceTask? Put(DeviceTask task)
	{
		lock (gate)
		{
			var at = open.FindIndex(o => o.Id == task.Id);
			if (at >= 0)
			{
				open[at] = task;
				return null;
			}
			open.Add(task);
			return announced.Add(task.Id) ? task : null;
		}
	}

	/// <summary>Takes the task out of the list: whether it was there.</summary>
	public bool Remove(string id)
	{
		lock (gate) return open.RemoveAll(o => o.Id == id) > 0;
	}

	/// <summary>Forgets the announced ids: a task the next pairing lists notifies again.</summary>
	public void Forget()
	{
		lock (gate) announced.Clear();
	}

	/// <summary>Runs <paramref name="post"/> under the list's lock while the task is open; answers whether it ran.</summary>
	public bool WhileOpen(string id, Action post)
	{
		lock (gate)
		{
			if (!open.Exists(o => o.Id == id)) return false;
			post();
			return true;
		}
	}
}
