namespace ScadBuddy;

/// <summary>The running device call or task read that takes the taps (<c>NfcBridge.StartCall</c>), by what it does with a tag.</summary>
public enum TagCall { None, Reads, Writes }

/// <summary>Where a tag goes: the running call, the page's waiting write, the page's scan, the hold for the next reader, or nowhere.</summary>
public enum TagRoute { Call, Write, Scan, Hold, Drop }

/// <summary>
/// The pure part of a tag that opens the app (#9550). With the app closed or behind, Android hands
/// a tapped tag to <c>MainActivity</c> as an intent (its <c>TECH_DISCOVERED</c> filter,
/// <c>Platforms/Android/Resources/xml/nfc_tech_filter.xml</c>); with the app in front, reader mode
/// takes the tap first. A launch tag goes the way a reader-mode tap goes, except that it is never
/// written, and that with no reader waiting it is held for the next reader.
/// It uses no MAUI or Android type.
/// </summary>
public static class TagLaunch
{
	// NfcAdapter.ACTION_* (https://developer.android.com/reference/android/nfc/NfcAdapter).
	public const string TechDiscovered = "android.nfc.action.TECH_DISCOVERED";
	public const string NdefDiscovered = "android.nfc.action.NDEF_DISCOVERED";
	public const string TagDiscovered = "android.nfc.action.TAG_DISCOVERED";

	/// <summary>
	/// How long a launch tag waits for a reader: a cold start loads the page before its scan
	/// starts. A tag lifted off the phone in that time fails its read like a tap that moved.
	/// </summary>
	public static readonly TimeSpan HoldFor = TimeSpan.FromSeconds(20);

	/// <summary>
	/// Whether an intent's tag is read. Android delivers the launching intent again when the app
	/// is opened from recents (<c>FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY</c>) or its activity is
	/// recreated; that tag was read already.
	/// </summary>
	public static bool Reads(string? action, bool fromHistory, bool restored) =>
		!fromHistory && !restored && action is TechDiscovered or NdefDiscovered or TagDiscovered;

	/// <summary>
	/// Where a tag goes. A reader-mode tap goes to the running call, else the page's waiting
	/// write, else its scan. A launch tag goes to a call only when the call reads, never to a
	/// write: with a write waiting it is dropped. With no reader it is held.
	/// </summary>
	public static TagRoute RouteOf(TagCall call, bool writeWaits, bool scanning, bool launch)
	{
		if (!launch)
		{
			if (call != TagCall.None) return TagRoute.Call;
			if (writeWaits) return TagRoute.Write;
			return scanning ? TagRoute.Scan : TagRoute.Drop;
		}
		if (call == TagCall.Reads) return TagRoute.Call;
		if (call == TagCall.Writes || writeWaits) return TagRoute.Drop;
		return scanning ? TagRoute.Scan : TagRoute.Hold;
	}
}

/// <summary>One held launch tag, given to the first reader within <paramref name="window"/>. Not thread-safe: the caller locks.</summary>
public sealed class TagHold<T>(TimeSpan window) where T : class
{
	T? held;
	DateTimeOffset at;

	public void Put(T tag, DateTimeOffset now)
	{
		held = tag;
		at = now;
	}

	/// <summary>The held tag, once, while it is within the window; else null.</summary>
	public T? Take(DateTimeOffset now)
	{
		var tag = held;
		held = null;
		return tag is not null && now - at <= window ? tag : null;
	}

	public void Clear() => held = null;
}
