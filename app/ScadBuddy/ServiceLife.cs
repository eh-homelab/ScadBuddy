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
	// Android's ServiceInfo.FOREGROUND_SERVICE_TYPE_* values, the same bits as .NET's
	// Android.Content.PM.ForegroundService
	// (https://developer.android.com/reference/android/content/pm/ServiceInfo#FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE).
	public const int DataSync = 0x1;
	public const int ConnectedDevice = 0x10;
	public const int MediaProcessing = 0x2000;

	/// <summary>
	/// The service's <c>foregroundServiceType</c>: <c>connectedDevice</c>, "interactions with
	/// external devices that require a Bluetooth, NFC, IR, USB, or network connection"; its
	/// prerequisite is met by the manifest's <c>NFC</c> permission
	/// (https://developer.android.com/develop/background-work/services/fgs/service-types#connected-device).
	/// <c>TaskService</c>'s <c>[Service]</c> attribute and its <c>StartForeground</c> call both cast
	/// this constant (<c>ServiceLifeTests</c> <c>TaskServiceTakesItsTypeFromForegroundType</c>).
	/// </summary>
	public const int ForegroundType = ConnectedDevice;

	/// <summary>
	/// The types Android stops after 6 hours in 24 (<c>Service.onTimeout</c>), for an app that
	/// targets Android 15 or higher (https://developer.android.com/develop/background-work/services/fgs/timeout).
	/// </summary>
	public static readonly int[] CappedTypes = [DataSync, MediaProcessing];

	/// <summary>A type's manifest name, as the span's <c>task_service.type</c> names it.</summary>
	public static string TypeName(int type) => type switch
	{
		DataSync => "dataSync",
		ConnectedDevice => "connectedDevice",
		MediaProcessing => "mediaProcessing",
		_ => type.ToString(System.Globalization.CultureInfo.InvariantCulture),
	};

	/// <summary>The permission a type needs besides <c>FOREGROUND_SERVICE</c>: <c>connectedDevice</c> takes <c>FOREGROUND_SERVICE_CONNECTED_DEVICE</c>.</summary>
	public static string PermissionOf(int type) =>
		"android.permission.FOREGROUND_SERVICE_" +
		string.Concat(TypeName(type).Select(c => char.IsUpper(c) ? "_" + c : char.ToUpperInvariant(c).ToString()));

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

	/// <summary>
	/// Marks <paramref name="reason"/> and runs <paramref name="stop"/> under one lock, so a
	/// <see cref="Take"/> on another thread never reads the mark between the two (#9568). When
	/// <paramref name="stop"/> says nothing ran (false), the mark goes back to what it was before:
	/// the next stop keeps its own reason, and a stop already under way keeps the one it marked.
	/// </summary>
	public void Stop(ServiceStop reason, Func<bool> stop)
	{
		lock (gate)
		{
			var before = marked;
			marked ??= reason;
			if (!stop()) marked = before;
		}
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
