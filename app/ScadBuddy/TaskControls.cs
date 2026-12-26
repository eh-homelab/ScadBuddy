using System.Globalization;
using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>
/// One native control per <see cref="ControlKind"/> (#8574, spec §6.4). Each shows its label,
/// its description and a problem under it, and gives its value as <see cref="TaskForm.Answer"/>
/// takes it: text, a bool, or null.
/// </summary>
abstract class TaskControl : ContentView
{
	readonly Label problem = TaskTheme.Problem();
	protected readonly VerticalStackLayout Body = new() { Spacing = 8 };

	protected TaskControl(FieldSpec field)
	{
		Field = field;
		var stack = new VerticalStackLayout { Spacing = 6 };
		if (field.Kind != ControlKind.Confirm)
			stack.Add(TaskTheme.FieldLabel(field.Required ? field.Label : field.Label + " (optional)"));
		if (field.Description is { Length: > 0 } description) stack.Add(TaskTheme.Small(description));
		stack.Add(Body);
		stack.Add(problem);
		Content = stack;
	}

	public FieldSpec Field { get; }

	public abstract JsonNode? Value { get; }

	/// <summary>A problem the control found itself (a code that does not fit), shown before the form's own check.</summary>
	public virtual string? LocalProblem => null;

	/// <summary>
	/// #8940 — whether this control holds another field's matched read from sending by itself:
	/// a problem it found holds it, as on the web, except one that only says why a looked-up
	/// code was refused (<see cref="TaskForm.HoldsRead"/>).
	/// </summary>
	public virtual bool HoldsRead => TaskForm.HoldsRead(LocalProblem, refused: false);

	/// <summary>
	/// #8787 — a read or a photo filled the field with a value that matches it. The page then
	/// sends the answer by itself when <see cref="TaskForm.AutoSends"/> says so. The text says
	/// what was sent ("Sent S-36").
	/// </summary>
	public event Action<TaskControl, string>? Matched;

	protected void RaiseMatched(string sent) => Matched?.Invoke(this, sent);

	/// <summary>#9003 — the field's value may have changed (a code typed, read or cleared): a photo field that attaches to it looks again.</summary>
	public event Action? Edited;

	protected void RaiseEdited() => Edited?.Invoke();

	public void Show(string? text)
	{
		problem.Text = text;
		problem.IsVisible = !string.IsNullOrEmpty(text);
	}

	/// <summary>The control for a field. <paramref name="page"/> hosts the tag read's screen.</summary>
	public static TaskControl For(FieldSpec field, string taskId, Page page) => field.Kind switch
	{
		ControlKind.Text => new TextControl(field, Keyboard.Text),
		ControlKind.Email => new TextControl(field, Keyboard.Email),
		ControlKind.Date => new DateControl(field, withTime: false),
		ControlKind.DateTime => new DateControl(field, withTime: true),
		ControlKind.Choice => new ChoiceControl(field),
		ControlKind.Switch => new SwitchControl(field),
		ControlKind.Number => new NumberControl(field, null),
		ControlKind.Weight => new NumberControl(field, "g"),
		ControlKind.Lines => new LinesControl(field),
		ControlKind.Confirm => new ConfirmControl(field),
		ControlKind.Photo => new PhotoControl(field, taskId),
		ControlKind.Scan or ControlKind.Entity => new ScanControl(field, taskId, page),
		_ => throw new ArgumentOutOfRangeException(nameof(field)),
	};

	protected static string? DefaultText(FieldSpec field) => field.Default is null ? null : TaskForm.ChoiceText(field.Default);
}

sealed class TextControl : TaskControl
{
	readonly Entry entry;

	public TextControl(FieldSpec field, Keyboard keyboard) : base(field)
	{
		entry = TaskTheme.Entry(keyboard);
		entry.Text = DefaultText(field);
		Body.Add(entry);
	}

	public override JsonNode? Value => entry.Text;
}

sealed class DateControl : TaskControl
{
	readonly DatePicker date = new() { MinimumHeightRequest = TaskTheme.Touch, FontSize = 18 };
	readonly TimePicker time = new() { MinimumHeightRequest = TaskTheme.Touch, FontSize = 18 };
	readonly Switch given = new() { IsToggled = true };
	readonly bool withTime;

	public DateControl(FieldSpec field, bool withTime) : base(field)
	{
		this.withTime = withTime;
		var start = DateTime.Now;
		if (DefaultText(field) is { } text && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out var at))
			start = at.LocalDateTime;
		date.Date = start.Date;
		time.Time = start.TimeOfDay;
		var row = new HorizontalStackLayout { Spacing = 16, Children = { date } };
		if (withTime) row.Add(time);
		if (!field.Required)
		{
			// An optional date can be left out.
			given.IsToggled = field.Default is not null;
			row.IsVisible = given.IsToggled;
			given.Toggled += (_, e) => row.IsVisible = e.Value;
			Body.Add(new HorizontalStackLayout { Spacing = 8, Children = { given, TaskTheme.Body(withTime ? "Give a time" : "Give a date", 15) } });
		}
		Body.Add(row);
	}

	public override JsonNode? Value
	{
		get
		{
			if (!given.IsToggled || date.Date is not { } day) return null;
			if (!withTime) return TaskForm.DateText(day);
			var local = day.Date + (time.Time ?? TimeSpan.Zero);
			return TaskForm.DateTimeText(local, TimeZoneInfo.Local.GetUtcOffset(local));
		}
	}
}

sealed class ChoiceControl : TaskControl
{
	string? chosen;
	readonly Picker? picker;

	public ChoiceControl(FieldSpec field) : base(field)
	{
		var options = field.Options ?? [];
		chosen = DefaultText(field);
		if (options.Length <= 5)
		{
			// Up to five: one tap each, as the web's segmented buttons.
			var buttons = new List<Button>();
			var row = new FlexLayout { Wrap = Microsoft.Maui.Layouts.FlexWrap.Wrap };
			foreach (var option in options)
			{
				var button = TaskTheme.Quiet(option);
				button.Margin = new Thickness(0, 0, 8, 8);
				button.Padding = new Thickness(18, 0);
				button.Clicked += (_, _) =>
				{
					// A second tap on an optional choice clears it.
					chosen = chosen == option && !field.Required ? null : option;
					foreach (var b in buttons) TaskTheme.Chosen(b, b.Text == chosen);
				};
				TaskTheme.Chosen(button, option == chosen);
				buttons.Add(button);
				row.Add(button);
			}
			Body.Add(row);
		}
		else
		{
			picker = new Picker { ItemsSource = options, Title = "Choose", FontSize = 18, MinimumHeightRequest = TaskTheme.Touch };
			if (chosen is not null) picker.SelectedItem = chosen;
			Body.Add(picker);
		}
	}

	public override JsonNode? Value => picker is null ? chosen : picker.SelectedItem as string;
}

sealed class SwitchControl : TaskControl
{
	readonly Switch toggle = new();

	public SwitchControl(FieldSpec field) : base(field)
	{
		toggle.IsToggled = field.Default is JsonValue v && v.TryGetValue<bool>(out var on) && on;
		Body.Add(toggle);
	}

	public override JsonNode? Value => toggle.IsToggled;
}

sealed class NumberControl : TaskControl
{
	readonly Entry entry;

	public NumberControl(FieldSpec field, string? unit) : base(field)
	{
		entry = TaskTheme.Entry(Keyboard.Numeric, unit is null ? null : "grams");
		entry.Text = DefaultText(field);
		entry.HorizontalOptions = LayoutOptions.Fill;
		var row = new Grid { ColumnDefinitions = [new(GridLength.Star), new(GridLength.Auto), new(GridLength.Auto)], ColumnSpacing = 8 };
		row.Add(entry, 0);
		if (unit is not null)
		{
			row.Add(TaskTheme.Body(unit, 18).Also(l => l.VerticalOptions = LayoutOptions.Center), 1);
		}
		else if (field.Type == "integer")
		{
			// A whole number gets a stepper, kept in its bounds.
			var less = TaskTheme.Quiet("−");
			var more = TaskTheme.Quiet("+");
			less.WidthRequest = more.WidthRequest = TaskTheme.Touch;
			less.Clicked += (_, _) => Step(-1);
			more.Clicked += (_, _) => Step(1);
			row.Add(less, 1);
			row.Add(more, 2);
		}
		Body.Add(row);
		if (field.Min is not null || field.Max is not null)
			Body.Add(TaskTheme.Small(field.Min is { } min && field.Max is { } max ? $"From {Show(min)} to {Show(max)}" : field.Min is { } lo ? $"At least {Show(lo)}" : $"At most {Show(field.Max!.Value)}"));
	}

	static string Show(double n) => n.ToString(CultureInfo.InvariantCulture);

	void Step(int by)
	{
		var now = long.TryParse(entry.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) ? n : (long)(Field.Min ?? 0) - (by > 0 ? 1 : -1);
		var next = (double)(now + by);
		if (Field.Min is { } min && next < min) next = min;
		if (Field.Max is { } max && next > max) next = max;
		entry.Text = Show(next);
	}

	public override JsonNode? Value => entry.Text;
}

sealed class LinesControl : TaskControl
{
	readonly Editor editor = new() { AutoSize = EditorAutoSizeOption.TextChanges, MinimumHeightRequest = 96, FontSize = 17 };

	public LinesControl(FieldSpec field) : base(field)
	{
		if (field.Default is JsonArray items) editor.Text = string.Join("\n", items.Select(TaskForm.ChoiceText));
		Body.Add(editor);
		Body.Add(TaskTheme.Small("One per line."));
	}

	public override JsonNode? Value => editor.Text;
}

/// <summary>A confirm has no input: its answer is true when the person sends. Its label goes on the send button when it is the only field.</summary>
sealed class ConfirmControl : TaskControl
{
	public ConfirmControl(FieldSpec field) : base(field) => Body.Add(TaskTheme.Body(field.Label, 17));

	public override JsonNode? Value => true;
}

/// <summary>
/// A photo field: "Take a photo", kept on the task. #9003 — with <c>attach_to</c> it is kept on
/// that entity, and the control also offers the entity's photos to pick (a tap picks one and,
/// as an upload does, may send the answer). One that attaches to a scan field waits until that
/// field holds a code (<see cref="TaskForm.PhotoWaits"/>), and says so; a new code drops the
/// photo the old one named. <see cref="TaskPage"/> wires <see cref="Follow"/>.
/// </summary>
sealed class PhotoControl : TaskControl
{
	const int PhotosShown = 12;
	readonly string taskId;
	readonly Button take = TaskTheme.Quiet("Take a photo");
	readonly Label waits = TaskTheme.Small("");
	readonly Label pickLabel = TaskTheme.Small("Or pick a photo it has");
	readonly FlexLayout photos = new() { Wrap = Microsoft.Maui.Layouts.FlexWrap.Wrap, IsVisible = false };
	readonly Image preview = new() { HeightRequest = 180, Aspect = Aspect.AspectFit, IsVisible = false };
	readonly Label state = TaskTheme.Small("");
	string? attachment;
	bool busy;
	Func<string?> source = () => null;
	Func<string?> waiting = () => null;
	// The source code the shown photos (and the answer) belong to; "" before the first read.
	string? shownFor = "";
	int reads;

	public PhotoControl(FieldSpec field, string taskId) : base(field)
	{
		this.taskId = taskId;
		take.Clicked += async (_, _) =>
		{
			busy = true;
			Refresh();
			try { await Take(); }
			finally
			{
				busy = false;
				Refresh();
			}
		};
		waits.IsVisible = false;
		pickLabel.IsVisible = false;
		Body.Add(take);
		Body.Add(waits);
		Body.Add(pickLabel);
		Body.Add(photos);
		Body.Add(preview);
		Body.Add(state);
		// A fixed entity's photos now; one named by a field once TaskPage follows that field.
		if (field.AttachTo is not null) Refresh();
	}

	/// <summary>#9003 — the code of the field the photo attaches to, and why it cannot be taken yet (<see cref="TaskForm.PhotoWaits"/>).</summary>
	public void Follow(Func<string?> code, Func<string?> why)
	{
		source = code;
		waiting = why;
		Refresh();
	}

	/// <summary>Draws the wait and, once the entity is known, its photos.</summary>
	public void Refresh()
	{
		var why = waiting();
		waits.Text = why;
		waits.IsVisible = why is not null;
		take.IsEnabled = why is null && !busy;
		if (!Field.Attached) return;
		var code = why is null ? source() : null;
		if (code == shownFor) return;
		if (shownFor is not "" && attachment is not null)
		{
			// Another code names another entity: the photo was the old one's.
			attachment = null;
			preview.IsVisible = false;
			state.Text = "";
		}
		shownFor = code;
		_ = LoadPhotos(code, why is null);
	}

	async Task LoadPhotos(string? code, bool ready)
	{
		var read = ++reads;
		photos.Children.Clear();
		photos.IsVisible = pickLabel.IsVisible = false;
		if (!ready) return;
		var listed = await TaskInbox.Instance.Photos(taskId, Field, code);
		foreach (var (id, filename) in listed.Take(PhotosShown))
		{
			var bytes = await TaskInbox.Instance.FieldImage(taskId, id, Field, code);
			if (read != reads) return;
			if (bytes is null) continue;
			var tile = new ImageButton
			{
				Source = ImageSource.FromStream(() => new MemoryStream(bytes)),
				WidthRequest = 84,
				HeightRequest = 84,
				Aspect = Aspect.AspectFill,
				Margin = new Thickness(0, 0, 8, 8),
				CornerRadius = 8,
			};
			SemanticProperties.SetDescription(tile, filename);
			tile.Clicked += (_, _) => Choose(id, filename, bytes);
			photos.Children.Add(tile);
		}
		if (read != reads) return;
		photos.IsVisible = pickLabel.IsVisible = photos.Children.Count > 0;
	}

	void Choose(string id, string filename, byte[] bytes)
	{
		if (busy) return;
		Show(null);
		attachment = id;
		preview.Source = ImageSource.FromStream(() => new MemoryStream(bytes));
		preview.IsVisible = true;
		state.Text = $"Picked {filename}.";
		RaiseMatched("Sent the photo");
	}

	async Task Take()
	{
		Show(null);
		(byte[] Bytes, string MediaType)? photo;
		try { photo = await TaskReads.TakePhoto(Field.Label); }
		catch (InvalidOperationException error) { Show(error.Message); return; }
		if (photo is not { } taken) return;
		state.Text = "Sending the photo…";
		var sentFor = source();
		try
		{
			var uploaded = await TaskInbox.Instance.UploadPhoto(taskId, Field, sentFor, taken.Bytes, taken.MediaType);
			// Another code was scanned meanwhile: the photo is the old entity's.
			if (source() != sentFor)
			{
				state.Text = "";
				return;
			}
			attachment = uploaded;
			preview.Source = ImageSource.FromStream(() => new MemoryStream(taken.Bytes));
			preview.IsVisible = true;
			state.Text = "Photo added.";
			take.Text = "Take another photo";
			RaiseMatched("Sent the photo");
		}
		catch (Exception error)
		{
			state.Text = "";
			// The old entity's refusal says nothing about the code the field holds now.
			if (source() != sentFor) return;
			Show(error is InvalidOperationException ? error.Message : "The photo was not sent. Check the connection and take it again.");
		}
	}

	public override JsonNode? Value => attachment;
}

/// <summary>
/// A scan or entity field, as the web's ScanField: a typed code, "Hold a tag" (the app's NFC
/// reader) or "Scan a code" (a photo), the last two looked up by core (<c>task-scan</c>). The
/// code and what it names show before the answer is sent; a code that does not fit is refused.
///
/// #8787 — a read that matches (<see cref="TaskForm.OutcomeOf"/>) raises <c>Matched</c>, and the
/// page may send the answer by itself. A read with no match, in a field that takes spools,
/// opens the pick step: the read's code goes into the code entry, and the person types or fixes
/// the spool's code and presses Enter. Enter looks the code up (<c>task-scan</c>, #8828), and
/// only a found row that the field takes fills the field and raises <c>Matched</c>; any other
/// code keeps the step open and says why. Until a lookup fills it, a code typed in the pick step
/// is not the field's answer (<see cref="TaskForm.TypedIsAnswer"/>), and a manual Send says to
/// press Enter. "Back to the scan" clears it and sends nothing. A read that several things
/// match, such as a box's EAN, lists them (<see cref="HitList"/>, #9505); a tap looks that one up
/// in the same way. The list is the pick step too (#11448): a code typed under it replaces the
/// list with the step's panel, and needs Enter's lookup.
/// </summary>
sealed class ScanControl : TaskControl
{
	const string Misfit = "That is not one of the codes this question asks for.";
	const string NoMatch = "No match. Type the spool's code from its label, then press Enter. Or read it again.";
	const string NotListed = "Type the code from the label, then press Enter. Or read it again.";
	readonly string taskId;
	readonly Page page;
	readonly Entry code;
	readonly ContentView found = new();
	readonly HitList hits = new();
	readonly VerticalStackLayout picker = new() { Spacing = 8, IsVisible = false };
	readonly Label lead = TaskTheme.Body(NoMatch, 15);
	string? value;
	// A code the pick step refused, and why: it is not the answer until the entry changes.
	string? refused;
	string? refusedWhy;
	bool picking;
	bool looking;
	// While Choose puts a tapped hit's code in the entry.
	bool choosing;

	// What a typed code must be: the scan field's expects, or an entity field's kind.
	JsonObject? Expects => Field.Expects ?? (Field.EntityKind is { } kind ? new JsonObject { ["kinds"] = new JsonArray(kind) } : null);

	public ScanControl(FieldSpec field, string taskId, Page page) : base(field)
	{
		this.taskId = taskId;
		this.page = page;
		code = TaskTheme.Entry(Keyboard.Create(KeyboardFlags.CapitalizeCharacter), "Type a code, such as S-12");
		code.FontFamily = "monospace";
		code.TextChanged += (_, _) =>
		{
			// A typed code is the answer only once it is whole (Enter, or leaving the entry).
			value = null;
			refused = null;
			found.Content = null;
			// A tapped hit's code (Choose) keeps the list, so a refused one leaves the others.
			if (!choosing)
			{
				hits.Clear();
				// With the list gone, the pick step says that the code needs Enter (#11448).
				picker.IsVisible = picking;
			}
			Show(null);
			RaiseEdited();
		};
		code.Completed += async (_, _) =>
		{
			if (!picking)
			{
				Typed();
				RaiseEdited();
				return;
			}
			// In the pick step a typed code is never the answer by itself: Enter looks it up.
			var typed = TaskForm.CanonicalCode(code.Text?.Trim() ?? "");
			// Enter again with no edit (TextChanged did not clear refused) looks nothing up again.
			if (typed.Length == 0 || typed == refused) return;
			if (!TaskForm.CodeFits(typed, Expects))
			{
				Show(Misfit);
				return;
			}
			await Pick(typed);
		};
		code.Unfocused += (_, _) =>
		{
			Typed();
			RaiseEdited();
		};
		var back = TaskTheme.Quiet("Back to the scan");
		back.Clicked += (_, _) =>
		{
			ClosePicker();
			code.Text = "";
			value = null;
			Show(null);
		};
		picker.Add(lead);
		picker.Add(back);
		var tag = TaskTheme.Quiet("Hold a tag");
		tag.Clicked += async (_, _) => await Read(tag, fromTag: true);
		var camera = TaskTheme.Quiet("Scan a code");
		camera.Clicked += async (_, _) => await Read(camera, fromTag: false);
		var buttons = new Grid { ColumnDefinitions = [new(GridLength.Star), new(GridLength.Star)], ColumnSpacing = 8 };
		buttons.Add(tag, 0);
		buttons.Add(camera, 1);
		Body.Add(buttons);
		Body.Add(picker);
		Body.Add(code);
		Body.Add(found);
		Body.Add(hits);
		hits.Picked += async hit => await Choose(hit);
	}

	/// <summary>
	/// #9505 — a tapped hit. It fills the field as a code typed in the pick step does: only once
	/// core's lookup names it and the field takes it (#8828), so until then it answers nothing.
	/// </summary>
	async Task Choose(FindHit hit)
	{
		if (looking || hit.Code is null) return;
		picking = true;
		choosing = true;
		code.Text = hit.Code;
		choosing = false;
		var typed = TaskForm.CanonicalCode(hit.Code);
		await Pick(typed);
		// Not filled: the pick step says why, and Enter looks the code up again. A read or an edit
		// during the lookup changed the entry: the step stays as that left it (an edit shows it).
		if (value is null && TaskForm.CanonicalCode(code.Text ?? "") == typed) picker.IsVisible = true;
	}

	void ClosePicker()
	{
		picking = false;
		picker.IsVisible = false;
	}

	/// <summary>#8787 — the pick step for a read with no match, with the read's code in the entry.</summary>
	void OpenPicker(string search, string why)
	{
		code.Text = search;
		lead.Text = NoMatch;
		picking = true;
		picker.IsVisible = true;
		Show(why);
		code.Focus();
	}

	void Typed()
	{
		var text = code.Text?.Trim() ?? "";
		if (text.Length == 0 || value is not null) return;
		var canonical = TaskForm.CanonicalCode(text);
		if (canonical == refused) return;
		if (!TaskForm.CodeFits(canonical, Expects))
		{
			Show(Misfit);
			return;
		}
		// The server checks what the code names when the answer is sent. In the pick step only
		// a lookup fills the field (Pick), so another field's match cannot send an unchecked code.
		if (TaskForm.TypedIsAnswer(canonical, Expects, picking)) value = canonical;
	}

	async Task Read(Button button, bool fromTag)
	{
		button.IsEnabled = false;
		Show(null);
		try
		{
			ScanResult result;
			if (fromTag)
			{
				var dump = await TaskReads.ReadTag(page.Navigation);
				if (dump is null) return;
				// Only a read that was made replaces the list: a cancelled one leaves it.
				hits.Clear();
				result = await TaskInbox.Instance.Scan(taskId, Field.Name, dump, null, null);
			}
			else
			{
				if (await TaskReads.TakePhoto("Photo of the code") is not { } photo) return;
				hits.Clear();
				result = await TaskInbox.Instance.Scan(taskId, Field.Name, null, photo.Bytes, photo.MediaType);
			}
			var others = (result.Groups ?? []).Any(g => g.Sections.Any(s => s.Hits.Length > 0));
			var why = result.Code is not null || others ? Misfit : fromTag ? "Nothing here matches that tag." : "Nothing here matches the photo. If it shows a code, take it again, closer.";
			switch (TaskForm.OutcomeOf(result, Expects))
			{
				case ReadOutcome.Hits:
					// An earlier answer goes: this read is not it. The list is the pick step (#11448):
					// a code typed instead of a tap needs Enter's lookup, and holds another field's
					// read. Its panel stays hidden until then (code.TextChanged).
					code.Text = "";
					lead.Text = NotListed;
					picking = true;
					picker.IsVisible = false;
					hits.Draw(result.Groups!, "Tap the one you have.");
					return;
				case ReadOutcome.Picker:
					OpenPicker(TaskForm.PickerSearch(result), why);
					hits.Draw(result.Groups ?? [], null);
					return;
				case ReadOutcome.Refuse:
					Show(why);
					hits.Draw(result.Groups ?? [], null);
					return;
			}
			Fill(result);
		}
		catch (Exception error)
		{
			Show(error is InvalidOperationException ? error.Message : "The read was not looked up. Check the connection and read it again.");
		}
		finally { button.IsEnabled = true; }
	}

	/// <summary>A read or a lookup that matched: the field shows what the code names, and the page may send.</summary>
	void Fill(ScanResult result)
	{
		ClosePicker();
		hits.Clear();
		code.Text = result.Code;
		value = result.Code;
		RaiseEdited();
		found.Content = TaskTheme.Card(new VerticalStackLayout
		{
			Spacing = 2,
			Children = { TaskTheme.Body(result.Name ?? result.Code!, 17), TaskTheme.Small(result.Code!) },
		}, 12);
		RaiseMatched($"Sent {result.Code}");
	}

	/// <summary>
	/// #8828 — Enter in the pick step. The code has the right shape, but only core knows if a row
	/// has it: look it up as a read is, and fill the field only for a found row the field takes.
	/// A refused code is not the field's value until the entry changes, so another field's match
	/// cannot send it.
	/// </summary>
	async Task Pick(string typed)
	{
		if (looking) return;
		looking = true;
		try
		{
			var result = await TaskInbox.Instance.Scan(taskId, Field.Name, TaskForm.CodeTag(typed), null, null);
			// The person changed the code during the lookup: this answer is for an old code.
			if (TaskForm.CanonicalCode(code.Text ?? "") != typed) return;
			if (TaskForm.PickFills(result))
			{
				Fill(result);
				return;
			}
			value = null;
			refused = typed;
			refusedWhy = result.Code is not null ? Misfit : TaskForm.UnknownCode(Expects);
			Show(refusedWhy);
		}
		catch (Exception error)
		{
			value = null;
			Show(error is InvalidOperationException ? error.Message : "The code was not looked up. Check the connection and press Enter again.");
		}
		finally { looking = false; }
	}

	public override JsonNode? Value
	{
		get
		{
			Typed();
			return value;
		}
	}

	bool Refused => refused is not null && TaskForm.CanonicalCode(code.Text?.Trim() ?? "") == refused;

	public override bool HoldsRead => TaskForm.HoldsRead(LocalProblem, Refused);

	public override string? LocalProblem
	{
		get
		{
			var text = code.Text?.Trim() ?? "";
			if (Refused) return refusedWhy;
			if (value is not null || text.Length == 0) return null;
			if (!TaskForm.CodeFits(text, Expects)) return Misfit;
			// A pick-step code not looked up yet (or whose lookup failed) does not send.
			return picking ? TaskForm.PickNotLookedUp : null;
		}
	}
}

/// <summary>
/// #9505 — the finder's hits under a scan field, grouped by the code read, then by kind. Each row
/// says why it matched, with the matched part in bold. A kind the field does not take is a closed
/// heading marked "not asked for", and its rows do nothing.
/// </summary>
sealed class HitList : VerticalStackLayout
{
	/// <summary>The rows a section shows before "Show more".</summary>
	const int First = 8;

	public event Action<FindHit>? Picked;

	public HitList() => Spacing = 12;

	/// <summary>Draws the groups that have hits, under <paramref name="lead"/>.</summary>
	public void Draw(FindGroup[] groups, string? lead)
	{
		Children.Clear();
		var shown = groups.Where(g => g.Sections.Any(s => s.Hits.Length > 0)).ToArray();
		if (shown.Length == 0) return;
		if (lead is not null) Add(TaskTheme.FieldLabel(lead));
		foreach (var group in shown)
		{
			var stack = new VerticalStackLayout { Spacing = 8 };
			// One code needs no heading: each row's match says it.
			if (shown.Length > 1 && group.Code is { } code) stack.Add(TaskTheme.Small($"Code {code}"));
			foreach (var section in group.Sections.Where(s => s.Hits.Length > 0)) stack.Add(Section(section));
			Add(stack);
		}
	}

	View Section(FindSection section)
	{
		var stack = new VerticalStackLayout { Spacing = 8 };
		var rows = new VerticalStackLayout { Spacing = 8, IsVisible = !section.Folded };
		var name = $"{section.Label} ({section.Count})" + (section.AskedFor ? "" : ", not asked for");
		if (section.Folded)
		{
			var heading = TaskTheme.Quiet($"Show {name}");
			heading.Clicked += (_, _) =>
			{
				rows.IsVisible = !rows.IsVisible;
				heading.Text = (rows.IsVisible ? "Hide " : "Show ") + name;
			};
			stack.Add(heading);
		}
		else stack.Add(TaskTheme.Small(name));
		// Core sends the first of a long list: say so, whether or not the rest is open.
		var left = section.Count > section.Hits.Length
			? TaskTheme.Small($"This list has {section.Hits.Length} of {section.Count}. Type the code from the label for another one.") : null;
		foreach (var hit in section.Hits.Take(First)) rows.Add(Row(hit));
		if (section.Hits.Length > First)
		{
			var more = TaskTheme.Quiet($"Show {section.Hits.Length - First} more");
			more.Clicked += (_, _) =>
			{
				rows.Remove(more);
				foreach (var hit in section.Hits.Skip(First)) rows.Insert(rows.Count - (left is null ? 0 : 1), Row(hit));
			};
			rows.Add(more);
		}
		if (left is not null) rows.Add(left);
		stack.Add(rows);
		return stack;
	}

	View Row(FindHit hit)
	{
		var text = new VerticalStackLayout { Spacing = 2, VerticalOptions = LayoutOptions.Center };
		text.Add(TaskTheme.Body(hit.Title, 17));
		if (hit.Subtitle is { Length: > 0 } subtitle) text.Add(TaskTheme.Small(subtitle));
		var state = string.Join(", ", new[] { hit.Archived ? "Archived" : null, hit.Badge }.Where(s => !string.IsNullOrEmpty(s)));
		if (state.Length > 0) text.Add(TaskTheme.Small(state).Also(l => l.FontFamily = "OpenSansSemibold"));
		if (hit.MatchValue.Length > 0)
		{
			var why = new FormattedString();
			why.Spans.Add(new Span { Text = $"{hit.MatchLabel}: " });
			foreach (var (part, matched) in TaskForm.Marked(hit.MatchValue, hit.Spans))
				why.Spans.Add(new Span { Text = part, FontAttributes = matched ? FontAttributes.Bold : FontAttributes.None });
			text.Add(TaskTheme.Small("").Also(l => l.FormattedText = why));
		}
		var row = new Grid { ColumnDefinitions = [new(GridLength.Auto), new(GridLength.Star)], ColumnSpacing = 12, MinimumHeightRequest = TaskTheme.Touch };
		if (TaskTheme.Swatch(hit.Swatch, 32) is { } swatch) row.Add(swatch, 0);
		row.Add(text, 1);
		var card = TaskTheme.Card(row, 12);
		SemanticProperties.SetDescription(card, string.Join(". ", new[] { hit.Title, hit.Subtitle, state }.Where(s => !string.IsNullOrEmpty(s))));
		if (hit.Fits && hit.Code is not null)
		{
			var tap = new TapGestureRecognizer();
			tap.Tapped += (_, _) => Picked?.Invoke(hit);
			card.GestureRecognizers.Add(tap);
		}
		return card;
	}
}

static class ViewExtensions
{
	public static T Also<T>(this T view, Action<T> change)
	{
		change(view);
		return view;
	}
}
