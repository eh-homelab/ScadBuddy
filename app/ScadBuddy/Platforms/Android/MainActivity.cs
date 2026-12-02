using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.Nfc;
using Android.OS;

namespace ScadBuddy;

[Activity(Theme = "@style/Maui.SplashTheme", MainLauncher = true, LaunchMode = LaunchMode.SingleTop, ConfigurationChanges = ConfigChanges.ScreenSize | ConfigChanges.Orientation | ConfigChanges.UiMode | ConfigChanges.ScreenLayout | ConfigChanges.SmallestScreenSize | ConfigChanges.Density)]
[IntentFilter([Intent.ActionView], Categories = [Intent.CategoryDefault, Intent.CategoryBrowsable], DataScheme = DeepLink.Scheme, DataHost = DeepLink.Host)]
// A spool label's QR, scadbuddy:spool:<uuid>, has no host (#8550); DeepLink.SpoolOf checks it.
[IntentFilter([Intent.ActionView], Categories = [Intent.CategoryDefault, Intent.CategoryBrowsable], DataScheme = DeepLink.Scheme)]
// A tag tapped while the app is closed or behind opens it, and is read (#9550, TagLaunch). In front,
// reader mode takes every tap first (NfcBridge.UpdateReaderMode).
[IntentFilter([TagLaunch.TechDiscovered])]
[MetaData(TagLaunch.TechDiscovered, Resource = "@xml/nfc_tech_filter")]
public class MainActivity : MauiAppCompatActivity
{
	protected override void OnCreate(Bundle? savedInstanceState)
	{
		base.OnCreate(savedInstanceState);
		DeepLink.Raise(LinkOf(Intent));
		DeepLink.RaiseTask(TaskOf(Intent));
		ReadTag(Intent, restored: savedInstanceState is not null);
	}

	protected override void OnNewIntent(Intent? intent)
	{
		base.OnNewIntent(intent);
		DeepLink.Raise(LinkOf(intent));
		DeepLink.RaiseTask(TaskOf(intent));
		ReadTag(intent, restored: false);
	}

	/// <summary>Whether this activity is resumed: the permission request is made only then.</summary>
	public static bool InFront { get; private set; }

	protected override void OnPause()
	{
		InFront = false;
		base.OnPause();
	}

	protected override async void OnResume()
	{
		base.OnResume();
		InFront = true;
		// The service keeps the questions coming with the app behind (#8574): it starts from the
		// front only, so each resume starts it again after Android stopped it (its daily limit).
		if (await DeviceLink.Instance.Paired()) TaskService.Start(this);
		await TaskNotifications.AskIfWaiting();
	}

	static Uri? LinkOf(Intent? intent) =>
		intent?.Action == Intent.ActionView && Uri.TryCreate(intent.DataString, UriKind.Absolute, out var link) ? link : null;

	// A notification's tap (TaskNotifications): the task to open.
	static string? TaskOf(Intent? intent) => intent?.GetStringExtra(TaskNotifications.TaskExtra);

	// A tag that opened the app: read as a reader-mode tap is, never written (NfcBridge.Launched).
	static void ReadTag(Intent? intent, bool restored)
	{
		if (intent is null || !TagLaunch.Reads(intent.Action, intent.Flags.HasFlag(ActivityFlags.LaunchedFromHistory), restored)) return;
		var tag = OperatingSystem.IsAndroidVersionAtLeast(33)
			? intent.GetParcelableExtra(NfcAdapter.ExtraTag, Java.Lang.Class.FromType(typeof(Tag))) as Tag
			: intent.GetParcelableExtra(NfcAdapter.ExtraTag) as Tag;
		if (tag is not null) NfcBridge.Instance.Launched(tag);
	}
}
