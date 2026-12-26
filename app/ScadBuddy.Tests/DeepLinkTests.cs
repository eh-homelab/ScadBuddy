using Xunit;

namespace ScadBuddy.Tests;

public class DeepLinkTests
{
	const string Code = "AAAAAAAAAAAAAAAAAAAAAA";
	static readonly string Claim = $"https://sb.example/api/v1/devices/pairings/{Code}/claim";

	static Uri? Target(string link) => DeepLink.TargetOf(new Uri(link));

	static string Link(string claim) => "scadbuddy://pair?url=" + Uri.EscapeDataString(claim);

	[Fact]
	public void APairingLinkGivesItsClaimAddress() =>
		Assert.Equal(Claim, Target(Link(Claim))!.ToString());

	[Theory]
	[InlineData("http://sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim")]
	[InlineData("https://user:pass@sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim")]
	[InlineData("https://sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim?x=1")]
	[InlineData("https://sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim#x")]
	[InlineData("https://sb.example/api/v1/devices/pairings/short/claim")]
	[InlineData("https://sb.example/api/v1/jobs/abc")]
	[InlineData("https://sb.example/api/v1/devices/pairings/AAAAAAAAAAAAAAAAAAAAAA/claim/../../x")]
	public void AClaimAddressOfAnotherShapeIsRefused(string claim) => Assert.Null(Target(Link(claim)));

	[Theory]
	// The per-scan link of #8157 is gone: the pairing link replaces it.
	[InlineData("scadbuddy://scan?kind=nfc&url=https%3A%2F%2Fsb.example%2Fr")]
	[InlineData("scadbuddy://pair")]
	[InlineData("scadbuddy://pair?url=not-a-url")]
	[InlineData("https://pair?url=https%3A%2F%2Fsb.example%2Fapi%2Fv1%2Fdevices%2Fpairings%2FAAAAAAAAAAAAAAAAAAAAAA%2Fclaim")]
	public void OtherLinksAreRefused(string link) => Assert.Null(Target(link));

	[Fact]
	public void NoLinkIsNoPairing() => Assert.Null(DeepLink.TargetOf(null));

	[Fact]
	public void AnInternationalHostIsComparedInPunycode()
	{
		Assert.Equal("https://xn--scdbuddy-1za.example", DeepLink.OriginOf(new Uri("https://scädbuddy.example/scan")));
		Assert.NotEqual(DeepLink.OriginOf(new Uri("https://scadbuddy.example/")), DeepLink.OriginOf(new Uri("https://scädbuddy.example/")));
	}

	[Theory]
	// #10359: a task text's link on the web view's own origin opens in the app.
	[InlineData("https://sb.example/filament/labels?ids=a%2Cb")]
	[InlineData("https://SB.example:443/x")]
	public void ALinkOnTheOwnOriginOpensInTheApp(string link) =>
		Assert.True(DeepLink.OpensInApp(new Uri(link), "https://sb.example"));

	[Theory]
	[InlineData("http://sb.example/x")]
	[InlineData("https://sb.example:8443/x")]
	[InlineData("https://other.example/x")]
	[InlineData("https://sb.example.other.example/x")]
	[InlineData("https://sb.example@other.example/x")]
	[InlineData("ftp://sb.example/x")]
	public void ALinkOnAnotherOriginOpensOutsideTheApp(string link) =>
		Assert.False(DeepLink.OpensInApp(new Uri(link), "https://sb.example"));

	[Fact]
	public void TheOriginKeepsAPortThatIsNotTheDefault()
	{
		Assert.Equal("https://sb.example:8443", DeepLink.OriginOf(new Uri("https://sb.example:8443/scan")));
		Assert.Equal("https://sb.example", DeepLink.OriginOf(new Uri("https://sb.example:443/scan")));
	}

	[Theory]
	[InlineData("https://sb.example/scan", "https://sb.example/printers/status")]
	[InlineData("https://sb.example:8443/", "https://sb.example:8443/printers/status")]
	[InlineData("https://sb.example/scan?mode=x#y", "https://sb.example/printers/status")]
	[InlineData("https://scädbuddy.example/scan", "https://xn--scdbuddy-1za.example/printers/status")]
	public void ThePrintersPageIsOnTheAppsOwnOrigin(string address, string page)
	{
		Assert.Equal(page, DeepLink.PrintersPage(address));
		Assert.True(DeepLink.OpensInApp(new Uri(page), DeepLink.OriginOf(new Uri(address))));
	}

	[Theory]
	[InlineData("https://sb.example/printers/status", "https://sb.example/scan")]
	[InlineData("https://sb.example/printers/status?x=1#y", "https://sb.example/scan")]
	[InlineData("https://xn--scdbuddy-1za.example/printers/status", "https://scädbuddy.example/scan")]
	public void ThePrintersPageIsKnownWhenItShows(string shown, string address)
	{
		Assert.True(DeepLink.IsPrintersPage(shown, address));
		Assert.True(DeepLink.IsPrintersPage(DeepLink.PrintersPage(address), address));
	}

	[Theory]
	[InlineData(null)]
	[InlineData("")]
	[InlineData("about:blank")]
	[InlineData("https://sb.example/scan")]
	[InlineData("https://sb.example/printers")]
	[InlineData("https://sb.example/printers/00000000-0000-4000-8000-000000000001")]
	[InlineData("https://sb.example:8443/printers/status")]
	[InlineData("https://other.example/printers/status")]
	public void AnotherPageIsNotThePrintersPage(string? shown) =>
		Assert.False(DeepLink.IsPrintersPage(shown, "https://sb.example/scan"));

	[Fact]
	public void TheQuestionNamesTheServerInPunycode()
	{
		var claim = Target(Link($"https://scädbuddy.example/api/v1/devices/pairings/{Code}/claim"))!;
		var question = DeepLink.PairQuestion(claim, "https://sb.example");
		Assert.Contains("https://xn--scdbuddy-1za.example", question);
		Assert.DoesNotContain("scädbuddy", question);
	}

	[Fact]
	public void TheQuestionNamesTheSetAddressOnlyWhenItDiffers()
	{
		var claim = Target(Link(Claim))!;
		Assert.DoesNotContain("They differ", DeepLink.PairQuestion(claim, "https://SB.example"));
		var other = DeepLink.PairQuestion(claim, "https://mine.example");
		Assert.Contains("They differ", other);
		Assert.Contains("https://mine.example", other);
	}

	[Theory]
	[InlineData("scadbuddy:spool:0a1B2c3D-4e5f-6a7b-8c9d-0e1f2a3b4c5d", "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d")]
	public void ASpoolLabelGivesItsSpool(string link, string spool) => Assert.Equal(spool, DeepLink.SpoolOf(new Uri(link)));

	[Theory]
	[InlineData("scadbuddy:spool:not-a-uuid")]
	[InlineData("scadbuddy:spool:0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';alert(1)//")]
	[InlineData("scadbuddy:spool:0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d/x")]
	[InlineData("scadbuddy://pair?url=x")]
	[InlineData("https://sb.example/spool:0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d")]
	public void OtherLinksNameNoSpool(string link) => Assert.Null(DeepLink.SpoolOf(new Uri(link)));

	[Fact]
	public void ASpoolLabelIsNoPairing() =>
		Assert.Null(Target("scadbuddy:spool:0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d"));

	[Fact]
	public void TheSpoolScriptOpensTheCodePageElseTheSpool()
	{
		var script = DeepLink.OpenSpoolScript("0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d");
		Assert.Contains("'/api/v1/filament/spools/'+id", script);
		Assert.Contains("'/x/S-'+s.number", script);
		Assert.Contains("'/filament/spools/'+id", script);
	}
}
