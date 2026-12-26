using Android.App;
using Android.Content;
using Android.OS;

namespace ScadBuddy;

/// <summary>
/// The Android notifications of flow questions (#8574, spec §6.3, §6.5). Channel
/// <c>questions</c> ("Questions for you", high) has one notification per open task, tagged with
/// its id: title the task's title, text its first entity card's title, private on the lock
/// screen (a public version says only "ScadBuddy: Question for you"). A tap opens the task's
/// screen. Channel <c>listening</c> (min) holds the service's own notification. No answer
/// actions in this phase, and no task content beyond the title and that card. A question is
/// cancelled when its task leaves the inbox, and each list read cancels every posted question
/// whose task it does not hold, an earlier process's included (#8788).
/// </summary>
static class TaskNotifications
{
	public const string QuestionsChannel = "questions";
	/// <summary>The logo's orange (frontend/public/logo.svg), the small icon's tint.</summary>
	internal static readonly int LogoOrange = Android.Graphics.Color.ParseColor("#F97316");
	public const string ListeningChannel = "listening";
	/// <summary>The extra a tap's intent carries: the task to open.</summary>
	public const string TaskExtra = "task_id";
	const int QuestionId = 1;

	static bool following;
	static bool tidying;
	// The question waits for the app in front: Android asks only from an activity.
	static bool askWaiting;
	static bool asked;

	public static void Channels(Context context)
	{
		var manager = (NotificationManager)context.GetSystemService(Context.NotificationService)!;
		manager.CreateNotificationChannel(new NotificationChannel(QuestionsChannel, "Questions for you", NotificationImportance.High)
		{
			Description = "A flow asks you something: a tag to read, a photo, a choice.",
			LockscreenVisibility = NotificationVisibility.Private,
		});
		manager.CreateNotificationChannel(new NotificationChannel(ListeningChannel, "ScadBuddy is listening for questions", NotificationImportance.Min)
		{
			Description = "Shown while the app keeps its link to ScadBuddy open for flow questions.",
		});
	}

	/// <summary>The service's own notification.</summary>
	public static Notification Listening(Context context) =>
		new Notification.Builder(context, ListeningChannel)
			.SetSmallIcon(Resource.Drawable.ic_stat_scadbuddy)
			.SetColor(LogoOrange)
			.SetContentTitle("ScadBuddy is listening for questions")
			.SetContentIntent(Open(context, null))
			.SetOngoing(true)
			.SetShowWhen(false)
			.Build()!;

	/// <summary>Posts and cancels the questions as the inbox changes. Once per process.</summary>
	public static void Follow(Context context)
	{
		if (following) return;
		following = true;
		var app = context.ApplicationContext!;
		Tidy(app);
		TaskInbox.Instance.Arrived += task => Post(app, task);
		// The open tasks already known (the list was read before the service ran).
		foreach (var task in TaskInbox.Instance.Open) Post(app, task);
	}

	/// <summary>
	/// Cancels the questions whose tasks leave the inbox. Once per process, from the service and
	/// from the activity, so a question still goes when Android refused the service's start.
	/// </summary>
	public static void Tidy(Context context)
	{
		if (tidying) return;
		tidying = true;
		var app = context.ApplicationContext!;
		TaskInbox.Instance.Left += id => Cancel(app, id);
		TaskInbox.Instance.Listed += open => CancelStale(app, open);
	}

	static void CancelStale(Context context, IReadOnlyCollection<string> open)
	{
		var manager = (NotificationManager)context.GetSystemService(Context.NotificationService)!;
		var posted = (manager.GetActiveNotifications() ?? []).Select(n => (n.Tag, n.Id, n.Notification?.ChannelId));
		foreach (var tag in TaskForm.QuestionsToCancel(posted, QuestionId, QuestionsChannel, open))
			manager.Cancel(tag, QuestionId);
	}

	/// <summary>
	/// Whether the app may post. Android 13+ asks the first time there is something to post
	/// (spec §6.3): a task, or a printer's notice (<see cref="PrintNotifications"/>).
	/// </summary>
	internal static bool MayPost(Context context)
	{
		if (Build.VERSION.SdkInt < BuildVersionCodes.Tiramisu || context.CheckSelfPermission(Android.Manifest.Permission.PostNotifications) == Android.Content.PM.Permission.Granted) return true;
		askWaiting = true;
		MainThread.BeginInvokeOnMainThread(() => _ = AskIfWaiting());
		return false;
	}

	static void Post(Context context, DeviceTask task)
	{
		if (!MayPost(context)) return;
		var publicVersion = new Notification.Builder(context, QuestionsChannel)
			.SetSmallIcon(Resource.Drawable.ic_stat_scadbuddy)
			.SetColor(LogoOrange)
			.SetContentTitle("ScadBuddy: Question for you")
			.Build();
		var builder = new Notification.Builder(context, QuestionsChannel)
			.SetSmallIcon(Resource.Drawable.ic_stat_scadbuddy)
			.SetColor(LogoOrange)
			.SetContentTitle(task.Title)
			.SetContentIntent(Open(context, task.Id))
			.SetAutoCancel(true)
			// A repost (the service's start, a granted permission) never alerts again.
			.SetOnlyAlertOnce(true)
			.SetCategory(Notification.CategoryReminder)
			.SetVisibility(NotificationVisibility.Private)
			.SetPublicVersion(publicVersion);
		if (TaskForm.NotificationText(task) is { } text) builder.SetContentText(text);
		var manager = (NotificationManager)context.GetSystemService(Context.NotificationService)!;
		var question = builder.Build();
		// Only while the task is open, under the inbox's lock: a list change that cancels it
		// lands before (the post is skipped) or after (its Left cancels the post) (#9816).
		TaskInbox.Instance.WhileOpen(task.Id, () => manager.Notify(task.Id, QuestionId, question));
	}

	static void Cancel(Context context, string id)
	{
		var manager = (NotificationManager)context.GetSystemService(Context.NotificationService)!;
		manager.Cancel(id, QuestionId);
	}

	/// <summary>Asks for POST_NOTIFICATIONS once something wanted it, when an activity is in front.</summary>
	public static async Task AskIfWaiting()
	{
		// Only from a resumed activity: an activity behind may never show the request, and a
		// request never answered would stop every later ask in this process.
		if (!askWaiting || asked || !MainActivity.InFront || Platform.CurrentActivity is null) return;
		asked = true;
		try
		{
			if (await Permissions.RequestAsync<Permissions.PostNotifications>() != PermissionStatus.Granted) return;
		}
		catch (Exception) { asked = false; return; }
		askWaiting = false;
		var app = Android.App.Application.Context;
		foreach (var task in TaskInbox.Instance.Open) Post(app, task);
	}

	static PendingIntent Open(Context context, string? task)
	{
		var intent = new Intent(context, typeof(MainActivity));
		intent.SetFlags(ActivityFlags.SingleTop | ActivityFlags.ClearTop);
		if (task is not null)
		{
			intent.PutExtra(TaskExtra, task);
			// One intent per task, so each notification opens its own.
			intent.SetAction("scadbuddy.task." + task);
		}
		return PendingIntent.GetActivity(context, task?.GetHashCode() ?? 0, intent, PendingIntentFlags.UpdateCurrent | PendingIntentFlags.Immutable)!;
	}
}
