namespace ScadBuddy;

/// <summary>
/// ScadBuddy's own /scan page (#7905, spec 2026-11-26: the app's screens are the web page). The
/// page is loaded from the ScadBuddy URL the person sets once; links to another origin open in
/// the browser, so the NFC bridge is never offered to another site.
/// </summary>
public partial class MainPage : ContentPage
{
	const string UrlKey = "scadbuddy.url";
	const string DefaultUrl = "https://scadbuddy.internal.nullreference.io/scan";

	// The loaded page's address: its bridge, camera and links keep it until the app restarts.
	string url = Preferences.Get(UrlKey, DefaultUrl);
	// The set ScadBuddy's origin, which the pairing question names when a link's server differs:
	// the new address as soon as the person sets it, before the restart loads it.
	string ownOrigin = DeepLink.OriginOf(new Uri(Preferences.Get(UrlKey, DefaultUrl)));

	public MainPage()
	{
		InitializeComponent();
		Web.Navigating += OnNavigating;
		Web.Navigated += (_, e) =>
		{
			loaded = e.Result == WebNavigationResult.Success;
			if (loaded && waitingSpool is { } spool) OpenSpool(spool);
		};
		Web.HandlerChanged += (_, _) =>
		{
			if (Web.Handler is null) return;
#if ANDROID
			var platform = (Android.Webkit.WebView)Web.Handler.PlatformView!;
			platform.Settings.SetGeolocationEnabled(true);
			platform.SetWebChromeClient(new ScanChromeClient((Microsoft.Maui.Handlers.IWebViewHandler)Web.Handler, new HashSet<string>([OriginOf(url)], StringComparer.OrdinalIgnoreCase)));
			try
			{
				NfcBridge.Attach(platform, [OriginOf(url)]);
			}
			catch (Exception error)
			{
				Dispatcher.Dispatch(() => DisplayAlertAsync("NFC is not available", error.Message, "OK"));
			}
#endif
			Web.Source = url;
			if (DeepLink.Take() is { } first) Dispatcher.Dispatch(() => Pair(first));
		};
#if ANDROID
		// The open flow questions (#8574): their count on the toolbar, and a notification's tap.
		// Subscribed for the page's life: a tap while a task screen is in front still opens its task.
		TaskInbox.Instance.Changed += () => Dispatcher.Dispatch(ShowCount);
		DeepLink.TaskOpened += OpenTask;
		DeepLink.PageOpened += OpenLink;
#endif
		// A cold start's link was raised after the handler took it (MAUI builds the page inside
		// base.OnCreate, before MainActivity raises it), so take it again once subscribed.
		Loaded += (_, _) =>
		{
			DeepLink.Opened += Pair;
			DeepLink.SpoolOpened += OpenSpool;
			if (DeepLink.Take() is { } late) Pair(late);
			if (DeepLink.TakeSpool() is { } spool) OpenSpool(spool);
#if ANDROID
			if (DeepLink.TakeTask() is { } task) OpenTask(task);
			if (DeepLink.TakePage() is { } page) OpenLink(page);
			ShowCount();
#endif
		};
		Unloaded += (_, _) =>
		{
			DeepLink.Opened -= Pair;
			DeepLink.SpoolOpened -= OpenSpool;
		};
	}

	bool loaded;
	string? waitingSpool;

	/// <summary>
	/// A spool label (#8550): the signed-in page reads the spool and opens <c>/x/S-&lt;n&gt;</c>, so a
	/// task that waits for the spool comes first. Before the first page has loaded, it waits for it.
	/// </summary>
	void OpenSpool(string spool)
	{
		if (!loaded)
		{
			waitingSpool = spool;
			return;
		}
		waitingSpool = null;
		_ = Web.EvaluateJavaScriptAsync(DeepLink.OpenSpoolScript(spool));
	}

	/// <summary>
	/// Pairs the phone with the server a pairing link names. Any page can make such a link, so the
	/// app always asks first, and names the claim's origin in punycode, and the app's own set
	/// address too when the two differ.
	/// </summary>
	async void Pair(Uri claim)
	{
#if ANDROID
		var origin = DeepLink.OriginOf(claim);
		if (!await DisplayAlertAsync("Pair this phone?", DeepLink.PairQuestion(claim, ownOrigin), "Pair", "Cancel")) return;
		try
		{
			await DeviceLink.Instance.Pair(claim);
			await DisplayAlertAsync("Paired", $"This phone is a device of\n{origin}\n\nKeep the app open while ScadBuddy uses its NFC or camera.", "OK");
		}
		catch (Exception error)
		{
			await DisplayAlertAsync("Not paired", error.Message, "OK");
		}
#endif
	}

	static string OriginOf(string address) => DeepLink.OriginOf(new Uri(address));

#if ANDROID
	void ShowCount()
	{
		var count = TaskInbox.Instance.Open.Count;
		TasksItem.Text = count == 0 ? "Tasks" : $"Tasks ({count})";
	}

	async void OnTasksClicked(object? sender, EventArgs e)
	{
		if (Navigation.NavigationStack.LastOrDefault() is TaskListPage) return;
		await Navigation.PushAsync(new TaskListPage(OpenWeb, OpenLink));
	}

	/// <summary>A notification's tap: the task's own screen, over whatever is in front.</summary>
	async void OpenTask(string id)
	{
		// That task's screen is already in front (a second tap on its notification).
		if (Navigation.NavigationStack.LastOrDefault() is TaskPage { TaskId: var shown } && shown == id) return;
		var listed = TaskInbox.Instance.Open.FirstOrDefault(t => t.Id == id);
		// A task not in the list yet (the list is read as the app opens): its id is enough to read it.
		listed ??= new DeviceTask(id, "", "", [], [], null, null, "open", false, "/station", null);
		await TaskPage.Open(Navigation, listed, OpenWeb, OpenLink, this);
	}

	/// <summary>A task the app cannot draw: the web task screen, in this page's web view, on its own origin.</summary>
	async void OpenWeb(DeviceTask task)
	{
		await Navigation.PopToRootAsync();
		Web.Source = TaskForm.FallbackOf(OriginOf(url), task.FallbackUrl);
	}

	/// <summary>
	/// A link in a task's text (#10359): one on this page's origin opens in its web view, any other outside the app.
	/// A path (a write_tag block's page, #10365) is on this page's origin.
	/// </summary>
	async void OpenLink(Uri link)
	{
		if (!link.IsAbsoluteUri) link = new Uri(new Uri(OriginOf(url)), link);
		if (!DeepLink.OpensInApp(link, OriginOf(url)))
		{
			_ = Launcher.OpenAsync(link);
			return;
		}
		// An async void's exception would end the app; a link that cannot close the task screens
		// stays where it is. The logcat line names the error type only, never the link.
		try { await Navigation.PopToRootAsync(); }
		catch (Exception error)
		{
			Android.Util.Log.Warn(TaskInbox.LogTag, $"task_link outcome=not_opened error={error.GetType().Name}");
			return;
		}
		Web.Source = link.AbsoluteUri;
	}
#else
	void OnTasksClicked(object? sender, EventArgs e) { }
#endif

	void OnNavigating(object? sender, WebNavigatingEventArgs e)
	{
		if (!Uri.TryCreate(e.Url, UriKind.Absolute, out var target)) return;
		if (target.Scheme == DeepLink.Scheme)
		{
			// A pairing link the page shows as a tap link: the app asks, as for one from the browser;
			// a spool label's link opens the spool's code page.
			e.Cancel = true;
			DeepLink.Raise(target);
			return;
		}
		if (target.Scheme is not ("http" or "https")) return;
		// Both sides in punycode, so an international ScadBuddy host keeps its own links in the app.
		if (DeepLink.OpensInApp(target, OriginOf(url))) return;
		e.Cancel = true;
		_ = Launcher.OpenAsync(target);
	}

	async void OnServerClicked(object? sender, EventArgs e)
	{
		var entered = await DisplayPromptAsync(
			"ScadBuddy address",
			"The page this app opens. NFC works only on this address's site. The app restarts its page after a change.",
			initialValue: url,
			keyboard: Keyboard.Url);
		if (string.IsNullOrWhiteSpace(entered)) return;
		if (!Uri.TryCreate(entered.Trim(), UriKind.Absolute, out var parsed) || parsed.Scheme != "https")
		{
			await DisplayAlertAsync("Not changed", "Give a full https:// address.", "OK");
			return;
		}
		Preferences.Set(UrlKey, parsed.ToString());
		// The loaded page keeps the old address until the restart; the pairing question names the
		// new one as the app's own at once.
		ownOrigin = DeepLink.OriginOf(parsed);
		await DisplayAlertAsync("Saved", "Close the app and open it again to use the new address.", "OK");
	}

	async void OnTelemetryClicked(object? sender, EventArgs e)
	{
		var entered = await DisplayPromptAsync(
			"Telemetry",
			"The OpenTelemetry collector this app sends traces, metrics and logs to (OTLP/HTTP base URL). Leave it empty to send nothing. The app uses the change after a restart.",
			initialValue: Telemetry.Endpoint,
			keyboard: Keyboard.Url);
		if (entered is null) return;
		entered = entered.Trim();
		if (entered.Length > 0 && (!Uri.TryCreate(entered, UriKind.Absolute, out var parsed) || parsed.Scheme is not ("http" or "https")))
		{
			await DisplayAlertAsync("Not changed", "Give a full http:// or https:// address, or leave it empty.", "OK");
			return;
		}
		Preferences.Set(Telemetry.EndpointKey, entered);
		await DisplayAlertAsync("Saved", entered.Length == 0 ? "Close the app and open it again to stop telemetry." : "Close the app and open it again to use the new collector.", "OK");
	}

	/// <summary>
	/// The printer status page (#11785), a Gooey page that runs in the web view as it does in a
	/// browser. It is on the loaded page's origin, so its sign-in, NFC bridge and links are the
	/// scan page's, and Back returns to that page. A tap while it shows reloads it: loaded as a new
	/// address, it would be in the history again, and Back would stay on it (#11875).
	/// </summary>
	void OnPrintersClicked(object? sender, EventArgs e)
	{
#if ANDROID
		// The platform view's address, which follows the web app's own navigation; Web.Source is what the app last set.
		if (DeepLink.IsPrintersPage((Web.Handler?.PlatformView as Android.Webkit.WebView)?.Url, url))
		{
			Web.Reload();
			return;
		}
#endif
		Web.Source = DeepLink.PrintersPage(url);
	}

	void OnReloadClicked(object? sender, EventArgs e) => Web.Reload();

	protected override bool OnBackButtonPressed()
	{
		if (Web.CanGoBack)
		{
			Web.GoBack();
			return true;
		}
		return base.OnBackButtonPressed();
	}
}
