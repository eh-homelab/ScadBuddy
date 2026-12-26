using System.Text.Json.Nodes;
using ScadBuddy;
using Xunit;

namespace ScadBuddy.Tests;

public class TaskFormTests
{
	static DeviceTask Fixture(string name)
	{
		var text = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "tasks", name + ".json"));
		return TaskForm.TaskOf(JsonNode.Parse(text)!.AsObject()) ?? throw new InvalidOperationException(name + " is no task");
	}

	static JsonObject Schema(string properties, string required = "[]") =>
		JsonNode.Parse($$"""{"type":"object","properties":{{properties}},"required":{{required}}}""")!.AsObject();

	[Theory]
	[InlineData("field-text", ControlKind.Text)]
	[InlineData("field-email", ControlKind.Email)]
	[InlineData("field-date", ControlKind.Date)]
	[InlineData("field-date-time", ControlKind.DateTime)]
	[InlineData("field-choice", ControlKind.Choice)]
	[InlineData("field-switch", ControlKind.Switch)]
	[InlineData("field-number", ControlKind.Number)]
	[InlineData("field-lines", ControlKind.Lines)]
	[InlineData("field-confirm", ControlKind.Confirm)]
	[InlineData("field-scan", ControlKind.Scan)]
	[InlineData("field-photo", ControlKind.Photo)]
	[InlineData("field-entity-spool", ControlKind.Entity)]
	[InlineData("field-entity-location", ControlKind.Entity)]
	[InlineData("field-weight", ControlKind.Weight)]
	public void EachFixtureMapsToItsControl(string fixture, ControlKind kind)
	{
		var task = Fixture(fixture);
		var fields = TaskForm.Fields(task.Schema);
		Assert.NotNull(fields);
		var field = Assert.Single(fields);
		Assert.Equal("f", field.Name);
		Assert.Equal(kind, field.Kind);
		Assert.True(field.Required);
		Assert.True(task.Native);
	}

	[Theory]
	[InlineData("field-file")]
	[InlineData("field-entity-library-file")]
	[InlineData("field-unknown-widget")]
	public void AFieldTheAppCannotDrawIsNotNative(string fixture)
	{
		var task = Fixture(fixture);
		Assert.Null(TaskForm.Fields(task.Schema));
		Assert.False(task.Native);
	}

	[Fact]
	public void AnUnknownWidgetIsNotNative() =>
		Assert.Null(TaskForm.Fields(Schema("""{"c":{"type":"string","x-sb-widget":"colour-wheel"}}""")));

	[Fact]
	public void AStringOfAnotherFormatIsNotNative() =>
		Assert.Null(TaskForm.Fields(Schema("""{"u":{"type":"string","format":"uri"}}""")));

	[Fact]
	public void AnArrayOfObjectsIsNotNative() =>
		Assert.Null(TaskForm.Fields(Schema("""{"a":{"type":"array","items":{"type":"object"}}}""")));

	[Fact]
	public void ANestedObjectIsNotNative() =>
		Assert.Null(TaskForm.Fields(Schema("""{"o":{"type":"object","properties":{}}}""")));

	[Fact]
	public void ASchemaWithNoFieldsHasNone() => Assert.Empty(TaskForm.Fields(Schema("{}"))!);

	[Fact]
	public void TheEntityKindAndTheExpectsAreKept()
	{
		var spool = Assert.Single(Fixture("field-entity-spool").Schema is var s ? TaskForm.Fields(s)! : []);
		Assert.Equal("spool", spool.EntityKind);
		var scan = Assert.Single(TaskForm.Fields(Fixture("field-scan").Schema)!);
		Assert.Equal("S-9", scan.Expects!["codes"]![0]!.GetValue<string>());
	}

	[Fact]
	public void TheBoundsAndTheOptionsAreKept()
	{
		var number = Assert.Single(TaskForm.Fields(Fixture("field-number").Schema)!);
		Assert.Equal(1, number.Min);
		Assert.Equal(10, number.Max);
		var choice = Assert.Single(TaskForm.Fields(Fixture("field-choice").Schema)!);
		Assert.Equal(["English", "French"], choice.Options!);
		Assert.Equal("English", choice.Default!.GetValue<string>());
	}

	[Fact]
	public void LabelsComeFromTitleElseTheName()
	{
		var fields = TaskForm.Fields(Schema("""{"pickup_at":{"type":"string"},"lang":{"type":"string","title":"Language"}}"""))!;
		Assert.Equal("pickup at", fields[0].Label);
		Assert.Equal("Language", fields[1].Label);
	}

	[Fact]
	public void AConfirmAnswersTrue()
	{
		var fields = TaskForm.Fields(Fixture("field-confirm").Schema)!;
		var answer = TaskForm.Answer(fields, new Dictionary<string, JsonNode?>());
		Assert.True(answer["f"]!.GetValue<bool>());
	}

	[Fact]
	public void TheAnswerLeavesOutAnEmptyOptionalField()
	{
		var fields = TaskForm.Fields(Schema("""{"note":{"type":"string"},"n":{"type":"number"},"tags":{"type":"array","items":{"type":"string"}}}"""))!;
		var answer = TaskForm.Answer(fields, new Dictionary<string, JsonNode?> { ["note"] = "  ", ["n"] = "", ["tags"] = "\n \n" });
		Assert.Empty(answer);
	}

	[Fact]
	public void NumbersAndWeightsAnswerAsNumbers()
	{
		var fields = TaskForm.Fields(Schema("""{"n":{"type":"integer"},"w":{"type":"number","x-sb-widget":"weight"}}"""))!;
		var answer = TaskForm.Answer(fields, new Dictionary<string, JsonNode?> { ["n"] = "3", ["w"] = "812.5" });
		Assert.Equal("""{"n":3,"w":812.5}""", answer.ToJsonString());
	}

	[Fact]
	public void LinesAnswerAsAnArrayOfTheItemType()
	{
		var fields = TaskForm.Fields(Schema("""{"names":{"type":"array","items":{"type":"string"}},"ns":{"type":"array","items":{"type":"integer"}}}"""))!;
		var answer = TaskForm.Answer(fields, new Dictionary<string, JsonNode?> { ["names"] = "Jo\n\n Sam \n", ["ns"] = "1\n2" });
		Assert.Equal("""{"names":["Jo","Sam"],"ns":[1,2]}""", answer.ToJsonString());
	}

	[Fact]
	public void AChoiceAnswersTheEnumValueItself()
	{
		var fields = TaskForm.Fields(Schema("""{"copies":{"type":"integer","enum":[1,2,5]}}"""))!;
		Assert.Equal(ControlKind.Choice, fields[0].Kind);
		Assert.Equal(["1", "2", "5"], fields[0].Options!);
		var answer = TaskForm.Answer(fields, new Dictionary<string, JsonNode?> { ["copies"] = "2" });
		Assert.Equal("""{"copies":2}""", answer.ToJsonString());
	}

	[Fact]
	public void ASwitchAnswersItsState()
	{
		var fields = TaskForm.Fields(Fixture("field-switch").Schema)!;
		Assert.Equal("""{"f":false}""", TaskForm.Answer(fields, new Dictionary<string, JsonNode?> { ["f"] = false }).ToJsonString());
	}

	[Fact]
	public void TheCheckNamesAMissingRequiredFieldAndABadNumber()
	{
		var fields = TaskForm.Fields(Schema("""{"spool":{"type":"string","x-sb-widget":"scan","title":"Spool"},"n":{"type":"integer","minimum":1}}""", """["spool"]"""))!;
		var problems = TaskForm.Check(fields, new Dictionary<string, JsonNode?> { ["n"] = "1.5" });
		Assert.Contains(("spool", "Spool is needed."), problems);
		Assert.Contains(("n", "Give a whole number."), problems);
		Assert.Contains(("n", "Give at least 1."), TaskForm.Check(fields, new Dictionary<string, JsonNode?> { ["spool"] = "S-9", ["n"] = "0" }));
		Assert.Empty(TaskForm.Check(fields, new Dictionary<string, JsonNode?> { ["spool"] = "S-9", ["n"] = "4" }));
	}

	[Fact]
	public void ARequiredSwitchIsNotMissingWhenOff()
	{
		var fields = TaskForm.Fields(Fixture("field-switch").Schema)!;
		Assert.Empty(TaskForm.Check(fields, new Dictionary<string, JsonNode?> { ["f"] = false }));
	}

	[Fact]
	public void ADateTimeIsSentWithItsOffset() =>
		Assert.Equal("2026-11-28T17:30:00-05:00", TaskForm.DateTimeText(new DateTime(2026, 11, 28, 17, 30, 0), TimeSpan.FromHours(-5)));

	[Fact]
	public void ADateIsSentAsADay() => Assert.Equal("2026-11-28", TaskForm.DateText(new DateTime(2026, 11, 28, 17, 30, 0)));

	[Theory]
	[InlineData("block-entity", typeof(EntityBlock))]
	[InlineData("block-text", typeof(TextBlock))]
	[InlineData("block-image", typeof(ImageBlock))]
	[InlineData("block-table", typeof(TableBlock))]
	[InlineData("block-checklist", typeof(ChecklistBlock))]
	[InlineData("block-expect", typeof(ExpectBlock))]
	[InlineData("block-pairs", typeof(PairsBlock))]
	public void EachContextFixtureIsItsBlock(string fixture, Type kind) =>
		Assert.IsType(kind, Assert.Single(TaskForm.Blocks(Fixture(fixture))));

	[Fact]
	public void AnEntityBlockTakesItsCardFromTheContextView()
	{
		var card = Assert.IsType<EntityBlock>(Assert.Single(TaskForm.Blocks(Fixture("block-entity"))));
		Assert.Equal("S-36", card.Code);
		Assert.Equal("Bambu PLA Basic Gold", card.Title);
		Assert.Equal("812 g left", card.Subtitle);
		Assert.Equal("#E4BD68FF", card.Rgba);
	}

	[Fact]
	public void AnEntityBlockWithNoCardShowsItsRef()
	{
		var task = Fixture("block-entity") with { ContextView = null };
		var card = Assert.IsType<EntityBlock>(Assert.Single(TaskForm.Blocks(task)));
		Assert.Equal("spool 0f6a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", card.Title);
		Assert.Null(card.Code);
	}

	// #10360: a print_labels block keeps its place in the context, which core's task-labels takes as `block`.
	[Fact]
	public void APrintLabelsBlockKeepsItsEntriesAndIndex()
	{
		var blocks = TaskForm.Blocks(Fixture("block-print-labels"));
		Assert.IsType<TextBlock>(blocks[0]);
		var labels = Assert.IsType<LabelsBlock>(blocks[1]);
		Assert.Equal(1, labels.Index);
		Assert.Equal(["spool:S-36", "location:L-29"], labels.Refs);
		Assert.Equal("Print 2 labels", TaskForm.LabelsButton(labels));
		Assert.Equal("Print label", TaskForm.LabelsButton(labels with { Refs = ["spool:S-36"] }));
	}

	[Theory]
	[InlineData("""{"print_labels":"spool:S-36"}""")]
	[InlineData("""{"print_labels":[]}""")]
	[InlineData("""{"print_labels":["spool:S-36",4]}""")]
	public void AMalformedPrintLabelsBlockIsNamesAndValues(string item)
	{
		var task = Fixture("block-print-labels") with { Context = new JsonArray(JsonNode.Parse(item)), ContextView = null };
		Assert.IsType<PairsBlock>(Assert.Single(TaskForm.Blocks(task)));
	}

	// #10365: a write_tag block opens its place's page with ?write=tag.
	[Fact]
	public void AWriteTagBlockOpensThePlacePageToWrite()
	{
		var task = Fixture("block-print-labels") with { Context = new JsonArray(JsonNode.Parse("""{"write_tag":"location:L-29"}""")), ContextView = null };
		var tag = Assert.IsType<WriteTagBlock>(Assert.Single(TaskForm.Blocks(task)));
		Assert.Equal("L-29", tag.Place);
		Assert.Equal("/filament/locations/L-29?write=tag", TaskForm.WriteTagPath(tag));
		Assert.Equal("Write the NFC tag of L-29.", TaskForm.WriteTagText(tag));
		var byId = tag with { Place = "0b9c1a52-6f11-4c2a-9d7e-1a2b3c4d5e6f" };
		Assert.Equal("/filament/locations/0b9c1a52-6f11-4c2a-9d7e-1a2b3c4d5e6f?write=tag", TaskForm.WriteTagPath(byId));
		Assert.Equal("Write this place's NFC tag.", TaskForm.WriteTagText(byId));
	}

	[Theory]
	[InlineData("""{"write_tag":"spool:S-36"}""")]
	[InlineData("""{"write_tag":"location:"}""")]
	[InlineData("""{"write_tag":["location:L-29"]}""")]
	public void AMalformedWriteTagBlockIsNamesAndValues(string item)
	{
		var task = Fixture("block-print-labels") with { Context = new JsonArray(JsonNode.Parse(item)), ContextView = null };
		Assert.IsType<PairsBlock>(Assert.Single(TaskForm.Blocks(task)));
	}

	[Fact]
	public void ASentLabelsReplyNamesTheQueueAndJob() =>
		Assert.Equal((true, "Sent 2 labels to Zebra GK420t, 2 x 1 in labels (job 101)."), TaskForm.LabelsReply(202,
			"""{"queue":"S-EDCDU03-2x1","job_id":101,"job_state":3,"job_state_reasons":["none"],"queue_name":"Zebra GK420t, 2 x 1 in labels","labels":2}"""));

	[Fact]
	public void ARefusedLabelsReplyIsCoresDetail()
	{
		Assert.Equal((false, "No label queue is saved. Choose one on the Labels page."), TaskForm.LabelsReply(409,
			"""{"type":"about:blank","title":"Conflict","status":409,"detail":"No label queue is saved. Choose one on the Labels page.","reason":"label_queue_unset"}"""));
		Assert.Equal((false, "The labels were not printed: ScadBuddy answered 502."), TaskForm.LabelsReply(502, "<html>"));
	}

	[Fact]
	public void AnExpectReadsAsTheWebSaysIt() =>
		Assert.Equal("Expect 640 g ± 20 g", Assert.IsType<ExpectBlock>(Assert.Single(TaskForm.Blocks(Fixture("block-expect")))).Text);

	[Fact]
	public void ATableKeepsItsCellsAsText()
	{
		var table = Assert.IsType<TableBlock>(Assert.Single(TaskForm.Blocks(Fixture("block-table"))));
		Assert.Equal(["Plate", "Grams"], table.Columns);
		Assert.Equal(["2", "—"], table.Rows[1]);
		Assert.Equal("12.5", table.Rows[0][1]);
	}

	[Fact]
	public void PairsListAPlainListAsText()
	{
		var pairs = Assert.IsType<PairsBlock>(Assert.Single(TaskForm.Blocks(Fixture("block-pairs"))));
		Assert.Equal([("order", "SB-1042"), ("items", "name keychain, cable clip")], pairs.Pairs);
	}

	[Fact]
	public void TheNotificationTextIsTheFirstCardsTitle()
	{
		Assert.Equal("Bambu PLA Basic Gold", TaskForm.NotificationText(Fixture("block-entity")));
		Assert.Null(TaskForm.NotificationText(Fixture("block-text")));
	}

	[Fact]
	public void AQuestionWhoseTaskIsNotOpenIsCancelled()
	{
		// #8788: a question posted by an earlier process, or for a task answered on the web or
		// whose run was forgotten, goes once a list read no longer has its task.
		var posted = new (string? Tag, int Id, string? Channel)[]
		{
			("open-task", 1, "questions"),
			("answered-task", 1, "questions"),
			("forgotten-task", 1, "questions"),
			(null, 2, "listening"),
			("other-id", 7, "questions"),
			("other-channel", 1, "listening"),
		};
		Assert.Equal(["answered-task", "forgotten-task"], TaskForm.QuestionsToCancel(posted, 1, "questions", ["open-task"]));
		Assert.Equal(["open-task", "answered-task", "forgotten-task"], TaskForm.QuestionsToCancel(posted, 1, "questions", []));
	}

	[Fact]
	public void ATaskAListLeftIsNotPosted()
	{
		// #9816: the inbox's snapshot held the task, but a list read without it came before the post.
		var open = new OpenTasks();
		var task = Fixture("field-scan") with { Id = "left-task" };
		var (_, arrived) = open.Replace([task]);
		Assert.Equal([task], arrived);
		var snapshot = open.All;
		var (gone, _) = open.Replace([]);
		Assert.Equal(["left-task"], gone);
		var posted = new List<string>();
		foreach (var one in snapshot) open.WhileOpen(one.Id, () => posted.Add(one.Id));
		Assert.Empty(posted);
		// A task still open is posted, and a task listed again is not announced twice.
		var (_, again) = open.Replace([task]);
		Assert.Empty(again);
		Assert.True(open.WhileOpen("left-task", () => posted.Add("left-task")));
		Assert.Equal(["left-task"], posted);
	}

	[Fact]
	public async Task AListChangeWaitsForAPostInFlight()
	{
		// #9816: a post runs under the list's lock, so a change lands after it, and its Left cancels it.
		var open = new OpenTasks();
		var task = Fixture("field-scan") with { Id = "t-1" };
		open.Replace([task]);
		using var posting = new ManualResetEventSlim();
		using var release = new ManualResetEventSlim();
		var post = Task.Run(() => open.WhileOpen("t-1", () =>
		{
			posting.Set();
			release.Wait(TimeSpan.FromSeconds(5));
		}));
		Assert.True(posting.Wait(TimeSpan.FromSeconds(5)));
		var change = Task.Run(() => open.Replace([]));
		Assert.NotSame(change, await Task.WhenAny(change, Task.Delay(100)));
		release.Set();
		Assert.True(await post.WaitAsync(TimeSpan.FromSeconds(5)));
		var (gone, _) = await change.WaitAsync(TimeSpan.FromSeconds(5));
		Assert.Equal(["t-1"], gone);
		Assert.False(open.WhileOpen("t-1", () => { }));
	}

	[Fact]
	public void AListGivesItsTasks()
	{
		var one = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "tasks", "field-scan.json"));
		var tasks = TaskForm.ListOf($$"""{"tasks":[{{one}},{"id":"broken"}]}""");
		var task = Assert.Single(tasks!);
		Assert.Equal("Fixture scan", task.Title);
		Assert.Null(TaskForm.ListOf("not json"));
	}

	[Fact]
	public void AListSaysHowManyItemsItLeftOut()
	{
		var one = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "tasks", "field-scan.json"));
		Assert.Single(TaskForm.ListOf($$"""{"tasks":[{{one}},{"id":"broken"},1]}""", out var dropped)!);
		Assert.Equal(2, dropped);
		Assert.Single(TaskForm.ListOf($$"""{"tasks":[{{one}}]}""", out dropped)!);
		Assert.Equal(0, dropped);
		Assert.Null(TaskForm.ListOf("not json", out dropped));
		Assert.Equal(0, dropped);
	}

	[Fact]
	public void AnAssistantsEntryHasNoRun()
	{
		var task = TaskForm.TaskOf(JsonNode.Parse("""{"id":"x","run_id":null,"source":"pending_input","title":"Approve?","schema":{"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny"]}}},"state":"open"}""")!.AsObject());
		Assert.NotNull(task);
		Assert.Null(task!.RunId);
	}

	[Fact]
	public void ATaskItsPrintBlockEndedReadsAsClosed()
	{
		// #9889: a task its print block ended parses, and is not open.
		var task = TaskForm.TaskOf(JsonNode.Parse("""{"id":"x","run_id":"r","title":"Clear?","schema":{"type":"object","properties":{}},"state":"ended","block_id":"p:1","notify":true,"ended_reason":"The plate was said clear"}""")!.AsObject());
		Assert.NotNull(task);
		Assert.Equal("ended", task!.State);
		Assert.Null(TaskForm.TaskOf(JsonNode.Parse("""{"id":"x","run_id":"r","title":"t","schema":{},"state":"gone"}""")!.AsObject()));
	}

	[Fact]
	public void ATaskOfAnotherShapeIsNone()
	{
		Assert.Null(TaskForm.TaskOf(JsonNode.Parse("""{"id":"x","title":"t"}""")!.AsObject()));
		Assert.Null(TaskForm.TaskOf(JsonNode.Parse("""{"id":"x","run_id":"r","title":"t","schema":[],"state":"open"}""")!.AsObject()));
	}

	[Fact]
	public void AProblemListNamesEachField()
	{
		var problems = TaskForm.ProblemsOf("""{"type":"https://scadbuddy.dev/problems/tasks/invalid-answer","problems":[{"field":"email","message":"not a valid email"},{"field":"","message":"spool is required"}]}""");
		Assert.Equal([("email", "not a valid email"), ("", "spool is required")], problems);
		Assert.Empty(TaskForm.ProblemsOf("<html>"));
	}

	[Fact]
	public void TheTasksAreOffOnlyForItsReason()
	{
		Assert.True(TaskForm.TasksOff("""{"type":"x","reason":"device_tasks_off"}"""));
		Assert.False(TaskForm.TasksOff("""{"reason":"device_unauthorized"}"""));
		Assert.False(TaskForm.TasksOff("nope"));
	}

	[Fact]
	public void AScanAnswerGivesItsCodeAndWhetherItFits()
	{
		var scan = TaskForm.ScanOf("""{"code":"S-36","resolved":{"kind":"spool","id":"u","code":"S-36","name":"Bambu PLA Basic Gold","archived":false},"fits":true}""");
		Assert.Equal("S-36", scan!.Code);
		Assert.Equal("Bambu PLA Basic Gold", scan.Name);
		Assert.True(scan.Fits);
		var none = TaskForm.ScanOf("""{"code":null,"resolved":null,"fits":false}""");
		Assert.Null(none!.Code);
		Assert.False(none.Fits);
	}

	[Fact]
	public void APhotoAnswerGivesItsAttachment()
	{
		Assert.Equal("a1", TaskForm.AttachmentOf("""{"attachment_id":"a1"}"""));
		Assert.Null(TaskForm.AttachmentOf("{}"));
	}

	[Fact]
	public void APhotoFieldKnowsWhatItAttachesTo()
	{
		// #9003: a fixed entity, a scan field, or the task.
		var fields = TaskForm.Fields(Schema("""
			{"s":{"type":"string","x-sb-widget":"scan","title":"Spool"},
			 "fixed":{"type":"string","x-sb-widget":"photo","attach_to":"spool:abc","role":"label"},
			 "by":{"type":"string","x-sb-widget":"photo","attach_to":{"field":"s"}},
			 "plain":{"type":"string","x-sb-widget":"photo"}}
			"""))!;
		var fixedPhoto = fields.Single(f => f.Name == "fixed");
		var byField = fields.Single(f => f.Name == "by");
		var plain = fields.Single(f => f.Name == "plain");
		Assert.Equal(("spool:abc", (string?)null, true), (fixedPhoto.AttachTo, fixedPhoto.AttachField, fixedPhoto.Attached));
		Assert.Equal(((string?)null, "s", true), (byField.AttachTo, byField.AttachField, byField.Attached));
		Assert.False(plain.Attached);
		Assert.Equal("&field=fixed", TaskForm.PhotoQuery(fixedPhoto, "S-3"));
		Assert.Equal("&field=by&source=S-3", TaskForm.PhotoQuery(byField, "S-3"));
	}

	[Fact]
	public void APhotoThatAttachesToAScanFieldWaitsForItsCode()
	{
		var fields = TaskForm.Fields(Schema("""
			{"s":{"type":"string","x-sb-widget":"scan","title":"Spool"},
			 "p":{"type":"string","x-sb-widget":"photo","attach_to":{"field":"s"}}}
			""", """["s","p"]"""))!;
		var photo = fields.Single(f => f.Name == "p");
		var empty = new Dictionary<string, JsonNode?> { ["s"] = null, ["p"] = null };
		Assert.Equal("Scan Spool first: the photo goes on what it names.", TaskForm.PhotoWaits(fields, empty, photo));
		Assert.Null(TaskForm.PhotoWaits(fields, new Dictionary<string, JsonNode?> { ["s"] = "S-3", ["p"] = null }, photo));
		// #8787: the photo still sends the answer once every required field is filled.
		var both = new Dictionary<string, JsonNode?> { ["s"] = "S-3", ["p"] = "a1" };
		Assert.True(TaskForm.AutoSends(fields, both, photo));
		Assert.False(TaskForm.AutoSends(fields, new Dictionary<string, JsonNode?> { ["s"] = "S-3", ["p"] = null }, fields[0]));
	}

	[Fact]
	public void TheEntitysPhotosAreRead()
	{
		var photos = TaskForm.PhotosOf("""{"entity":"spool:abc","photos":[{"id":"a2","filename":"label.jpg"},{"id":"","filename":"x"}]}""");
		Assert.Equal([("a2", "label.jpg")], photos);
		Assert.Null(TaskForm.PhotosOf("[]"));
	}

	[Fact]
	public void TheWebScreenIsOnTheSetOrigin()
	{
		Assert.Equal("https://sb.example/station/L-7", TaskForm.FallbackOf("https://sb.example", "/station/L-7"));
		// A fallback that names another origin stays on the set one.
		Assert.Equal("https://sb.example/station", TaskForm.FallbackOf("https://sb.example", "https://evil.example/x"));
		Assert.Equal("https://sb.example/station", TaskForm.FallbackOf("https://sb.example", "//evil.example/x"));
	}

	[Theory]
	[InlineData("s03", "S-3")]
	[InlineData(" l-12 ", "L-12")]
	[InlineData("T7", "T-7")]
	[InlineData("hello", "HELLO")]
	public void ATypedCodeIsWrittenAsTheServerWritesIt(string typed, string code) =>
		Assert.Equal(code, TaskForm.CanonicalCode(typed));

	[Fact]
	public void ATypedCodeFitsWhatTheFieldExpects()
	{
		var expects = JsonNode.Parse("""{"codes":["S-9"],"kinds":["location"]}""")!.AsObject();
		Assert.True(TaskForm.CodeFits("s9", expects));
		Assert.True(TaskForm.CodeFits("L-4", expects));
		Assert.False(TaskForm.CodeFits("S-10", expects));
		Assert.True(TaskForm.CodeFits("S-10", null));
	}

	static IReadOnlyDictionary<string, JsonNode?> Values(params (string Name, string? Value)[] values) =>
		values.ToDictionary(v => v.Name, v => v.Value is null ? null : (JsonNode?)JsonValue.Create(v.Value));

	const string SpoolScan = """{"spool":{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]}}""";

	[Fact]
	public void AMatchingReadSendsWhenItFillsTheOnlyRequiredField()
	{
		var fields = TaskForm.Fields(Schema(SpoolScan + "}", """["spool"]"""))!;
		Assert.True(TaskForm.AutoSends(fields, Values(("spool", "S-36")), fields[0]));
	}

	[Fact]
	public void AMatchingReadWaitsWhileAnotherRequiredFieldIsEmpty()
	{
		var fields = TaskForm.Fields(Schema(SpoolScan + ""","note":{"type":"string"}}""", """["spool","note"]"""))!;
		Assert.False(TaskForm.AutoSends(fields, Values(("spool", "S-36"), ("note", "")), fields[0]));
		Assert.True(TaskForm.AutoSends(fields, Values(("spool", "S-36"), ("note", "ok")), fields[0]));
	}

	[Fact]
	public void AutosubmitFalseWaitsForSend()
	{
		var fields = TaskForm.Fields(Schema("""{"spool":{"type":"string","x-sb-widget":"scan","x-sb-autosubmit":false}}""", """["spool"]"""))!;
		Assert.False(fields[0].AutoSubmit);
		Assert.False(TaskForm.AutoSends(fields, Values(("spool", "S-36")), fields[0]));
	}

	[Fact]
	public void AFormWithAConfirmWaitsForItsButton()
	{
		var fields = TaskForm.Fields(Schema(SpoolScan + ""","done":{"type":"boolean","x-sb-widget":"confirm","title":"Done"}}""", """["spool"]"""))!;
		Assert.False(TaskForm.AutoSends(fields, Values(("spool", "S-36")), fields[0]));
	}

	[Fact]
	public void AReadWithNoMatchOpensThePickerWithTheReadInItsSearch()
	{
		var spool = JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject();
		Assert.Equal(ReadOutcome.Match, TaskForm.OutcomeOf(new ScanResult("S-36", "Gold", "spool", true), spool));
		// A place for a spool field, an unbound tag, a photo with no code.
		var place = new ScanResult("L-29", "Shelf", "location", false);
		Assert.Equal(ReadOutcome.Picker, TaskForm.OutcomeOf(place, spool));
		Assert.Equal("L-29", TaskForm.PickerSearch(place));
		var none = new ScanResult(null, null, null, false);
		Assert.Equal(ReadOutcome.Picker, TaskForm.OutcomeOf(none, spool));
		Assert.Equal("", TaskForm.PickerSearch(none));
		Assert.Equal(ReadOutcome.Picker, TaskForm.OutcomeOf(none, null));
		Assert.Equal(ReadOutcome.Picker, TaskForm.OutcomeOf(none, JsonNode.Parse("""{"codes":["s9"]}""")!.AsObject()));
		// A field that takes no spool only says why: the picker lists spools.
		Assert.Equal(ReadOutcome.Refuse, TaskForm.OutcomeOf(none, JsonNode.Parse("""{"kinds":["location"]}""")!.AsObject()));
	}

	/// <summary>Core's answer for a box's EAN: two spools of the type, and a place of the same name.</summary>
	const string TwoSpools = """
		{"code":null,"resolved":null,"fits":false,"find":{"groups":[{"code":{"format":"ean_13","text":"6975337032946"},"sections":[
		{"kind":"spool","label":"Spools","count":2,"asked_for":true,"folded":false,"sort":{"current":"best","offered":["best"]},"hits":[
		{"ref":"spool:a","code":"S-77","title":"Spool #77 · Blue Gray","subtitle":"PLA","swatch":"#64748BFF","badges":[{"signal":"in_use","text":"In AMS-B slot 2 now"}],"match":{"field":"gtin","label":"type GTIN","value":"06975337032946","spans":[[1,14]]},"fits":true,"archived":false},
		{"ref":"spool:b","code":"S-78","title":"Spool #78","subtitle":null,"swatch":null,"badges":[],"match":null,"fits":true,"archived":true}]},
		{"kind":"location","label":"Places","count":1,"asked_for":false,"folded":true,"hits":[{"ref":"location:c","code":"L-3","title":"Shelf","badges":[],"fits":false}]}]}],
		"group":{"current":"code_then_kind","offered":[]},"accept":null,"cursor":null}}
		""";

	[Fact]
	public void AReadThatSeveralSpoolsMatchShowsThem()
	{
		var spool = JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject();
		var result = TaskForm.ScanOf(TwoSpools)!;
		Assert.Equal(ReadOutcome.Hits, TaskForm.OutcomeOf(result, spool));
		var group = Assert.Single(result.Groups!);
		Assert.Equal("6975337032946", group.Code);
		Assert.Equal(["Spools", "Places"], group.Sections.Select(s => s.Label));
		Assert.True(group.Sections[1].Folded);
		var hit = group.Sections[0].Hits[0];
		Assert.Equal(("S-77", "In AMS-B slot 2 now", "type GTIN", true), (hit.Code, hit.Badge, hit.MatchLabel, hit.Fits));
		Assert.Equal([("0", false), ("6975337032946", true)], TaskForm.Marked(hit.MatchValue, hit.Spans));
		Assert.True(group.Sections[0].Hits[1].Archived);
		Assert.Equal("", group.Sections[0].Hits[1].MatchValue);
	}

	[Fact]
	public void AnAcceptedReadFillsAndHitsThatDoNotFitOpenThePicker()
	{
		var spool = JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject();
		var two = TaskForm.ScanOf(TwoSpools)!;
		Assert.Equal(ReadOutcome.Match, TaskForm.OutcomeOf(two with { Code = "S-77", Fits = true }, spool));
		// Only a place matched: the picker opens, and the place is listed under it.
		var place = two with { Groups = [new FindGroup("x", [two.Groups![0].Sections[1]])] };
		Assert.Equal(ReadOutcome.Picker, TaskForm.OutcomeOf(place, spool));
		// A core from before the finder sends no hits.
		Assert.Null(TaskForm.ScanOf("""{"code":"S-36","resolved":{"kind":"spool","name":"Gold"},"fits":true}""")!.Groups);
	}

	[Fact]
	public void AMatchIsMarkedByCodePoints()
	{
		Assert.Equal([("🟦 ", false), ("Gray", true)], TaskForm.Marked("🟦 Gray", [[2, 6]]));
		Assert.Equal([("Gray", false)], TaskForm.Marked("Gray", [[9, 12]]));
		Assert.Empty(TaskForm.Marked("", []));
	}

	[Fact]
	public void AnUnknownCodeInThePickStepDoesNotSend()
	{
		// #8828 — the code has a spool's shape, but core's lookup names nothing.
		var spool = JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject();
		Assert.True(TaskForm.CodeFits("S-99999", spool));
		var unknown = TaskForm.ScanOf("""{"code":null,"resolved":null,"fits":false}""")!;
		Assert.False(TaskForm.PickFills(unknown));
		// A found spool the field takes fills it; a found row it does not take does not.
		Assert.True(TaskForm.PickFills(TaskForm.ScanOf("""{"code":"S-36","resolved":{"kind":"spool","name":"Gold"},"fits":true}""")!));
		Assert.False(TaskForm.PickFills(TaskForm.ScanOf("""{"code":"L-29","resolved":{"kind":"location","name":"Shelf"},"fits":false}""")!));
	}

	[Fact]
	public void APickStepCodeIsNoAnswerUntilALookupFillsIt()
	{
		var spools = JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject();
		// Outside the pick step, a typed code of the right shape is the answer; core checks it.
		Assert.True(TaskForm.TypedIsAnswer("S-36", spools, picking: false));
		Assert.False(TaskForm.TypedIsAnswer("L-29", spools, picking: false));
		// In the pick step, before Enter, during the lookup and after a failed one, it is not:
		// another field's match cannot send an unchecked code (#8828).
		Assert.False(TaskForm.TypedIsAnswer("S-99999", spools, picking: true));
		Assert.False(TaskForm.TypedIsAnswer("S-36", spools, picking: true));
	}

	[Fact]
	public void AnUnknownCodeIsASpoolsOnlyInAFieldThatTakesSpools()
	{
		// #11448 — a hit list opens the pick step in any scan field.
		Assert.Equal("No spool has that code. Check the label and type it again.", TaskForm.UnknownCode(JsonNode.Parse("""{"kinds":["spool"]}""")!.AsObject()));
		Assert.Equal("Nothing has that code. Check the label and type it again.", TaskForm.UnknownCode(JsonNode.Parse("""{"kinds":["location"]}""")!.AsObject()));
	}

	[Fact]
	public void ARefusedCodeDoesNotHoldAnotherFieldsRead()
	{
		// As the web's autoSends (#8940): a looked-up, refused code answers nothing and holds nothing.
		Assert.False(TaskForm.HoldsRead("No spool has that code. Check the label and type it again.", refused: true));
		// A code that does not fit, or a pick-step code not looked up yet, holds the read.
		Assert.True(TaskForm.HoldsRead("That is not one of the codes this question asks for.", refused: false));
		Assert.True(TaskForm.HoldsRead(TaskForm.PickNotLookedUp, refused: false));
		Assert.False(TaskForm.HoldsRead(null, refused: false));
	}

	[Fact]
	public void APickedCodeIsLookedUpAsATagWithOneTextRecord()
	{
		// The body of core's task-scan test (taskmedia_test.go labelTag): one UTF-8 text record, no UID.
		var tag = JsonNode.Parse(TaskForm.CodeTag("S-36"))!.AsObject();
		Assert.Equal("", tag["uid"]!.GetValue<string>());
		var record = Assert.Single(tag["records"]!.AsArray())!.AsObject();
		// The API's NdefRecord shape, as DeviceProtocol.Dump writes a read tag's records (#8910).
		Assert.Equal("text", record["record_type"]!.GetValue<string>());
		Assert.Equal("utf-8", record["encoding"]!.GetValue<string>());
		Assert.Equal("532d3336", record["data_hex"]!.GetValue<string>());
	}

	[Fact]
	public void ASingleConfirmIsTheSendButton()
	{
		Assert.Equal("The plate is clear", TaskForm.SendText(TaskForm.Fields(Fixture("field-confirm").Schema)!));
		Assert.Equal("Send", TaskForm.SendText(TaskForm.Fields(Fixture("field-scan").Schema)!));
	}

	[Fact]
	public void ARefusedPhotoSaysWhyByTheProblemsCode()
	{
		// Core's problem: the code is its reason, and its type is about:blank (httpx.WithReason).
		var core = """{"type":"about:blank","title":"Unprocessable Entity","status":422,"detail":"x","reason":"not_a_photo"}""";
		Assert.Equal("not_a_photo", TaskForm.ProblemCode(core));
		// Python's problem, forwarded by core: the code is the type's last part.
		var python = """{"type":"https://scadbuddy.dev/problems/task_does_not_attach_here","status":403}""";
		Assert.Equal("task_does_not_attach_here", TaskForm.ProblemCode(python));
		Assert.Null(TaskForm.ProblemCode("""{"type":"about:blank","status":500}"""));
		Assert.Null(TaskForm.ProblemCode("not json"));
		Assert.Contains("names nothing that field takes", TaskForm.PhotoRefusal("attach_source_unresolved"));
		Assert.Contains("takes no photo", TaskForm.PhotoRefusal("field_not_upload"));
		Assert.Contains("JPEG, PNG or WebP", TaskForm.PhotoRefusal("not_a_photo"));
		Assert.Null(TaskForm.PhotoRefusal("something_else"));
		Assert.Null(TaskForm.PhotoRefusal(null));
	}

	// #9077: Pomerium's sign-in page (200, text/html) came back for the list on the SSO host, and the
	// reload's log says why the list was not taken without naming a field or a value.
	[Theory]
	[InlineData("", "empty")]
	[InlineData("<!DOCTYPE html>\n<html>", "not_json@0:0")]
	[InlineData("[]", "not_object")]
	[InlineData("""{"tasks":null}""", "no_tasks_array")]
	[InlineData("""{"tasks":[]}""", "ok")]
	[InlineData("""{"tasks":[{"id":"broken"}]}""", "items_invalid")]
	[InlineData("""{"tasks":[1]}""", "items_invalid")]
	public void TheListsShapeSaysWhyNoListWasTaken(string body, string shape) =>
		Assert.Equal(shape, TaskForm.ListShape(body));

	[Fact]
	public void AListNestedPastTheDepthLimitIsTooDeep()
	{
		static string Nested(int levels) =>
			"""{"tasks":""" + new string('[', levels) + new string(']', levels) + "}";
		// The object and the tasks array are two levels; the inner arrays fill the rest.
		var deep = Nested(TaskForm.ListDepth * 2);
		Assert.Equal("too_deep", TaskForm.ListShape(deep));
		Assert.Null(TaskForm.ListOf(deep));
		// Deep, and not closed: the nesting is found before the end of the text.
		Assert.Equal("too_deep", TaskForm.ListShape(deep[..^10]));
		// Within the limit, the same shape is a list whose items are not tasks.
		Assert.Equal("items_invalid", TaskForm.ListShape(Nested(TaskForm.ListDepth - 2)));
	}
}
