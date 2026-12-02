using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>
/// What a tag's user memory holds when its NDEF read finds no record but empty ones (#9566).
/// <c>Blank</c>: nothing a write would erase. <c>Ndef</c>: an NDEF message, whose records decide.
/// <c>Data</c>: bytes that are not blank and not a valid NDEF TLV area, such as another app's raw data.
/// </summary>
public enum RawMemory { Blank, Ndef, Data }

/// <summary>
/// #9566: the pure rule for what a tag's raw memory holds. An NDEF read sees no data outside an
/// NDEF message, so a tag with another format's raw data reads as blank, and a write formats it.
/// <c>NfcBridge</c> reads the raw memory of a tag that reads as blank (NFC-V blocks, NTAG and
/// Ultralight pages) and puts this rule's answer in the reading's <c>tag.raw_memory</c>. TLV types
/// are the NFC Forum Type 2 and Type 5 ones: 0x00 NULL, 0x01 lock control, 0x02 memory control,
/// 0x03 NDEF message, 0xFD proprietary, 0xFE terminator.
/// </summary>
public static class TagMemory
{
	/// <summary>The most user bytes the app reads of an NTAG or Ultralight: an NTAG216 has 888.</summary>
	public const int UltralightMax = 1024;

	/// <summary>
	/// A TLV area, as it follows the capability container. Only NULL, lock control, memory control
	/// and NDEF TLVs up to the terminator (or the end) make a valid area; bytes after the terminator
	/// are not read, as a shorter message written over a longer one leaves them. A proprietary TLV,
	/// a TLV of no known type, or a length past the area is <c>Data</c>. A valid area with an NDEF
	/// TLV that holds a message is <c>Ndef</c>, else <c>Blank</c>.
	/// </summary>
	public static RawMemory OfTlvArea(ReadOnlySpan<byte> area)
	{
		var message = false;
		var at = 0;
		while (at < area.Length)
		{
			var type = area[at];
			// The NULL TLV has no length.
			if (type == 0x00) { at++; continue; }
			if (type == 0xFE) break;
			if (at + 1 >= area.Length) return RawMemory.Data;
			int length = area[at + 1], header = 2;
			if (length == 0xFF)
			{
				if (at + 3 >= area.Length) return RawMemory.Data;
				length = (area[at + 2] << 8) | area[at + 3];
				header = 4;
			}
			if (at + header + length > area.Length) return RawMemory.Data;
			if (type == 0x03) message |= length > 0;
			else if (type is not (0x01 or 0x02)) return RawMemory.Data;
			at += header + length;
		}
		return message ? RawMemory.Ndef : RawMemory.Blank;
	}

	/// <summary>
	/// An NFC-V tag's memory from block 0. With a capability container (<see cref="NfcVMemory.MemorySize"/>),
	/// the TLV area after it decides. With none, the memory is blank only when every byte is zero.
	/// </summary>
	public static RawMemory OfNfcV(byte[] memory)
	{
		if (NfcVMemory.MemorySize(memory) is null) return Zero(memory) ? RawMemory.Blank : RawMemory.Data;
		return OfTlvArea(memory.AsSpan(memory[2] == 0 ? 8 : 4));
	}

	/// <summary>
	/// An NTAG or Ultralight tag: <paramref name="cc"/> is page 3 (the capability container) and
	/// <paramref name="data"/> the user memory from page 4. With a container (magic E1), the TLV area
	/// decides. With none, the user memory is blank only when every byte is zero.
	/// </summary>
	public static RawMemory OfUltralight(byte[] cc, byte[] data)
	{
		if (cc.Length >= 4 && cc[0] == 0xE1) return OfTlvArea(data);
		return Zero(data) ? RawMemory.Blank : RawMemory.Data;
	}

	/// <summary>
	/// The chip and its user memory in bytes from an NTAG or Ultralight tag's GET_VERSION reply
	/// (command 0x60). Byte 1 is the vendor (0x04, NXP), byte 2 the product type (0x04 NTAG,
	/// 0x03 Ultralight EV1) and byte 6 the storage size: NTAG213 0x0F, 144 bytes, NTAG215 0x11, 504,
	/// NTAG216 0x13, 888 (NXP NTAG213/215/216 data sheet,
	/// https://www.nxp.com/docs/en/data-sheet/NTAG213_215_216.pdf); MF0UL11 0x0B, 48 bytes, MF0UL21
	/// 0x0E, 128 (NXP MF0ULX1 data sheet, https://www.nxp.com/docs/en/data-sheet/MF0ULX1.pdf,
	/// "GET_VERSION"). Null for no reply, or a reply that names another chip.
	/// </summary>
	public static (string? Chip, int? UserBytes) ChipOf(byte[]? version)
	{
		if (version is null || version.Length < 8 || version[1] != 0x04) return (null, null);
		return (version[2], version[6]) switch
		{
			(0x04, 0x0F) => ("NTAG213", 144),
			(0x04, 0x11) => ("NTAG215", 504),
			(0x04, 0x13) => ("NTAG216", 888),
			(0x03, 0x0B) => ("MF0UL11", 48),
			(0x03, 0x0E) => ("MF0UL21", 128),
			_ => (null, null),
		};
	}

	/// <summary>
	/// The user bytes to read of an NTAG or Ultralight tag from page 4. <paramref name="chipBytes"/>
	/// is the user memory that GET_VERSION names (<see cref="ChipOf"/>), null when the chip does not
	/// answer it. With a container (magic E1, byte 2 not zero), its byte 2 × 8, but not past the
	/// chip's user memory: a READ past the end of the chip fails, and the check then does not run.
	/// With no container, the chip's user memory, else 48 for an Ultralight or 144 for an
	/// Ultralight C. Never more than <see cref="UltralightMax"/>.
	/// </summary>
	public static int UltralightDataBytes(byte[] cc, bool ultralightC, int? chipBytes)
	{
		var size = cc.Length >= 4 && cc[0] == 0xE1 && cc[2] != 0 ? cc[2] * 8 : chipBytes ?? (ultralightC ? 144 : 48);
		if (chipBytes is { } chip) size = Math.Min(size, chip);
		return Math.Min(size, UltralightMax);
	}

	/// <summary>
	/// The pages after page 3 that a raw read sends READ to for <paramref name="dataBytes"/> of user
	/// memory. Each READ answers 4 pages (16 bytes). The READ of page 3 gives the container and
	/// pages 4 to 6, so the reads go on from page 7, every fourth page, until they hold the bytes.
	/// </summary>
	public static IEnumerable<int> UltralightReadPages(int dataBytes)
	{
		for (int page = 7, read = 12; read < dataBytes; page += 4, read += 16) yield return page;
	}

	static bool Zero(byte[] bytes) => bytes.All(b => b == 0);

	/// <summary>True when the records (as <c>NdefWire.Parse</c> gives them) are none, or only empty ones.</summary>
	public static bool ReadsBlank(JsonArray records) =>
		records.All(r => r is JsonObject o && o["recordType"] is JsonValue v && v.TryGetValue<string>(out var type) && type == "empty");

	/// <summary>The name a reading carries in <c>tag.raw_memory</c>: blank, ndef or data.</summary>
	public static string Name(RawMemory raw) => raw switch
	{
		RawMemory.Blank => "blank",
		RawMemory.Ndef => "ndef",
		_ => "data",
	};

	/// <summary>True when a reading's raw check found data outside an NDEF message (<c>tag.raw_memory</c> is data).</summary>
	public static bool HoldsRawData(JsonObject reading) =>
		reading["tag"] is JsonObject tag && tag["raw_memory"] is JsonValue v && v.TryGetValue<string>(out var raw) && raw == Name(RawMemory.Data);
}
