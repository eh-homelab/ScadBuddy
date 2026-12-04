using System.Diagnostics;
using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.OS;
using Microsoft.Extensions.Logging;

namespace ScadBuddy;

/// <summary>
/// The foreground service that keeps the device socket with the app behind or the screen off,
/// so flow questions notify and ScadBuddy can reach the phone's NFC (#8574, spec §6.3; the owner
/// chose it on 2026-11-28). Type <c>connectedDevice</c> (#9551, <see cref="ServiceLife.ForegroundType"/>):
/// the phone is a paired device whose NFC reader ScadBuddy calls over the network, and the
/// type's prerequisite is the manifest's <c>NFC</c> permission
/// (https://developer.android.com/develop/background-work/services/fgs/service-types#connected-device).
/// Android's 6-hour daily limit applies to <c>dataSync</c> and <c>mediaProcessing</c> only
/// (https://developer.android.com/develop/background-work/services/fgs/timeout).
/// It runs from pairing until the app is swiped away, or the pairing ends. After Android kills
/// the process it starts the service again (sticky) where it allows; a refused start stops it.
/// Each stop is a <c>task_service.stop</c> span with its reason (<see cref="ServiceStop"/>).
/// </summary>
[Service(Exported = false, ForegroundServiceType = (ForegroundService)ServiceLife.ForegroundType)]
public sealed class TaskService : Service
{
	const int ListeningId = 8574;

	static readonly StopReasons Stops = new();

	DateTimeOffset? started;
	string? refusal;

	/// <summary>Starts the service, if it does not run already. Only while the app is in front: Android refuses a start from behind.</summary>
	public static void Start(Context context)
	{
		try { context.StartForegroundService(new Intent(context, typeof(TaskService))); }
		catch (Exception error)
		{
			// Started from behind (ForegroundServiceStartNotAllowedException): the next resume starts it.
			Record(ServiceStop.StartRefused, error.GetType().Name, null);
		}
	}

	/// <summary>Stops the service: the pairing ended.</summary>
	public static void Stop(Context context)
	{
		// One lock around the mark and the stop: OnDestroy's Take never reads this mark before
		// StopService answers, and a StopService that stopped nothing takes back only this mark.
		Stops.Stop(ServiceStop.PairingEnded, () => context.StopService(new Intent(context, typeof(TaskService))));
	}

	public override IBinder? OnBind(Intent? intent) => null;

	public override StartCommandResult OnStartCommand(Intent? intent, StartCommandFlags flags, int startId)
	{
		TaskNotifications.Channels(this);
		var listening = TaskNotifications.Listening(this);
		try
		{
			if (Build.VERSION.SdkInt >= BuildVersionCodes.Q)
				StartForeground(ListeningId, listening, (ForegroundService)ServiceLife.ForegroundType);
			else
				StartForeground(ListeningId, listening);
		}
		catch (Exception error)
		{
			// A restart from behind that Android refuses (ForegroundServiceStartNotAllowedException),
			// or a type whose prerequisite fails (SecurityException).
			Stops.Mark(ServiceStop.StartRefused);
			refusal = error.GetType().Name;
			StopSelf();
			return StartCommandResult.NotSticky;
		}
		started ??= DateTimeOffset.UtcNow;
		TaskNotifications.Follow(this);
		DeviceLink.Instance.Hold(true);
		// Killed for memory, Android starts it again with a null intent. Stopped (swiped away, the
		// pairing ended, a timeout), it does not.
		return StartCommandResult.Sticky;
	}

	public override void OnTaskRemoved(Intent? rootIntent)
	{
		Stops.Mark(ServiceStop.TaskRemoved);
		StopSelf();
		base.OnTaskRemoved(rootIntent);
	}

	// Android 15+, for a type with a time limit: stop within a few seconds, or Android raises
	// "did not stop within its timeout" (https://developer.android.com/develop/background-work/services/fgs/timeout).
	public override void OnTimeout(int startId, ForegroundService fgsType)
	{
		Stops.Mark(ServiceStop.Timeout);
		StopSelf();
	}

	public override void OnDestroy()
	{
		var reason = Stops.Take();
		DeviceLink.Instance.Hold(false);
		Record(reason, refusal, started is { } at ? DateTimeOffset.UtcNow - at : null);
		base.OnDestroy();
	}

	// The span, the OTLP log line and the logcat line (tag ScadBuddyTasks) of a stop or a refused start.
	static void Record(ServiceStop reason, string? errorType, TimeSpan? ran)
	{
		var name = ServiceLife.NameOf(reason);
		using (var span = Telemetry.Source.StartActivity("task_service.stop"))
		{
			span?.SetTag("task_service.reason", name);
			span?.SetTag("task_service.type", ServiceLife.TypeName(ServiceLife.ForegroundType));
			if (ran is { } r) span?.SetTag("task_service.ran_s", (long)r.TotalSeconds);
			if (errorType is not null)
			{
				span?.SetTag("error.type", errorType);
				span?.SetStatus(ActivityStatusCode.Error);
			}
		}
		var seconds = ran is { } d ? (long)d.TotalSeconds : -1;
		Telemetry.Tasks.LogInformation("task_service.stop reason={Reason} error.type={ErrorType} ran_s={RanSeconds}", name, errorType ?? "", seconds);
		Android.Util.Log.Info(TaskInbox.LogTag, $"task_service.stop reason={name} error.type={errorType ?? ""} ran_s={seconds}");
		// The process may go next: send what is buffered.
		Telemetry.Flush();
	}
}
