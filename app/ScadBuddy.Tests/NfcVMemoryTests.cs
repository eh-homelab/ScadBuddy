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
	// Byte 2 (or MLEN) × 8 is the whole memory, the container included: OpenPrintTag's
	// utils/nfc_initialize.py writes byte 2 as the tag's size / 8, and vector 01 is 312 bytes.
	[InlineData("E1402701", 312)] // vector 01: 39 × 8 bytes
	[InlineData("E1402801", 320)] // an ICODE SLIX2: 80 blocks of 4, blocks 0 to 79
	[InlineData("E2400000", null)] // the 8-byte form cut short
	[InlineData("E240000000000004", 32)] // 8-byte form: MLEN 4 × 8
	[InlineData("E240000000000000", 8)] // 8-byte form with MLEN 0: the container's own length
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

	// Vector 01's layout, 312 bytes: the container, the NDEF TLV, a URI record, the OpenPrintTag
	// record's header (its payload at byte 66, in block 16), its 245-byte payload, the terminator.
	static readonly byte[] Memory =
	[
		.. Convert.FromHexString("E140270103FF012F910117550433647461672E6F72672F732F33333463353466303838521CF56170706C69636174696F6E2F766E642E6F70656E7072696E74746167"),
		.. new byte[245],
		0xFE,
	];

	const string TagUid = "BC6F2F66080104E0";

	static string? Refusal(JsonNode plan, string uid = TagUid) => NfcVMemory.Refusal(NfcVMemory.ParsePlan(plan), uid, Memory, 4);

	static JsonNode PlanJson(params (int Block, string Old, string New)[] writes) => PlanJsonFrom(69, writes);

	static JsonNode PlanJsonFrom(int auxFirst, params (int Block, string Old, string New)[] writes) => new JsonObject
	{
		["uid"] = "bc:6f:2f:66:08:01:04:e0",
		["blockSize"] = 4,
		["auxFirstBlock"] = auxFirst,
		["auxLastBlock"] = 77,
		["writes"] = new JsonArray([.. writes.Select(w => (JsonNode)new JsonObject { ["block"] = w.Block, ["oldHex"] = w.Old, ["newHex"] = w.New })]),
	};

	[Fact]
	public void TheOpenPrintTagPayloadStartsAfterTheRecordsBeforeIt()
	{
		Assert.Equal(312, Memory.Length);
		Assert.Equal((int?)66, NfcVMemory.PayloadStart(Memory));
		// A message with only a well-known record has no OpenPrintTag payload.
		Assert.Null(NfcVMemory.PayloadStart(Convert.FromHexString("E1400401" + "0304D1010100" + "FE")));
	}

	[Fact]
	public void ThePayloadStartFollowsAnEightByteCapabilityContainer()
	{
		// An 8-byte container (byte 2 zero, MLEN 6 in bytes 6 and 7: 48 bytes), the NDEF TLV at
		// byte 8, then one OpenPrintTag record (SR, TNF 2) whose 1-byte payload is at byte 41.
		var memory = Convert.FromHexString(
			"E240000000000006" + "0320" + "D21C01" +
			"6170706C69636174696F6E2F766E642E6F70656E7072696E74746167" + "A0" + "FE" + "0000000000");
		Assert.Equal(48, memory.Length);
		Assert.Equal((int?)41, NfcVMemory.PayloadStart(memory));
		Assert.Equal((byte)0xA0, memory[41]);
	}

	[Fact]
	public void APlanInsideTheAuxRegionForThisTagIsTaken()
	{
		var plan = NfcVMemory.ParsePlan(PlanJson((69, "a0000000", "a10018fa")));
		Assert.Null(NfcVMemory.Refusal(plan, TagUid, Memory, 4));
		Assert.Equal("A10018FA", Convert.ToHexString(plan.Writes[0].New));
	}

	[Fact]
	public void APlanForAnotherTagIsRefused() =>
		Assert.NotNull(Refusal(PlanJson((69, "a0000000", "a10018fa")), "0102030405060708"));

	[Fact]
	public void APlanForAnotherBlockSizeOrATagWithNoRecordIsRefused()
	{
		var plan = NfcVMemory.ParsePlan(PlanJson((69, "a0000000", "a10018fa")));
		Assert.NotNull(NfcVMemory.Refusal(plan, TagUid, Memory, 8));
		Assert.NotNull(NfcVMemory.Refusal(plan, TagUid, [.. Memory.Take(8), .. new byte[304]], 4));
	}

	[Theory]
	[InlineData(0)] // the capability container
	[InlineData(8)] // the URI record
	[InlineData(15)] // the OpenPrintTag record's header
	public void ABlockBeforeThePayloadIsRefusedWhateverTheAuxRangeSays(int block) =>
		Assert.NotNull(Refusal(PlanJsonFrom(0, (block, "00000000", "01000000"))));

	[Fact]
	public void TheBlockThatHoldsThePayloadStartIsTakenInsideTheAuxRange() =>
		Assert.Null(Refusal(PlanJsonFrom(16, (16, "00000000", "01000000"))));

	[Theory]
	[InlineData(68, "a0000000", "a10018fa")] // before the aux region
	[InlineData(78, "a0000000", "a10018fa")] // after it
	[InlineData(69, "a000", "a10018fa")] // old bytes not one block
	public void ABlockOutsideTheAuxRegionOrNotOneBlockIsRefused(int block, string old, string next) =>
		Assert.NotNull(Refusal(PlanJson((block, old, next))));

	[Fact]
	public void APlanThatWritesNothingOrABlockTwiceIsRefused()
	{
		Assert.NotNull(Refusal(PlanJson()));
		Assert.NotNull(Refusal(PlanJson((69, "a0000000", "a1000000"), (69, "a1000000", "a10018fa"))));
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
	public void ABlockThatDidNotReadLeavesTheJournalUnread()
	{
		// Block 70 holds its new bytes. Block 71 did not read, and it can hold its new bytes too.
		Assert.Equal(JournalOutcome.Unread, NfcVMemory.Resolve(Journal, new Dictionary<int, byte[]> { [70] = [2, 2, 2, 2] }));
		Assert.Equal(JournalOutcome.Unread, NfcVMemory.Resolve(Journal, new Dictionary<int, byte[]>()));
	}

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
	public void AKeptJournalRefusesAReadForAPlanAndAWrite()
	{
		Assert.Contains("Tap the tag again", NfcVMemory.KeptJournalRefusal(NfcVMemory.JournalJson(Journal)));
		// Settle drops a journal that does not parse, so it refuses nothing.
		Assert.Null(NfcVMemory.KeptJournalRefusal(null));
		Assert.Null(NfcVMemory.KeptJournalRefusal(""));
		Assert.Null(NfcVMemory.KeptJournalRefusal("[]"));
		Assert.Null(NfcVMemory.KeptJournalRefusal("{}"));
	}

	[Fact]
	public void ATapToACallOrAPendingWriteSettlesAsItArrives()
	{
		// The page's pending write reads nothing first.
		Assert.True(NfcVMemory.SettlesAtTap(toCall: false, toPendingWrite: true));
		// A device call can turn the tap away without a read (#9589), also while a pending write waits.
		Assert.True(NfcVMemory.SettlesAtTap(toCall: true, toPendingWrite: false));
		Assert.True(NfcVMemory.SettlesAtTap(toCall: true, toPendingWrite: true));
		// A scan's tap is read at once, and settles in that read.
		Assert.False(NfcVMemory.SettlesAtTap(toCall: false, toPendingWrite: false));
	}

	[Fact]
	public void OneTapSettlesAJournalOnce()
	{
		var settles = new TapSettles<object>();
		var runs = 0;
		TapSettle Settle()
		{
			runs++;
			return new TapSettle(JournalOutcome.Torn, Failed: false);
		}
		// A call's tap settles as it arrives: a tap the call turns away is settled all the same.
		var turnedAway = new object();
		Assert.Equal(JournalOutcome.Torn, settles.Once(turnedAway, Settle).Outcome);
		Assert.Equal(1, runs);
		// A tap the call reads, and reads back after a write, takes the settle it made as it arrived.
		var read = new object();
		settles.Once(read, Settle);
		Assert.Equal(2, runs);
		Assert.True(settles.Once(read, Settle).CacheStale);
		settles.Once(read, Settle);
		Assert.Equal(2, runs);
		// A scan's tap settles in its read.
		settles.Once(new object(), Settle);
		Assert.Equal(3, runs);
	}

	[Fact]
	public void AFailedSettleIsKeptAndNotRunAgain()
	{
		var settles = new TapSettles<object>();
		var runs = 0;
		var tap = new object();
		var first = settles.Once(tap, () => { runs++; return new TapSettle(null, Failed: true); });
		Assert.True(first.Failed);
		var later = settles.Once(tap, () => { runs++; return new TapSettle(JournalOutcome.Done, Failed: false); });
		Assert.True(later.Failed);
		Assert.Equal(1, runs);
	}

	[Fact]
	public void ASettleThatThrowsIsKeptAsAFailedSettle()
	{
		var settles = new TapSettles<object>();
		var runs = 0;
		var tap = new object();
		var first = settles.Once(tap, () => { runs++; throw new InvalidOperationException("tag lost"); });
		Assert.True(first.Failed);
		Assert.True(first.CacheStale);
		var later = settles.Once(tap, () => { runs++; return new TapSettle(JournalOutcome.Done, Failed: false); });
		Assert.True(later.Failed);
		Assert.Equal(1, runs);
	}

	[Fact]
	public async Task TwoTapsSettleWithoutWaitingOnEachOther()
	{
		var settles = new TapSettles<object>();
		var tapA = new object();
		var tapB = new object();
		using var aStarted = new ManualResetEventSlim(false);
		using var releaseA = new ManualResetEventSlim(false);
		var a = Task.Run(() => settles.Once(tapA, () =>
		{
			aStarted.Set();
			releaseA.Wait();
			return new TapSettle(JournalOutcome.Torn, Failed: false);
		}));
		aStarted.Wait();
		// Tap A's settle is still running: tap B settles all the same.
		// A shared lock would block tap B behind tap A: the bounded wait fails the test, not hangs it.
		try
		{
			var b = await Task.Run(() => settles.Once(tapB, () => new TapSettle(JournalOutcome.Done, Failed: false)))
				.WaitAsync(TimeSpan.FromSeconds(10));
			Assert.Equal(JournalOutcome.Done, b.Outcome);
			Assert.False(a.IsCompleted);
		}
		// A failed wait or assert releases tap A too, so its thread does not wait on a disposed event.
		finally { releaseA.Set(); }
		Assert.Equal(JournalOutcome.Torn, (await a).Outcome);
	}

	[Fact]
	public void ASettleThatWroteBackThrewOrDidNotReadMakesTheCacheStale()
	{
		Assert.False(new TapSettle(null, Failed: false).CacheStale);
		Assert.False(new TapSettle(JournalOutcome.Done, Failed: false).CacheStale);
		Assert.False(new TapSettle(JournalOutcome.NotWritten, Failed: false).CacheStale);
		Assert.True(new TapSettle(JournalOutcome.Torn, Failed: false).CacheStale);
		Assert.True(new TapSettle(JournalOutcome.StillTorn, Failed: false).CacheStale);
		Assert.True(new TapSettle(JournalOutcome.Unread, Failed: false).CacheStale);
		Assert.True(new TapSettle(null, Failed: true).CacheStale);
	}

	[Fact]
	public void AJournalIsKeptByItsUID() =>
		Assert.Equal("scadbuddy.nfcv.journal.BC6F2F66080104E0", NfcVMemory.JournalKey("bc:6f:2f:66:08:01:04:e0"));
}
