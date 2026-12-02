namespace ScadBuddy;

/// <summary>Why <c>TaskService</c> stopped, or did not start (#9551).</summary>
public enum ServiceStop { Timeout, TaskRemoved, PairingEnded, StartRefused, Other }

/// <summary>
/// The pure part of <c>Platforms/Android/TaskService.cs</c>'s lifetime (#9551): its foreground
/// service type and the reasons it stops, as its <c>task_service.stop</c> span names them.
/// It uses no MAUI or Android type.
/// </summary>
public static class ServiceLife
{
	/// <summary>
	/// The service's <c>foregroundServiceType</c>: <c>connectedDevice</c>, "interactions with
	/// external devices that require a Bluetooth, NFC, IR, USB, or network connection"; its
	/// prerequisite is met by the manifest's <c>NFC</c> permission
	/// (https://developer.android.com/develop/background-work/services/fgs/service-types#connected-device).
	/// </summary>
	public const string ForegroundType = "connectedDevice";

	/// <summary>
	/// The types Android stops after 6 hours in 24 (<c>Service.onTimeout</c>), for an app that
	/// targets Android 15 or higher (https://developer.android.com/develop/background-work/services/fgs/timeout).
	/// </summary>
	public static readonly string[] CappedTypes = ["dataSync", "mediaProcessing"];

	/// <summary>The span's <c>task_service.reason</c>.</summary>
	public static string NameOf(ServiceStop reason) => reason switch
	{
		ServiceStop.Timeout => "timeout",
		ServiceStop.TaskRemoved => "task_removed",
		ServiceStop.PairingEnded => "pairing_ended",
		ServiceStop.StartRefused => "start_refused",
		_ => "other",
	};
}

/// <summary>
/// The reason for the service's next stop: the first one marked wins, and <see cref="Take"/>
/// clears it. A stop with none marked (Android, or the person in the system's settings, stopped
/// it) is <see cref="ServiceStop.Other"/>.
/// </summary>
public sealed class StopReasons
{
	readonly object gate = new();
	ServiceStop? marked;

	public void Mark(ServiceStop reason)
	{
		lock (gate) marked ??= reason;
	}

	public ServiceStop Take()
	{
		lock (gate)
		{
			var reason = marked ?? ServiceStop.Other;
			marked = null;
			return reason;
		}
	}
}
