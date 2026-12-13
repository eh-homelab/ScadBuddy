using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>
/// One flow question, drawn natively from its schema and context (#8574, spec §6.3, §6.4): the
/// title, the context, a control per field, and one send button pinned at the bottom. A task the
/// app cannot draw opens the web task screen instead (<see cref="Open"/>). The answer goes
/// through core's device route to the same check as a web answer.
/// </summary>
sealed class TaskPage : ContentPage
{
	readonly DeviceTask task;

	/// <summary>The task this page shows.</summary>
	public string TaskId => task.Id;
	readonly IReadOnlyList<FieldSpec> fields;
	readonly List<TaskControl> controls = [];
	readonly Label formProblem = TaskTheme.Problem();
	readonly Button send;
	// One answer keeps its key on every try, so a reply lost on the way is not answered twice.
	string key = Guid.NewGuid().ToString();
	bool sending, closed;

	TaskPage(DeviceTask task, IReadOnlyList<FieldSpec> fields, Action<Uri> openLink)
	{
		this.task = task;
		this.fields = fields;
		Title = "Task";
		TaskTheme.Page(this);

		var stack = new VerticalStackLayout { Padding = new Thickness(16, 20, 16, 24), Spacing = 18 };
		stack.Add(TaskTheme.Title(task.Title));
		if (task.Place is { Length: > 0 } place) stack.Add(TaskTheme.Small("At " + place));
		foreach (var block in TaskForm.Blocks(task)) stack.Add(ContextViews.For(block, task.Id, openLink));
		foreach (var field in fields)
		{
			var control = TaskControl.For(field, task.Id, this);
			control.Matched += async (matched, sent) => await AutoSend(matched, sent);
			controls.Add(control);
			stack.Add(control);
		}
		// #9003: a photo that attaches to a scan field follows it.
		foreach (var photo in controls.OfType<PhotoControl>())
		{
			if (controls.FirstOrDefault(c => c.Field.Name == photo.Field.AttachField) is not { } from) continue;
			photo.Follow(
				() => TaskForm.ChoiceText(from.Value),
				() => TaskForm.PhotoWaits(fields, controls.ToDictionary(c => c.Field.Name, c => c.Value), photo.Field));
			from.Edited += photo.Refresh;
		}
		stack.Add(formProblem);

		send = TaskTheme.Primary(TaskForm.SendText(fields));
		send.Clicked += async (_, _) => await Send();
		var grid = new Grid { RowDefinitions = [new(GridLength.Star), new(GridLength.Auto)] };
		grid.Add(new ScrollView { Content = stack }, 0, 0);
		grid.Add(new ContentView { Padding = new Thickness(16, 8, 16, 16), Content = send }, 0, 1);
		Content = grid;
	}

	/// <summary>
	/// Opens a task: its native screen, or the web task screen when the app cannot draw it
	/// (<c>native</c> false, a <c>ui</c> module, or a field the app does not know: never a half form).
	/// </summary>
	public static async Task Open(INavigation navigation, DeviceTask listed, Action<DeviceTask> openWeb, Action<Uri> openLink, Page host)
	{
		DeviceTask? task;
		try { task = await TaskInbox.Instance.Get(listed.Id); }
		catch (NotPairedException)
		{
			await host.DisplayAlertAsync("Not paired", "This phone's pairing with ScadBuddy ended. Pair it again from ScadBuddy's Devices page.", "OK");
			return;
		}
		catch (Exception)
		{
			await host.DisplayAlertAsync("Not opened", "ScadBuddy could not be reached. Check the connection and open the question again.", "OK");
			return;
		}
		if (task is null || task.State != "open")
		{
			await host.DisplayAlertAsync("Answered", "This question is no longer open.", "OK");
			return;
		}
		if (!task.Native || task.Ui is not null || TaskForm.Fields(task.Schema) is not { } fields)
		{
			openWeb(task);
			return;
		}
		await navigation.PushAsync(new TaskPage(task, fields, openLink));
	}

	// The page follows its task from its first appearing until it leaves the navigation stack,
	// so a task answered on the web while the tag reader or the camera is up still closes it
	// when the person comes back.
	bool following, visible, left;

	protected override void OnAppearing()
	{
		base.OnAppearing();
		visible = true;
		if (!following)
		{
			following = true;
			TaskInbox.Instance.Left += OnLeft;
		}
		if (left && !sending) _ = Close(LeftReason());
	}

	protected override void OnDisappearing()
	{
		visible = false;
		base.OnDisappearing();
	}

	protected override void OnNavigatedFrom(NavigatedFromEventArgs args)
	{
		base.OnNavigatedFrom(args);
		if (following && !Navigation.NavigationStack.Contains(this))
		{
			following = false;
			TaskInbox.Instance.Left -= OnLeft;
		}
	}

	// Answered on the web (or cancelled) while the phone shows it. Behind a modal (the tag
	// reader, the camera), the page closes when it appears again.
	void OnLeft(string id)
	{
		if (id != task.Id) return;
		left = true;
		// While sending, the reply decides (Send closes after a failed send that finds it left).
		if (visible && !sending) MainThread.BeginInvokeOnMainThread(async () => await Close(LeftReason()));
	}

	// Why the task left: turned off for this phone, else answered elsewhere.
	static string LeftReason() => TaskInbox.Instance.Off
		? "Flow questions are turned off for this phone. Turn them on for it on ScadBuddy's Devices page."
		: "Someone already answered this question.";

	async Task Close(string? why)
	{
		if (closed) return;
		closed = true;
		if (why is not null) await DisplayAlertAsync("Answered", why, "OK");
		if (Navigation.NavigationStack.Contains(this)) await Navigation.PopAsync();
	}

	/// <summary>
	/// #8787 — a read or a photo matched its field: the answer sends by itself when every
	/// required field is filled and the field does not opt out (<see cref="TaskForm.AutoSends"/>).
	/// It takes the same route, key and replies as a tap on Send.
	/// </summary>
	async Task AutoSend(TaskControl matched, string sent)
	{
		if (sending || closed) return;
		var values = controls.ToDictionary(c => c.Field.Name, c => c.Value);
		if (!TaskForm.AutoSends(fields, values, matched.Field) || controls.Any(c => c.HoldsRead)) return;
		await Send(sent);
	}

	async Task Send(string? sent = null)
	{
		if (sending || closed) return;
		var values = controls.ToDictionary(c => c.Field.Name, c => c.Value);
		var problems = TaskForm.Check(fields, values);
		var shown = false;
		foreach (var control in controls)
		{
			var problem = control.LocalProblem ?? problems.FirstOrDefault(p => p.Field == control.Field.Name).Message;
			control.Show(problem);
			shown |= problem is not null;
		}
		formProblem.IsVisible = false;
		if (shown) return;

		sending = true;
		send.IsEnabled = false;
		var label = send.Text;
		send.Text = "Sending…";
		try
		{
			var result = await TaskInbox.Instance.Answer(task.Id, TaskForm.Answer(fields, values), key);
			switch (result.Status)
			{
				case 200 or 202:
					NfcBridge.Notify(sent ?? "Sent");
					await Close(null);
					return;
				case 409 or 404:
					await Close("Someone already answered this question.");
					return;
				case 422:
					// The answer was refused: a changed answer is a new one, with a key of its own.
					key = Guid.NewGuid().ToString();
					foreach (var control in controls)
						control.Show(result.Problems.FirstOrDefault(p => p.Field == control.Field.Name || p.Field.StartsWith(control.Field.Name + "/")).Message);
					var rest = result.Problems.Where(p => controls.All(c => p.Field != c.Field.Name && !p.Field.StartsWith(c.Field.Name + "/"))).Select(p => p.Message).ToList();
					Form(rest.Count > 0 ? string.Join("\n", rest) : result.Problems.Count == 0 ? "ScadBuddy refused the answer." : null);
					return;
				case 403 when TaskInbox.Instance.Off:
					await Close("This phone may not answer questions now. Turn on Flow questions for it on ScadBuddy's Devices page.");
					return;
				case 401:
					await Close("This phone's pairing with ScadBuddy ended.");
					return;
				case 0:
					// The task left while the answer was on its way: say why, not "send again".
					if (left) { await Close(LeftReason()); return; }
					Form("Not sent. Check the connection and send again.");
					return;
				default:
					if (left) { await Close(LeftReason()); return; }
					Form($"Not sent: ScadBuddy answered {result.Status}. Send again.");
					return;
			}
		}
		finally
		{
			sending = false;
			send.IsEnabled = true;
			send.Text = label;
		}
	}

	void Form(string? text)
	{
		formProblem.Text = text;
		formProblem.IsVisible = text is not null;
	}
}
