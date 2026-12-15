namespace ScadBuddy;

/// <summary>
/// A task's context blocks as native views (#8574, spec §6.4; the web's ContextBlocks.tsx): an
/// entity card with the thing's colour, text, an image, a table, a checklist (ticks stay on the
/// phone), an expected weight, a Print label button (#10360), and any other item as names and values. All of it is text and
/// views, never markup.
/// </summary>
static class ContextViews
{
	public static View For(ContextBlock block, string taskId, Action<Uri> openLink) => block switch
	{
		EntityBlock entity => Entity(entity),
		TextBlock text => Text(text.Text, openLink),
		ImageBlock image => Image(image, taskId),
		TableBlock table => Table(table),
		ChecklistBlock list => Checklist(list),
		ExpectBlock expect => TaskTheme.Card(TaskTheme.Body(expect.Text, 22).Also(l => l.FontFamily = "OpenSansSemibold")),
		PairsBlock pairs => Pairs(pairs),
		LabelsBlock labels => Labels(labels, taskId),
		WriteTagBlock tag => WriteTag(tag, openLink),
		_ => new ContentView(),
	};

	static View Entity(EntityBlock card)
	{
		var grid = new Grid { ColumnDefinitions = [new(GridLength.Auto), new(GridLength.Star)], ColumnSpacing = 14 };
		var text = new VerticalStackLayout { Spacing = 2, VerticalOptions = LayoutOptions.Center };
		text.Add(TaskTheme.Body(card.Title, 18).Also(l => l.FontFamily = "OpenSansSemibold"));
		var line = string.Join("  ", new[] { card.Code, card.Subtitle }.Where(s => !string.IsNullOrEmpty(s)));
		if (line.Length > 0) text.Add(TaskTheme.Small(line));
		if (TaskTheme.Swatch(card.Rgba, 44) is { } swatch) grid.Add(swatch, 0);
		grid.Add(text, 1);
		return TaskTheme.Card(grid);
	}

	/// <summary>
	/// Markdown as paragraphs, lists, emphasis and links (spec §6.4, #10359; parsed by
	/// <see cref="TaskText"/>), never markup. A link is underlined text in the primary colour that
	/// keeps its emphasis; a tap hands its address to <paramref name="openLink"/>.
	/// </summary>
	static View Text(string markdown, Action<Uri> openLink)
	{
		var stack = new VerticalStackLayout { Spacing = 8 };
		foreach (var runs in TaskText.Paragraphs(markdown))
		{
			var formatted = new FormattedString();
			foreach (var run in runs) formatted.Spans.Add(SpanOf(run, openLink));
			stack.Add(new Label { FontSize = 16, LineBreakMode = LineBreakMode.WordWrap, FormattedText = formatted });
		}
		return stack;
	}

	static Span SpanOf(TextRun run, Action<Uri> openLink)
	{
		var span = new Span
		{
			Text = run.Text,
			FontAttributes = (run.Bold ? FontAttributes.Bold : FontAttributes.None) | (run.Italic ? FontAttributes.Italic : FontAttributes.None),
		};
		if (run.Code) span.FontFamily = "monospace";
		if (run.Link is not { } link)
		{
			span.SetAppThemeColor(Span.TextColorProperty, Color.FromArgb("#0A0A0A"), Color.FromArgb("#FAFAFA"));
			return span;
		}
		TaskTheme.Link(span);
		span.GestureRecognizers.Add(new TapGestureRecognizer { Command = new Command(() => openLink(link)) });
		return span;
	}

	static View Image(ImageBlock block, string taskId)
	{
		var image = new Image { HeightRequest = 220, Aspect = Aspect.AspectFit };
		var note = TaskTheme.Small("Loading the picture…");
		_ = Load();
		return new VerticalStackLayout { Spacing = 4, Children = { image, note } };

		async Task Load()
		{
			var bytes = await TaskInbox.Instance.Image(taskId, block.AttachmentId);
			await MainThread.InvokeOnMainThreadAsync(() =>
			{
				if (bytes is null)
				{
					note.Text = "The picture could not be loaded.";
					return;
				}
				image.Source = ImageSource.FromStream(() => new MemoryStream(bytes));
				note.IsVisible = false;
			});
		}
	}

	static View Table(TableBlock table)
	{
		var grid = new Grid { ColumnSpacing = 16, RowSpacing = 6 };
		foreach (var _ in table.Columns) grid.ColumnDefinitions.Add(new ColumnDefinition(GridLength.Auto));
		for (var r = 0; r <= table.Rows.Count; r++) grid.RowDefinitions.Add(new RowDefinition(GridLength.Auto));
		for (var c = 0; c < table.Columns.Length; c++)
			grid.Add(TaskTheme.Small(table.Columns[c]).Also(l => l.FontFamily = "OpenSansSemibold"), c, 0);
		for (var r = 0; r < table.Rows.Count; r++)
			for (var c = 0; c < table.Rows[r].Length; c++)
				grid.Add(TaskTheme.Body(table.Rows[r][c], 15), c, r + 1);
		// A wide table scrolls sideways; the page does not.
		return TaskTheme.Card(new ScrollView { Orientation = ScrollOrientation.Horizontal, Content = grid });
	}

	static View Checklist(ChecklistBlock list)
	{
		var stack = new VerticalStackLayout { Spacing = 2 };
		foreach (var item in list.Items)
		{
			var box = new CheckBox { VerticalOptions = LayoutOptions.Center };
			var label = TaskTheme.Body(item);
			label.VerticalOptions = LayoutOptions.Center;
			var row = new Grid { ColumnDefinitions = [new(GridLength.Auto), new(GridLength.Star)], MinimumHeightRequest = TaskTheme.Touch };
			row.Add(box, 0);
			row.Add(label, 1);
			// The whole row ticks, not only the box.
			row.GestureRecognizers.Add(new TapGestureRecognizer { Command = new Command(() => box.IsChecked = !box.IsChecked) });
			stack.Add(row);
		}
		return stack;
	}

	static View Pairs(PairsBlock pairs)
	{
		var grid = new Grid { ColumnDefinitions = [new(new GridLength(2, GridUnitType.Star)), new(new GridLength(3, GridUnitType.Star))], ColumnSpacing = 12, RowSpacing = 6 };
		for (var i = 0; i < pairs.Pairs.Count; i++)
		{
			grid.RowDefinitions.Add(new RowDefinition(GridLength.Auto));
			grid.Add(TaskTheme.Small(pairs.Pairs[i].Name), 0, i);
			grid.Add(TaskTheme.Body(pairs.Pairs[i].Value, 15), 1, i);
		}
		return TaskTheme.Card(grid);
	}

	/// <summary>
	/// #10365 — a write_tag block: its button opens the place's page with <c>?write=tag</c> in the
	/// web view, whose Web NFC is this app's own reader (<c>nfc-polyfill.js</c>).
	/// </summary>
	static View WriteTag(WriteTagBlock block, Action<Uri> openLink)
	{
		var button = TaskTheme.Quiet("Write tag");
		button.Clicked += (_, _) => openLink(new Uri(TaskForm.WriteTagPath(block), UriKind.Relative));
		return TaskTheme.Card(new VerticalStackLayout { Spacing = 8, Children = { TaskTheme.Body(TaskForm.WriteTagText(block), 15), button } });
	}

	/// <summary>
	/// #10360 — a print_labels block: one button that prints its labels on the saved label queue
	/// (core's <c>task-labels</c>), then the line that says what happened. No page opens.
	/// </summary>
	static View Labels(LabelsBlock block, string taskId)
	{
		var button = TaskTheme.Quiet(TaskForm.LabelsButton(block));
		var sent = TaskTheme.Small("");
		var refused = TaskTheme.Problem();
		sent.IsVisible = false;
		button.Clicked += async (_, _) =>
		{
			button.IsEnabled = false;
			button.Text = "Sending…";
			sent.IsVisible = refused.IsVisible = false;
			var (ok, text) = await TaskInbox.Instance.PrintLabels(taskId, block.Index);
			await MainThread.InvokeOnMainThreadAsync(() =>
			{
				button.Text = TaskForm.LabelsButton(block);
				button.IsEnabled = true;
				var line = ok ? sent : refused;
				line.Text = text;
				line.IsVisible = true;
			});
		};
		return TaskTheme.Card(new VerticalStackLayout { Spacing = 8, Children = { button, sent, refused } });
	}
}
