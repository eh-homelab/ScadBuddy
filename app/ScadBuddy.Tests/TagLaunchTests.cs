using Xunit;

namespace ScadBuddy.Tests;

public class TagLaunchTests
{
	[Theory]
	[InlineData(TagLaunch.TechDiscovered)]
	[InlineData(TagLaunch.NdefDiscovered)]
	[InlineData(TagLaunch.TagDiscovered)]
	public void ATagIntentIsRead(string action) =>
		Assert.True(TagLaunch.Reads(action, fromHistory: false, restored: false));

	[Theory]
	[InlineData("android.intent.action.MAIN")]
	[InlineData("android.intent.action.VIEW")]
	[InlineData(null)]
	public void AnotherIntentIsNotRead(string? action) =>
		Assert.False(TagLaunch.Reads(action, fromHistory: false, restored: false));

	[Fact]
	public void AnOpenFromRecentsDoesNotReadTheOldTagAgain() =>
		Assert.False(TagLaunch.Reads(TagLaunch.TechDiscovered, fromHistory: true, restored: false));

	[Fact]
	public void ARestoredActivityDoesNotReadTheOldTagAgain() =>
		Assert.False(TagLaunch.Reads(TagLaunch.TechDiscovered, fromHistory: false, restored: true));

	[Theory]
	[InlineData(TagCall.Reads, false, false, TagRoute.Call)]
	[InlineData(TagCall.Writes, false, false, TagRoute.Call)]
	[InlineData(TagCall.None, true, false, TagRoute.Write)]
	[InlineData(TagCall.None, true, true, TagRoute.Write)]
	[InlineData(TagCall.None, false, true, TagRoute.Scan)]
	[InlineData(TagCall.None, false, false, TagRoute.Drop)]
	public void AReaderModeTapGoesWhereItWent(TagCall call, bool writeWaits, bool scanning, TagRoute route) =>
		Assert.Equal(route, TagLaunch.RouteOf(call, writeWaits, scanning, launch: false));

	[Fact]
	public void ALaunchTagGoesToAReadingCall() =>
		Assert.Equal(TagRoute.Call, TagLaunch.RouteOf(TagCall.Reads, writeWaits: true, scanning: true, launch: true));

	[Theory]
	[InlineData(TagCall.Writes, false, false)]
	[InlineData(TagCall.Writes, false, true)]
	[InlineData(TagCall.None, true, false)]
	[InlineData(TagCall.None, true, true)]
	public void ALaunchTagIsNeverWritten(TagCall call, bool writeWaits, bool scanning)
	{
		var route = TagLaunch.RouteOf(call, writeWaits, scanning, launch: true);
		Assert.NotEqual(TagRoute.Write, route);
		Assert.NotEqual(TagRoute.Call, route);
		Assert.Equal(TagRoute.Drop, route);
	}

	[Fact]
	public void ALaunchTagGoesToThePagesScan() =>
		Assert.Equal(TagRoute.Scan, TagLaunch.RouteOf(TagCall.None, writeWaits: false, scanning: true, launch: true));

	[Fact]
	public void ALaunchTagWithNoReaderIsHeld() =>
		Assert.Equal(TagRoute.Hold, TagLaunch.RouteOf(TagCall.None, writeWaits: false, scanning: false, launch: true));

	[Fact]
	public void AHeldTagIsTakenOnce()
	{
		var hold = new TagHold<string>(TimeSpan.FromSeconds(20));
		var now = DateTimeOffset.UnixEpoch;
		hold.Put("tag", now);
		Assert.Equal("tag", hold.Take(now.AddSeconds(5)));
		Assert.Null(hold.Take(now.AddSeconds(6)));
	}

	[Fact]
	public void AHeldTagExpires()
	{
		var hold = new TagHold<string>(TimeSpan.FromSeconds(20));
		var now = DateTimeOffset.UnixEpoch;
		hold.Put("tag", now);
		Assert.Null(hold.Take(now.AddSeconds(21)));
		Assert.Null(hold.Take(now.AddSeconds(1)));
	}

	[Fact]
	public void ANewerLaunchReplacesTheHeldTag()
	{
		var hold = new TagHold<string>(TimeSpan.FromSeconds(20));
		var now = DateTimeOffset.UnixEpoch;
		hold.Put("old", now);
		hold.Put("new", now.AddSeconds(15));
		Assert.Equal("new", hold.Take(now.AddSeconds(30)));
	}

	[Fact]
	public void AnEmptyHoldGivesNothing() =>
		Assert.Null(new TagHold<string>(TimeSpan.FromSeconds(20)).Take(DateTimeOffset.UnixEpoch));

	[Fact]
	public void ClearDropsTheHeldTag()
	{
		var hold = new TagHold<string>(TimeSpan.FromSeconds(20));
		hold.Put("tag", DateTimeOffset.UnixEpoch);
		hold.Clear();
		Assert.Null(hold.Take(DateTimeOffset.UnixEpoch));
	}
}
