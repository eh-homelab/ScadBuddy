using System.Runtime.CompilerServices;
using System.Text.RegularExpressions;
using Xunit;

namespace ScadBuddy.Tests;

public class ServiceLifeTests
{
	[Theory]
	[InlineData(ServiceStop.Timeout, "timeout")]
	[InlineData(ServiceStop.TaskRemoved, "task_removed")]
	[InlineData(ServiceStop.PairingEnded, "pairing_ended")]
	[InlineData(ServiceStop.StartRefused, "start_refused")]
	[InlineData(ServiceStop.Other, "other")]
	public void EachReasonHasItsSpanValue(ServiceStop reason, string name) =>
		Assert.Equal(name, ServiceLife.NameOf(reason));

	[Fact]
	public void AStopWithNoKnownReasonIsOther() =>
		Assert.Equal(ServiceStop.Other, new StopReasons().Take());

	[Fact]
	public void TheFirstReasonWins()
	{
		var stops = new StopReasons();
		stops.Mark(ServiceStop.Timeout);
		stops.Mark(ServiceStop.TaskRemoved);
		Assert.Equal(ServiceStop.Timeout, stops.Take());
	}

	[Fact]
	public void TakingAReasonClearsIt()
	{
		var stops = new StopReasons();
		stops.Mark(ServiceStop.PairingEnded);
		Assert.Equal(ServiceStop.PairingEnded, stops.Take());
		Assert.Equal(ServiceStop.Other, stops.Take());
	}

	[Fact]
	public void APairingEndThatStopsTheServiceIsItsReason()
	{
		var stops = new StopReasons();
		stops.Stop(ServiceStop.PairingEnded, () => true);
		Assert.Equal(ServiceStop.PairingEnded, stops.Take());
	}

	[Fact]
	public void APairingEndThatStopsNothingLeavesNoReason()
	{
		var stops = new StopReasons();
		stops.Stop(ServiceStop.PairingEnded, () => false);
		Assert.Equal(ServiceStop.Other, stops.Take());
	}

	// A swipe-away marked first and its OnDestroy not run yet: StopService stops nothing, and
	// the swipe-away keeps its reason (#9568).
	[Fact]
	public void APairingEndThatStopsNothingKeepsAnEarlierReason()
	{
		var stops = new StopReasons();
		stops.Mark(ServiceStop.TaskRemoved);
		stops.Stop(ServiceStop.PairingEnded, () => false);
		Assert.Equal(ServiceStop.TaskRemoved, stops.Take());
	}

	// OnDestroy on another thread while the pairing end's StopService runs: its Take waits for
	// the stop, so it never reads a mark the stop then takes back (#9568).
	[Fact]
	public async Task ATakeWaitsForAStopUnderWay()
	{
		var stops = new StopReasons();
		Task<ServiceStop>? take = null;
		var tookDuringStop = false;
		stops.Stop(ServiceStop.PairingEnded, () =>
		{
			take = Task.Run(stops.Take);
			tookDuringStop = take.Wait(TimeSpan.FromMilliseconds(200));
			return false;
		});
		Assert.False(tookDuringStop);
		Assert.Equal(ServiceStop.Other, await take!);
	}

	[Fact]
	public void TheServiceTypeHasNoDailyCap() =>
		Assert.DoesNotContain(ServiceLife.ForegroundType, ServiceLife.CappedTypes);

	[Fact]
	public void DataSyncIsCapped() => Assert.Contains(ServiceLife.DataSync, ServiceLife.CappedTypes);

	[Fact]
	public void TheTypeIsConnectedDevice()
	{
		Assert.Equal("connectedDevice", ServiceLife.TypeName(ServiceLife.ForegroundType));
		Assert.Equal("android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE", ServiceLife.PermissionOf(ServiceLife.ForegroundType));
		Assert.Equal("android.permission.FOREGROUND_SERVICE_DATA_SYNC", ServiceLife.PermissionOf(ServiceLife.DataSync));
	}

	// The [Service] attribute and StartForeground cast ForegroundType, and name no type of their own.
	[Fact]
	public void TaskServiceTakesItsTypeFromForegroundType()
	{
		var source = File.ReadAllText(AppFile("Platforms/Android/TaskService.cs"));
		Assert.Contains("[Service(Exported = false, ForegroundServiceType = (ForegroundService)ServiceLife.ForegroundType)]", source);
		Assert.Contains("StartForeground(ListeningId, listening, (ForegroundService)ServiceLife.ForegroundType)", source);
		Assert.DoesNotMatch(new Regex(@"ForegroundService\.Type\w+"), source);
	}

	// The manifest declares the permission of ForegroundType and of no other type.
	[Fact]
	public void TheManifestHasTheTypesPermission()
	{
		var manifest = File.ReadAllText(AppFile("Platforms/Android/AndroidManifest.xml"));
		var declared = Regex.Matches(manifest, @"android\.permission\.FOREGROUND_SERVICE_\w+").Select(m => m.Value).Distinct();
		Assert.Equal([ServiceLife.PermissionOf(ServiceLife.ForegroundType)], declared);
	}

	static string AppFile(string path, [CallerFilePath] string here = "") =>
		Path.Combine(Path.GetDirectoryName(here)!, "..", "ScadBuddy", path);
}
