using Android.App;
using Android.Content;
using Android.OS;

namespace ScadBuddy;

/// <summary>
/// A tag tapped while the app is closed or behind opens the app (#9550), in place of Android's
/// own NFC dialog. This activity only brings <c>MainActivity</c> forward, with a fresh launcher
/// intent, and finishes; reader mode then takes the person's next tap. The tag in this intent is
/// never read (<see cref="TagLaunch"/>: any app can send this intent with a forged tag).
/// </summary>
[Activity(Exported = true, NoHistory = true, ExcludeFromRecents = true, TaskAffinity = "", Theme = "@android:style/Theme.Translucent.NoTitleBar")]
[IntentFilter([TagLaunch.TechDiscovered])]
[MetaData(TagLaunch.TechDiscovered, Resource = "@xml/nfc_tech_filter")]
public sealed class TagLaunchActivity : Activity
{
	protected override void OnCreate(Bundle? savedInstanceState)
	{
		base.OnCreate(savedInstanceState);
		// The launcher's own intent: it opens the app's task as it was, and carries none of this
		// intent's extras or data (TagLaunch.Forwarded, TagLaunch.ForwardedData).
		var open = PackageManager?.GetLaunchIntentForPackage(PackageName!);
		if (open is not null)
		{
			open.AddFlags(ActivityFlags.NewTask);
			StartActivity(open);
		}
		Finish();
	}
}
