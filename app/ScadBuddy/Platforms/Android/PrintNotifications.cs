using Android.App;
using Android.Content;

namespace ScadBuddy;

/// <summary>
/// The Android notifications of the printers' notices (#11911): a print that runs, one that paused,
/// failed or finished, an error, a plate to clear. <see cref="DeviceLink"/> reads them after each
/// heartbeat it sends, so they come with the app behind for as long as <see cref="TaskService"/>
/// holds the link. Two channels, which a person can turn off in Android's settings:
/// <c>prints</c> (low, no sound) and <c>printers</c> (high) for what needs somebody. A tap opens
/// the printer's page in the web view. A notice alerts once for each new thing it says
/// (<see cref="NoticesSaid"/>).
/// </summary>
static class PrintNotifications
{
	const string Route = "/api/v1/devices/notices";
	const string PrintsChannel = "prints";
	const string PrintersChannel = "printers";
	/// <summary>The extra a tap's intent carries: the web page to open.</summary>
	public const string PathExtra = "web_path";
	const string SaidKey = "scadbuddy.notices.said";
	const int NoticeId = 2;

	// One read, or a Clear, at a time. A read that runs answers for one that comes meanwhile.
	static readonly SemaphoreSlim turn = new(1, 1);

	/// <summary>Reads the notices and shows them. What was not read stays as it is.</summary>
	public static async Task Read(Pairing p, CancellationToken stop)
	{
		if (!turn.Wait(0)) return;
		try
		{
			using var request = DeviceLink.Request(p, HttpMethod.Get, Route);
			using var answer = await DeviceLink.Client.SendAsync(request, stop);
			// A 404 is a core without the route: it has no notices.
			if (!answer.IsSuccessStatusCode) return;
			if (PrintNotice.ReadOf(await answer.Content.ReadAsStringAsync(stop)) is not { } read) return;
			Show(Android.App.Application.Context, read);
		}
		catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
		// The type only: the text could name a job.
		catch (Exception error) { Android.Util.Log.Info(TaskInbox.LogTag, $"notices outcome=error error={error.GetType().Name}"); }
		finally { turn.Release(); }
	}

	/// <summary>The pairing ended: the notifications go.</summary>
	public static async Task Clear()
	{
		await turn.WaitAsync();
		try { Show(Android.App.Application.Context, NoticesRead.None); }
		finally { turn.Release(); }
	}

	static void Show(Context context, NoticesRead read)
	{
		var manager = (NotificationManager)context.GetSystemService(Context.NotificationService)!;
		var said = NoticesSaid.Of(Preferences.Default.Get(SaidKey, "{}"));
		foreach (var id in said.Over(read)) manager.Cancel(id, NoticeId);
		// A notice that may not be posted yet is not said: it is posted once the person allows it.
		if (read.Notices.Count > 0 && TaskNotifications.MayPost(context))
		{
			Channels(manager);
			var shown = (manager.GetActiveNotifications() ?? []).Where(n => n.Id == NoticeId).Select(n => n.Tag).ToHashSet();
			foreach (var notice in read.Notices)
			{
				var step = said.StepFor(notice, shown.Contains(notice.Id));
				if (step == NoticeStep.Leave) continue;
				// Afresh, or Android takes it for an update and makes no sound.
				if (step == NoticeStep.Post) manager.Cancel(notice.Id, NoticeId);
				manager.Notify(notice.Id, NoticeId, Draw(context, notice));
				said.Posted(notice);
			}
		}
		Preferences.Default.Set(SaidKey, said.Stored);
	}

	static Notification Draw(Context context, PrintNotice notice)
	{
		var channel = notice.Attention ? PrintersChannel : PrintsChannel;
		// A locked phone that hides private notifications names no printer and no job.
		var publicVersion = new Notification.Builder(context, channel)
			.SetSmallIcon(Resource.Drawable.ic_stat_scadbuddy)
			.SetColor(TaskNotifications.LogoOrange)
			.SetContentTitle(notice.Attention ? "ScadBuddy: A printer needs you" : "ScadBuddy: Prints")
			.Build();
		var builder = new Notification.Builder(context, channel)
			.SetSmallIcon(Resource.Drawable.ic_stat_scadbuddy)
			.SetColor(TaskNotifications.LogoOrange)
			.SetContentTitle(notice.Title)
			.SetContentIntent(Open(context, notice))
			.SetOnlyAlertOnce(true)
			.SetVisibility(NotificationVisibility.Private)
			.SetPublicVersion(publicVersion)
			.SetShowWhen(false);
		if (notice.Progress is { } progress)
		{
			builder.SetProgress(progress.Max, progress.Value, false);
			builder.SetSubText($"{progress.Label} · {(progress.Max > 0 ? 100 * progress.Value / progress.Max : 0)}%");
		}
		if (notice.Body.Length > 0)
		{
			builder.SetContentText(notice.Body.Split('\n')[0]);
			// Opened, it shows every line.
			if (notice.Body.Contains('\n')) builder.SetStyle(new Notification.BigTextStyle().BigText(notice.Body));
		}
		return builder.Build()!;
	}

	static void Channels(NotificationManager manager)
	{
		manager.CreateNotificationChannel(new NotificationChannel(PrintsChannel, "Prints", NotificationImportance.Low)
		{
			Description = "How far each print is, and that it finished.",
		});
		manager.CreateNotificationChannel(new NotificationChannel(PrintersChannel, "Printers that need you", NotificationImportance.High)
		{
			Description = "A print that paused or failed, a printer's error, a plate to clear.",
		});
	}

	static PendingIntent Open(Context context, PrintNotice notice)
	{
		var intent = new Intent(context, typeof(MainActivity));
		intent.SetFlags(ActivityFlags.SingleTop | ActivityFlags.ClearTop);
		intent.PutExtra(PathExtra, notice.Path);
		// One intent per notice, so each opens its own printer: the action tells them apart.
		intent.SetAction("scadbuddy.notice." + notice.Id);
		return PendingIntent.GetActivity(context, 0, intent, PendingIntentFlags.UpdateCurrent | PendingIntentFlags.Immutable)!;
	}
}
