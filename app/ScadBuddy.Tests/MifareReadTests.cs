using Xunit;

namespace ScadBuddy.Tests;

public class MifareReadTests
{
	[Fact]
	public void ADroppedSectorIsTriedAgainWhileTheTapHasBudget()
	{
		Assert.True(MifareRead.RetriesAfterThrow(0, stopped: false));
		Assert.True(MifareRead.RetriesAfterThrow(MifareRead.Budget - 1, stopped: false));
		Assert.False(MifareRead.RetriesAfterThrow(MifareRead.Budget, stopped: false));
	}

	[Fact]
	public void TheBudgetIsTwoExtraTriesPerTap() => Assert.Equal(2, MifareRead.Budget);

	[Fact]
	public void AStoppedCallTriesNothingAgain()
	{
		Assert.False(MifareRead.RetriesAfterThrow(0, stopped: true));
		Assert.False(MifareRead.RetriesRefused(0, alreadyRetried: false, stopped: true));
	}

	[Fact]
	public void ARefusedSectorIsTriedAgainOnceFromTheSameBudget()
	{
		Assert.True(MifareRead.RetriesRefused(0, alreadyRetried: false, stopped: false));
		Assert.False(MifareRead.RetriesRefused(0, alreadyRetried: true, stopped: false));
		Assert.False(MifareRead.RetriesRefused(MifareRead.Budget, alreadyRetried: false, stopped: false));
	}

	[Theory]
	[InlineData(0, null, true)]
	[InlineData(1, null, false)]
	[InlineData(0, "sector 2: IOException: Transceive failed", false)]
	public void AReadIsCompleteOnlyWithNoRefusedSectorAndNoError(int refused, string? error, bool complete) =>
		Assert.Equal(complete, MifareRead.Complete(refused, error));

	[Fact]
	public void AFullReadSaysTagRead() =>
		Assert.Equal("Tag read: 48 blocks.", MifareRead.ToastOf(48, 48, complete: true, identified: true));

	[Fact]
	public void AReadWithARefusedSectorDoesNotSayTagRead()
	{
		var text = MifareRead.ToastOf(45, 48, complete: false, identified: true);
		Assert.DoesNotContain("Tag read", text);
		Assert.Contains("45 of 48", text);
		Assert.Contains("Tap again", text);
	}

	[Fact]
	public void AReadMissingTheFilamentSectorsAsksToHoldStill()
	{
		var text = MifareRead.ToastOf(6, 48, complete: false, identified: false);
		Assert.Contains("6 of 48", text);
		Assert.Contains("tap again", text);
	}

	[Fact]
	public void TheToastNamesTheTagsOwnBlockTotal()
	{
		Assert.Contains("45 of 180", MifareRead.ToastOf(45, 180, complete: false, identified: true));
		Assert.Contains("6 of 15", MifareRead.ToastOf(6, 15, complete: false, identified: false));
		Assert.DoesNotContain("48", MifareRead.ToastOf(6, 15, complete: false, identified: false));
	}

	[Theory]
	[InlineData(SectorResult.Read)]
	[InlineData(SectorResult.NoKey)]
	public void AReadOrKeylessSectorAdvances(SectorResult result)
	{
		Assert.Equal(SectorStep.Advance, MifareRead.Step(result, 0, alreadyRetried: false, stopped: false));
		Assert.Equal(SectorStep.Advance, MifareRead.Step(result, MifareRead.Budget, alreadyRetried: true, stopped: true));
	}

	[Fact]
	public void AThrownSectorIsTriedAgainAndDoesNotAdvance()
	{
		Assert.Equal(SectorStep.Retry, MifareRead.Step(SectorResult.Threw, 0, alreadyRetried: false, stopped: false));
		Assert.Equal(SectorStep.Retry, MifareRead.Step(SectorResult.Threw, MifareRead.Budget - 1, alreadyRetried: true, stopped: false));
	}

	[Fact]
	public void AThrownSectorPastTheBudgetOrInAStoppedCallGivesUp()
	{
		Assert.Equal(SectorStep.GiveUp, MifareRead.Step(SectorResult.Threw, MifareRead.Budget, alreadyRetried: false, stopped: false));
		Assert.Equal(SectorStep.GiveUp, MifareRead.Step(SectorResult.Threw, 0, alreadyRetried: false, stopped: true));
	}

	[Fact]
	public void ARefusedSectorIsTriedAgainOnceThenAdvances()
	{
		Assert.Equal(SectorStep.Retry, MifareRead.Step(SectorResult.Refused, 0, alreadyRetried: false, stopped: false));
		Assert.Equal(SectorStep.Advance, MifareRead.Step(SectorResult.Refused, 1, alreadyRetried: true, stopped: false));
		Assert.Equal(SectorStep.Advance, MifareRead.Step(SectorResult.Refused, MifareRead.Budget, alreadyRetried: false, stopped: false));
		Assert.Equal(SectorStep.Advance, MifareRead.Step(SectorResult.Refused, 0, alreadyRetried: false, stopped: true));
	}

	[Fact]
	public void ASectorThatThrowsThenIsRefusedSharesOneBudget()
	{
		// The steps of one sector in one tap, as ReadClassic takes them: each Retry counts one retry.
		var retries = 0;
		Assert.Equal(SectorStep.Retry, MifareRead.Step(SectorResult.Threw, retries, alreadyRetried: false, stopped: false));
		retries++;
		Assert.Equal(SectorStep.Retry, MifareRead.Step(SectorResult.Refused, retries, alreadyRetried: false, stopped: false));
		retries++;
		Assert.Equal(SectorStep.Advance, MifareRead.Step(SectorResult.Refused, retries, alreadyRetried: true, stopped: false));
		// The budget is spent: the next sector that throws ends the read.
		Assert.Equal(SectorStep.GiveUp, MifareRead.Step(SectorResult.Threw, retries, alreadyRetried: false, stopped: false));
	}

	[Fact]
	public void TheSpanKindNamesTheSectorAndTypeOnly()
	{
		Assert.Equal("sector 2: IOException", MifareRead.KindOf("sector 2: IOException: Transceive failed: 04A1B2C3", []));
		Assert.Equal("sector 7: refused", MifareRead.KindOf(null, [7, 9]));
		Assert.Null(MifareRead.KindOf(null, []));
	}
}
