namespace ScadBuddy;

/// <summary>
/// The intent action of a tag tap that opens the app (#9550, <c>Platforms/Android/TagLaunchActivity.cs</c>).
/// With the app closed or behind, Android hands a tapped tag to <c>TagLaunchActivity</c> (its
/// <c>TECH_DISCOVERED</c> filter, <c>Platforms/Android/Resources/xml/nfc_tech_filter.xml</c>),
/// which only brings <c>MainActivity</c> forward; reader mode then takes the person's next tap.
/// The intent's tag is never read: the activity is exported, so any app can send that intent
/// with a forged <c>EXTRA_TAG</c>, and neither the extras nor the Tag parcel can be
/// authenticated. The activity starts <c>GetLaunchIntentForPackage</c>'s intent, never its own,
/// so no device call, task scan or page scan gets the launch tag.
/// </summary>
public static class TagLaunch
{
	// NfcAdapter.ACTION_TECH_DISCOVERED (https://developer.android.com/reference/android/nfc/NfcAdapter#ACTION_TECH_DISCOVERED).
	public const string TechDiscovered = "android.nfc.action.TECH_DISCOVERED";
}
