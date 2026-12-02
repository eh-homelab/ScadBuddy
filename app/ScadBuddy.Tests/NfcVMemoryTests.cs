using System.Text.Json.Nodes;
using Xunit;

namespace ScadBuddy.Tests;

public class NfcVMemoryTests
{
	// The specification's vector 01 UID E0040108662F6FBC, as Android's Tag.getId() gives it.
	static readonly byte[] Uid = Convert.FromHexString("BC6F2F66080104E0");

	[Fact]
	public void AFrameIsAddressedAtHighRateWithTheUIDAsAndroidGivesIt()
	{
		Assert.Equal("2220BC6F2F66080104E005", Convert.ToHexString(NfcVMemory.ReadSingle(Uid, 5)));
		Assert.Equal("2223BC6F2F66080104E0100F", Convert.ToHexString(NfcVMemory.ReadMultiple(Uid, 16, 16)));
		Assert.Equal("2221BC6F2F66080104E04501020304", Convert.ToHexString(NfcVMemory.Write(Uid, 69, [1, 2, 3, 4])));
		Assert.Equal("222CBC6F2F66080104E04508", Convert.ToHexString(NfcVMemory.SecurityStatus(Uid, 69, 9)));
	}

	[Fact]
	public void ABlockPast255IsRefused() =>
		Assert.Throws<ArgumentOutOfRangeException>(() => NfcVMemory.ReadSingle(Uid, 256));

	[Fact]
	public void AReplyWithTheErrorFlagHasNoData()
	{
		Assert.Null(NfcVMemory.Data(null));
		Assert.Null(NfcVMemory.Data([]));
		Assert.Null(NfcVMemory.Data([0x01, 0x12]));
		Assert.Equal("E1402701", Convert.ToHexString(NfcVMemory.Data([0x00, 0xE1, 0x40, 0x27, 0x01])!));
	}

	[Theory]
	[InlineData("E1402701", 316)] // vector 01: 39 × 8 bytes after the 4-byte container
	[InlineData("E2400000", null)] // the 8-byte form cut short
	[InlineData("E240000000000002", 24)] // 8-byte form: 2 × 8 after 8 bytes
	[InlineData("03000000", null)] // no container
	public void TheMemorySizeComesFromTheCapabilityContainer(string cc, int? size) =>
		Assert.Equal(size, NfcVMemory.MemorySize(Convert.FromHexString(cc)));

	[Fact]
	public void TheNDEFMessageIsTheNDEFTLVsValue()
	{
		// Container, a NULL TLV, a lock-control TLV (01) of 3 bytes, the NDEF TLV of 4, the terminator.
		var memory = Convert.FromHexString("E1400401" + "00" + "0103AABBCC" + "0304D1010100" + "FE00");
		Assert.Equal("D1010100", Convert.ToHexString(NfcVMemory.NdefMessageOf(memory)!));
	}

	[Fact]
	public void ALongNDEFTLVHasATwoByteLength()
	{
		var memory = Convert.FromHexString("E1400801" + "03FF0004" + "D1010100" + "FE");
		Assert.Equal("D1010100", Convert.ToHexString(NfcVMemory.NdefMessageOf(memory)!));
	}

	[Theory]
	[InlineData("E1400401FE000000")] // only the terminator
	[InlineData("E14004010310D101")] // an NDEF TLV past the memory's end
	[InlineData("00000000")] // no container
	public void MemoryWithNoWholeNDEFTLVHasNoMessage(string hex) =>
		Assert.Null(NfcVMemory.NdefMessageOf(Convert.FromHexString(hex)));

	static JsonNode PlanJson(params (int Block, string Old, string New)[] writes) => new JsonObject
	{
		["uid"] = "bc:6f:2f:66:08:01:04:e0",
		["blockSize"] = 4,
		["auxFirstBlock"] = 69,
		["auxLastBlock"] = 77,
		["writes"] = new JsonArray([.. writes.Select(w => (JsonNode)new JsonObject { ["block"] = w.Block, ["oldHex"] = w.Old, ["newHex"] = w.New })]),
	};

	[Fact]
	public void APlanInsideTheAuxRegionForThisTagIsTaken()
	{
		var plan = NfcVMemory.ParsePlan(PlanJson((69, "a0000000", "a10018fa")));
		Assert.Null(NfcVMemory.Refusal(plan, "BC6F2F66080104E0"));
		Assert.Equal("A10018FA", Convert.ToHexString(plan.Writes[0].New));
	}

	[Fact]
	public void APlanForAnotherTagIsRefused() =>
		Assert.NotNull(NfcVMemory.Refusal(NfcVMemory.ParsePlan(PlanJson((69, "a0000000", "a10018fa"))), "0102030405060708"));

	[Theory]
	[InlineData(68, "a0000000", "a10018fa")] // before the aux region
	[InlineData(78, "a0000000", "a10018fa")] // after it
	[InlineData(69, "a000", "a10018fa")] // old bytes not one block
	public void ABlockOutsideTheAuxRegionOrNotOneBlockIsRefused(int block, string old, string next) =>
		Assert.NotNull(NfcVMemory.Refusal(NfcVMemory.ParsePlan(PlanJson((block, old, next))), "BC6F2F66080104E0"));

	[Fact]
	public void APlanThatWritesNothingOrABlockTwiceIsRefused()
	{
		Assert.NotNull(NfcVMemory.Refusal(NfcVMemory.ParsePlan(PlanJson()), "BC6F2F66080104E0"));
		Assert.NotNull(NfcVMemory.Refusal(NfcVMemory.ParsePlan(PlanJson((69, "a0000000", "a1000000"), (69, "a1000000", "a10018fa"))), "BC6F2F66080104E0"));
	}

	static readonly IReadOnlyList<BlockWrite> Journal =
	[
		new(70, [1, 1, 1, 1], [2, 2, 2, 2]),
		new(71, [3, 3, 3, 3], [4, 4, 4, 4]),
	];

	[Fact]
	public void AJournalWhoseBlocksAreAllNewIsDone() =>
		Assert.Equal(JournalOutcome.Done, NfcVMemory.Resolve(Journal, new Dictionary<int, byte[]> { [70] = [2, 2, 2, 2], [71] = [4, 4, 4, 4] }));

	[Fact]
	public void AJournalWhoseBlocksAreAllOldWasNotWritten() =>
		Assert.Equal(JournalOutcome.NotWritten, NfcVMemory.Resolve(Journal, new Dictionary<int, byte[]> { [70] = [1, 1, 1, 1], [71] = [3, 3, 3, 3] }));

	[Fact]
	public void AMixIsATornWriteAndOnlyItsNewBlocksGoBack()
	{
		var now = new Dictionary<int, byte[]> { [70] = [2, 2, 2, 2], [71] = [3, 3, 3, 3] };
		Assert.Equal(JournalOutcome.Torn, NfcVMemory.Resolve(Journal, now));
		var back = NfcVMemory.Rollback(Journal, now);
		Assert.Single(back);
		Assert.Equal(70, back[0].Block);
		Assert.Equal("01010101", Convert.ToHexString(back[0].Old));
	}

	[Fact]
	public void ABlockThatDidNotReadCountsAsTorn() =>
		Assert.Equal(JournalOutcome.Torn, NfcVMemory.Resolve(Journal, new Dictionary<int, byte[]> { [70] = [2, 2, 2, 2] }));

	[Fact]
	public void AJournalRoundTripsAndABrokenOneIsNone()
	{
		var back = NfcVMemory.JournalOf(NfcVMemory.JournalJson(Journal))!;
		Assert.Equal(2, back.Count);
		Assert.Equal(Journal[1].New, back[1].New);
		Assert.Null(NfcVMemory.JournalOf(null));
		Assert.Null(NfcVMemory.JournalOf("{}"));
		Assert.Null(NfcVMemory.JournalOf("[{\"block\":1}]"));
		Assert.Null(NfcVMemory.JournalOf("[]"));
	}

	[Fact]
	public void AJournalIsKeptByItsUID() =>
		Assert.Equal("scadbuddy.nfcv.journal.BC6F2F66080104E0", NfcVMemory.JournalKey("bc:6f:2f:66:08:01:04:e0"));
}
