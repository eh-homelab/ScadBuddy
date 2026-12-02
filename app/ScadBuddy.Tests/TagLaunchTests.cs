using Xunit;

namespace ScadBuddy.Tests;

public class TagLaunchTests
{
	[Theory]
	[InlineData(TagLaunch.TechDiscovered)]
	[InlineData(TagLaunch.NdefDiscovered)]
	[InlineData(TagLaunch.TagDiscovered)]
	public void ATagIntentIsALaunch(string action) => Assert.True(TagLaunch.IsTagLaunch(action));

	[Theory]
	[InlineData("android.intent.action.MAIN")]
	[InlineData("android.intent.action.VIEW")]
	[InlineData(null)]
	public void AnotherIntentIsNotALaunch(string? action) => Assert.False(TagLaunch.IsTagLaunch(action));

	[Fact]
	public void ALaunchIntentsTagReachesNoReader()
	{
		// Any app can send this intent with a forged EXTRA_TAG: nothing of it goes on to MainActivity,
		// so no device call, task scan or page scan can get it.
		string[] extras = [TagLaunch.ExtraTag, TagLaunch.ExtraId, TagLaunch.ExtraNdefMessages, "task_id", "anything"];
		Assert.Empty(TagLaunch.Forwarded(extras));
	}

	[Fact]
	public void ALaunchForwardsNoData() => Assert.Null(TagLaunch.ForwardedData("scadbuddy://pair?url=https://evil.example"));
}
