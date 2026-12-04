using System.Text.Json.Nodes;
using Xunit;

namespace ScadBuddy.Tests;

public class TagMemoryTests
{
	static byte[] Hex(string hex) => Convert.FromHexString(hex.Replace(" ", ""));

	[Theory]
	// Only NULL TLVs, or nothing: blank.
	[InlineData("00000000 00000000", RawMemory.Blank)]
	[InlineData("", RawMemory.Blank)]
	// An empty NDEF TLV, then the terminator: a fresh NTAG21x.
	[InlineData("0300FE00 00000000", RawMemory.Blank)]
	// Bytes after the terminator are not read: a shorter message over a longer one leaves them.
	[InlineData("0300FE41 42434445", RawMemory.Blank)]
	// A lock control TLV and a memory control TLV are metadata.
	[InlineData("01034A10 45020306 0300FE00", RawMemory.Blank)]
	// An NDEF TLV with a message: the records decide.
	[InlineData("0303D000 00FE0000", RawMemory.Ndef)]
	// The 3-byte length form.
	[InlineData("03FF0003 D00000FE", RawMemory.Ndef)]
	// A proprietary TLV is another format's data.
	[InlineData("FD024142 0300FE00", RawMemory.Data)]
	// A TLV of no known type, or one whose length runs past the memory: no TLV area.
	[InlineData("41424344 45464748", RawMemory.Data)]
	[InlineData("0310D000 00FE0000", RawMemory.Data)]
	[InlineData("03FF00", RawMemory.Data)]
	[InlineData("03", RawMemory.Data)]
	public void ATlvAreaIsBlankNdefOrOtherData(string area, RawMemory expected) =>
		Assert.Equal(expected, TagMemory.OfTlvArea(Hex(area)));

	[Theory]
	// No capability container: blank only when every byte is zero.
	[InlineData("00000000 00000000 00000000", RawMemory.Blank)]
	[InlineData("00000000 12345678 00000000", RawMemory.Data)]
	// A 4-byte container, then the TLV area.
	[InlineData("E1400801 0300FE00 00000000", RawMemory.Blank)]
	[InlineData("E1400801 0303D000 00FE0000", RawMemory.Ndef)]
	[InlineData("E1400801 FD024142 00000000", RawMemory.Data)]
	// The 8-byte container (byte 2 zero): the TLV area starts at byte 8.
	[InlineData("E2400000 00000004 0300FE00 00000000", RawMemory.Blank)]
	public void AnNfcVMemoryIsReadAfterItsCapabilityContainer(string memory, RawMemory expected) =>
		Assert.Equal(expected, TagMemory.OfNfcV(Hex(memory)));

	[Theory]
	// A fresh NTAG213: the factory container and an empty NDEF TLV.
	[InlineData("E1101200", "0300FE00 00000000", RawMemory.Blank)]
	[InlineData("E1101200", "0303D000 00FE0000", RawMemory.Ndef)]
	[InlineData("E1101200", "41424344 00000000", RawMemory.Data)]
	// No container (an Ultralight Android lists as NdefFormatable): blank only when every user byte is zero.
	[InlineData("00000000", "00000000 00000000", RawMemory.Blank)]
	[InlineData("00000000", "0300FE00 00000000", RawMemory.Data)]
	[InlineData("00000000", "00000000 000000AA", RawMemory.Data)]
	public void AnUltralightsUserMemoryIsReadWithItsContainer(string cc, string data, RawMemory expected) =>
		Assert.Equal(expected, TagMemory.OfUltralight(Hex(cc), Hex(data)));

	[Theory]
	// The container's byte 2 × 8 is the data area: NTAG213 0x12, NTAG215 0x3E, NTAG216 0x6D.
	[InlineData("E1101200", false, null, 144)]
	[InlineData("E1103E00", false, null, 496)]
	[InlineData("E1106D00", false, null, 872)]
	// The chip's own user memory does not cut a container that fits in it.
	[InlineData("E1101200", false, 144, 144)]
	[InlineData("E1103E00", false, 504, 496)]
	// No container and no GET_VERSION: an Ultralight's 48 user bytes, an Ultralight C's 144.
	[InlineData("00000000", false, null, 48)]
	[InlineData("00000000", true, null, 144)]
	// #9607: no container, and GET_VERSION names an MF0UL21: all 128 of its user bytes.
	[InlineData("00000000", false, 128, 128)]
	[InlineData("E1100000", false, 128, 128)]
	// #9607: a container that names more than the chip has stops at the chip's user memory.
	[InlineData("E1103E00", false, 128, 128)]
	[InlineData("E110FF00", false, 888, 888)]
	// A container that names more than any NTAG holds is read only as far as the cap.
	[InlineData("E110FF00", false, null, TagMemory.UltralightMax)]
	public void AnUltralightsDataAreaComesFromItsContainerAndItsChip(string cc, bool ultralightC, int? chipBytes, int bytes) =>
		Assert.Equal(bytes, TagMemory.UltralightDataBytes(Hex(cc), ultralightC, chipBytes));

	[Theory]
	// Vendor NXP (byte 1), product type (byte 2) and storage size (byte 6).
	[InlineData("0004040201000F03", "NTAG213", 144)]
	[InlineData("0004040201001103", "NTAG215", 504)]
	[InlineData("0004040201001303", "NTAG216", 888)]
	[InlineData("0004030101000B03", "MF0UL11", 48)]
	[InlineData("0004030101000E03", "MF0UL21", 128)]
	[InlineData("0004030201000E03", "MF0UL21", 128)]
	// Another vendor, another product, a storage size the app does not know, or a short reply.
	[InlineData("0005040201000F03", null, null)]
	[InlineData("0004050201000F03", null, null)]
	[InlineData("0004040201001503", null, null)]
	[InlineData("0004040201", null, null)]
	public void GetVersionNamesTheChipAndItsUserMemory(string version, string? chip, int? userBytes)
	{
		var named = TagMemory.ChipOf(Hex(version));
		Assert.Equal(chip, named.Chip);
		Assert.Equal(userBytes, named.UserBytes);
	}

	[Fact]
	public void AChipThatDoesNotAnswerGetVersionHasNoName()
	{
		var named = TagMemory.ChipOf(null);
		Assert.Null(named.Chip);
		Assert.Null(named.UserBytes);
	}

	[Theory]
	// The last READ starts on the chip's last user page: MF0UL11 page 0x0F, MF0UL21 0x23, NTAG213 0x27.
	[InlineData(48, 15)]
	[InlineData(128, 35)]
	[InlineData(144, 39)]
	public void TheRawReadStopsInTheChipsUserMemory(int dataBytes, int lastPage)
	{
		var pages = TagMemory.UltralightReadPages(dataBytes).ToList();
		Assert.Equal(7, pages[0]);
		Assert.Equal(lastPage, pages[^1]);
		// The READ of page 3 gives 12 user bytes, and each later READ 16.
		Assert.True(12 + 16 * pages.Count >= dataBytes);
		Assert.True(12 + 16 * (pages.Count - 1) < dataBytes);
	}

	[Fact]
	public void AFewUserBytesNeedOnlyTheReadOfPage3() =>
		Assert.Empty(TagMemory.UltralightReadPages(12));

	[Fact]
	public void AnMF0UL21WithDataPastByte48IsData()
	{
		// #9607: no container, GET_VERSION names an MF0UL21, and its only data is in its last page.
		var size = TagMemory.UltralightDataBytes(Hex("00000000"), ultralightC: false, chipBytes: 128);
		var data = new byte[size];
		data[^1] = 0xAA;
		Assert.Equal(RawMemory.Data, TagMemory.OfUltralight(Hex("00000000"), data));
		// Read as 48 bytes, as without GET_VERSION, the same memory reads as blank.
		Assert.Equal(RawMemory.Blank, TagMemory.OfUltralight(Hex("00000000"), data[..48]));
	}

	static JsonObject Record(string type) => new() { ["recordType"] = type };

	[Fact]
	public void ATagReadsBlankWithNoRecordButEmptyOnes()
	{
		Assert.True(TagMemory.ReadsBlank(new JsonArray()));
		Assert.True(TagMemory.ReadsBlank(new JsonArray(Record("empty"), Record("empty"))));
		Assert.False(TagMemory.ReadsBlank(new JsonArray(Record("empty"), Record("url"))));
	}

	[Fact]
	public void AReadingCarriesWhatTheMemoryHolds()
	{
		var reading = new JsonObject { ["records"] = new JsonArray(), ["tag"] = new JsonObject { ["raw_memory"] = TagMemory.Name(RawMemory.Data) } };
		Assert.Equal("data", TagMemory.Name(RawMemory.Data));
		Assert.Equal("blank", TagMemory.Name(RawMemory.Blank));
		Assert.Equal("ndef", TagMemory.Name(RawMemory.Ndef));
		Assert.True(TagMemory.HoldsRawData(reading));
		Assert.False(TagMemory.HoldsRawData(new JsonObject { ["tag"] = new JsonObject { ["raw_memory"] = "blank" } }));
		// A reading the raw check did not run on (a MIFARE Classic tag, another chip, a failed read).
		Assert.False(TagMemory.HoldsRawData(new JsonObject { ["tag"] = new JsonObject { ["raw_memory"] = null } }));
		Assert.False(TagMemory.HoldsRawData(new JsonObject { ["records"] = new JsonArray() }));
	}
}
