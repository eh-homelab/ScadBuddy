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
	public void TheServiceTypeHasNoDailyCap() =>
		Assert.DoesNotContain(ServiceLife.ForegroundType, ServiceLife.CappedTypes);

	[Fact]
	public void DataSyncIsCapped() => Assert.Contains("dataSync", ServiceLife.CappedTypes);
}
