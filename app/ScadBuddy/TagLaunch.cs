namespace ScadBuddy;

/// <summary>
/// The pure part of a tag tap that opens the app (#9550, <c>Platforms/Android/TagLaunchActivity.cs</c>).
/// With the app closed or behind, Android hands a tapped tag to <c>TagLaunchActivity</c> (its
/// <c>TECH_DISCOVERED</c> filter, <c>Platforms/Android/Resources/xml/nfc_tech_filter.xml</c>),
/// which only brings <c>MainActivity</c> forward; reader mode then takes the person's next tap.
/// The intent's tag is never read: the activity is exported, so any app can send that intent
/// with a forged <c>EXTRA_TAG</c>, and neither the extras nor the Tag parcel can be
/// authenticated. Nothing of the intent goes on to <c>MainActivity</c>, so no device call,
/// task scan or page scan gets it. It uses no MAUI or Android type.
/// </summary>
public static class TagLaunch
{
	// NfcAdapter.ACTION_* and EXTRA_* (https://developer.android.com/reference/android/nfc/NfcAdapter).
	public const string TechDiscovered = "android.nfc.action.TECH_DISCOVERED";
	public const string NdefDiscovered = "android.nfc.action.NDEF_DISCOVERED";
	public const string TagDiscovered = "android.nfc.action.TAG_DISCOVERED";
	public const string ExtraTag = "android.nfc.extra.TAG";
	public const string ExtraId = "android.nfc.extra.ID";
	public const string ExtraNdefMessages = "android.nfc.extra.NDEF_MESSAGES";

	/// <summary>Whether an intent is a tag dispatch.</summary>
	public static bool IsTagLaunch(string? action) => action is TechDiscovered or NdefDiscovered or TagDiscovered;

	/// <summary>The launch intent's extras that go on to <c>MainActivity</c>: none.</summary>
	public static IReadOnlyList<string> Forwarded(IEnumerable<string> extras) => [];

	/// <summary>The launch intent's data that goes on to <c>MainActivity</c>: none.</summary>
	public static string? ForwardedData(string? data) => null;
}
