using System.Text.Json.Nodes;

namespace ScadBuddy;

/// <summary>One block to write: its index, what it holds now and what it will hold.</summary>
public sealed record BlockWrite(int Block, byte[] Old, byte[] New);

/// <summary>
/// An OpenPrintTag consumed-weight write (#8067), as core's
/// <c>POST /api/v1/filament/tags/openprinttag/consumed-weight</c> plans it: the aux blocks that
/// change, all within <see cref="AuxFirst"/> to <see cref="AuxLast"/>.
/// </summary>
public sealed record WritePlan(string Uid, int BlockSize, int AuxFirst, int AuxLast, IReadOnlyList<BlockWrite> Writes);

/// <summary>What a journal of a write finds on the tag at the next tap.</summary>
public enum JournalOutcome
{
	/// <summary>Every block holds its new bytes: the write ended.</summary>
	Done,
	/// <summary>Every block holds its old bytes: nothing was written.</summary>
	NotWritten,
	/// <summary>A mix: the write stopped part way, and the old bytes go back.</summary>
	Torn,
}

/// <summary>
/// The pure part of an ISO 15693 (NFC-V) tag's raw read and write (#8067): the request frames,
/// the reply's data, the NDEF message in the tag's memory, the check of a write plan, and what a
/// write's undo journal finds at the next tap. It uses no MAUI or Android type.
/// Command codes and request flags as ISO/IEC 15693-3 gives them, after Proxmark3's
/// <see href="https://github.com/RfidResearchGroup/proxmark3/blob/7f6cc5227fabb05f3377f33cd2c7dec28c1ad3d5/include/protocols.h">protocols.h</see>
/// and <see href="https://github.com/RfidResearchGroup/proxmark3/blob/7f6cc5227fabb05f3377f33cd2c7dec28c1ad3d5/common/iso15693tools.h">iso15693tools.h</see>.
/// </summary>
public static class NfcVMemory
{
	/// <summary>High data rate (0x02) and addressed (0x20): the request carries the tag's UID.</summary>
	public const byte Flags = 0x22;
	public const byte ReadSingleBlock = 0x20;
	public const byte WriteSingleBlock = 0x21;
	public const byte ReadMultipleBlocks = 0x23;
	public const byte GetMultipleBlockSecurityStatus = 0x2C;

	/// <summary>How many times each command is tried before the read or write gives up.</summary>
	public const int Tries = 3;

	/// <summary>The blocks one READ MULTIPLE BLOCKS asks for.</summary>
	public const int ChunkBlocks = 16;

	/// <summary>The largest memory the app reads; core takes at most 8 KiB.</summary>
	public const int MemoryMax = 8192;

	/// <summary>An addressed request: the flags, the command, the UID as Android's Tag.getId() gives it (LSB first), then the parameters.</summary>
	public static byte[] Frame(byte command, byte[] uid, params byte[] parameters)
	{
		if (uid.Length != 8) throw new ArgumentException("An NFC-V UID is 8 bytes.", nameof(uid));
		return [Flags, command, .. uid, .. parameters];
	}

	public static byte[] ReadSingle(byte[] uid, int block) => Frame(ReadSingleBlock, uid, BlockByte(block));

	/// <summary>READ MULTIPLE BLOCKS: the first block and the count less one.</summary>
	public static byte[] ReadMultiple(byte[] uid, int first, int count) =>
		Frame(ReadMultipleBlocks, uid, BlockByte(first), (byte)(count - 1));

	public static byte[] Write(byte[] uid, int block, byte[] data) => Frame(WriteSingleBlock, uid, [BlockByte(block), .. data]);

	public static byte[] SecurityStatus(byte[] uid, int first, int count) =>
		Frame(GetMultipleBlockSecurityStatus, uid, BlockByte(first), (byte)(count - 1));

	static byte BlockByte(int block) =>
		block is >= 0 and <= 255 ? (byte)block : throw new ArgumentOutOfRangeException(nameof(block), "A block past 255 needs the extended commands, which the app does not send.");

	/// <summary>A reply's data after its flags byte; null for no reply or one with the error flag (bit 0) set.</summary>
	public static byte[]? Data(byte[]? reply) => reply is { Length: > 0 } && (reply[0] & 0x01) == 0 ? reply[1..] : null;

	/// <summary>
	/// The bytes of the tag's memory that the NFC Forum Type 5 capability container names: a
	/// 4-byte container (magic E1 or E2) and its byte 2 × 8 bytes, or the 8-byte container (byte 2
	/// zero) and its bytes 6 and 7 × 8. Null when the memory starts with no container.
	/// </summary>
	public static int? MemorySize(byte[] cc)
	{
		if (cc.Length < 4 || (cc[0] != 0xE1 && cc[0] != 0xE2)) return null;
		if (cc[2] != 0) return 4 + cc[2] * 8;
		if (cc.Length < 8) return null;
		return 8 + ((cc[6] << 8) | cc[7]) * 8;
	}

	/// <summary>
	/// The NDEF message in the tag's memory: the value of its NDEF TLV (type 03), after the
	/// capability container and any TLVs before it. Null when there is none.
	/// </summary>
	public static byte[]? NdefMessageOf(byte[] memory)
	{
		if (MemorySize(memory) is null) return null;
		var at = memory[2] == 0 ? 8 : 4;
		while (at < memory.Length)
		{
			var type = memory[at];
			// The NULL TLV has no length.
			if (type == 0x00) { at++; continue; }
			if (type == 0xFE || at + 1 >= memory.Length) return null;
			int length = memory[at + 1], header = 2;
			if (length == 0xFF)
			{
				if (at + 3 >= memory.Length) return null;
				length = (memory[at + 2] << 8) | memory[at + 3];
				header = 4;
			}
			var start = at + header;
			if (start + length > memory.Length) return null;
			if (type == 0x03) return memory[start..(start + length)];
			at = start + length;
		}
		return null;
	}

	/// <summary>
	/// A plan from the page (<c>window.ScadBuddyNfc.nfcvWrite</c>): <c>uid</c>, <c>blockSize</c>,
	/// <c>auxFirstBlock</c>, <c>auxLastBlock</c> and <c>writes</c>, each <c>{block, oldHex, newHex}</c>.
	/// </summary>
	public static WritePlan ParsePlan(JsonNode? body)
	{
		if (body is not JsonObject plan) throw new FormatException("The write plan is no object.");
		var writes = new List<BlockWrite>();
		foreach (var one in plan["writes"]?.AsArray() ?? throw new FormatException("The write plan has no writes."))
			writes.Add(BlockOf(one ?? throw new FormatException("A write is null.")));
		return new WritePlan(
			plan["uid"]?.GetValue<string>() ?? throw new FormatException("The write plan has no UID."),
			plan["blockSize"]!.GetValue<int>(),
			plan["auxFirstBlock"]!.GetValue<int>(),
			plan["auxLastBlock"]!.GetValue<int>(),
			writes);
	}

	/// <summary>
	/// Why the app refuses a plan for the tag of <paramref name="uidHex"/> (Android's order, hex),
	/// or null when it takes it: another tag's plan, a block outside the aux region, a write whose
	/// old or new bytes are not one block, a block written twice, or nothing to write.
	/// </summary>
	public static string? Refusal(WritePlan plan, string uidHex)
	{
		if (!string.Equals(Hex(plan.Uid), Hex(uidHex), StringComparison.OrdinalIgnoreCase)) return "The plan is for another tag.";
		if (plan.BlockSize is < 1 or > 32) return "The plan's block size is not a tag's.";
		if (plan.Writes.Count == 0) return "The plan writes nothing.";
		if (plan.Writes.Select(w => w.Block).Distinct().Count() != plan.Writes.Count) return "The plan writes a block twice.";
		foreach (var w in plan.Writes)
		{
			if (w.Block < plan.AuxFirst || w.Block > plan.AuxLast) return $"Block {w.Block} is outside the aux region.";
			if (w.Old.Length != plan.BlockSize || w.New.Length != plan.BlockSize) return $"Block {w.Block}'s bytes are not one block.";
		}
		return null;
	}

	static string Hex(string uid) => string.Concat(uid.Where(Uri.IsHexDigit));

	/// <summary>What the tag holds of a journal's blocks: <paramref name="now"/> maps each block to its bytes.</summary>
	public static JournalOutcome Resolve(IReadOnlyList<BlockWrite> journal, IReadOnlyDictionary<int, byte[]> now)
	{
		bool Holds(BlockWrite w, Func<BlockWrite, byte[]> side) => now.TryGetValue(w.Block, out var b) && b.AsSpan().SequenceEqual(side(w));
		if (journal.All(w => Holds(w, x => x.New))) return JournalOutcome.Done;
		if (journal.All(w => Holds(w, x => x.Old))) return JournalOutcome.NotWritten;
		return JournalOutcome.Torn;
	}

	/// <summary>The blocks a torn write's rollback writes: each one that does not hold its old bytes.</summary>
	public static IReadOnlyList<BlockWrite> Rollback(IReadOnlyList<BlockWrite> journal, IReadOnlyDictionary<int, byte[]> now) =>
		[.. journal.Where(w => !now.TryGetValue(w.Block, out var b) || !b.AsSpan().SequenceEqual(w.Old))];

	/// <summary>A journal's blocks as the app keeps them (<c>Preferences</c>).</summary>
	public static string JournalJson(IReadOnlyList<BlockWrite> writes)
	{
		var array = new JsonArray();
		foreach (var w in writes)
			array.Add(new JsonObject { ["block"] = w.Block, ["oldHex"] = Convert.ToHexString(w.Old), ["newHex"] = Convert.ToHexString(w.New) });
		return array.ToJsonString();
	}

	/// <summary>A kept journal's blocks; null for none or one that does not parse.</summary>
	public static IReadOnlyList<BlockWrite>? JournalOf(string? json)
	{
		if (string.IsNullOrEmpty(json)) return null;
		try
		{
			var writes = new List<BlockWrite>();
			foreach (var one in JsonNode.Parse(json)!.AsArray())
				writes.Add(BlockOf(one ?? throw new FormatException("A journal entry is null.")));
			return writes.Count == 0 ? null : writes;
		}
		catch (Exception e) when (e is System.Text.Json.JsonException or FormatException or InvalidOperationException or NullReferenceException)
		{
			return null;
		}
	}

	static BlockWrite BlockOf(JsonNode one) => new(
		one["block"]?.GetValue<int>() ?? throw new FormatException("A write has no block."),
		Convert.FromHexString(one["oldHex"]?.GetValue<string>() ?? throw new FormatException("A write has no old bytes.")),
		Convert.FromHexString(one["newHex"]?.GetValue<string>() ?? throw new FormatException("A write has no new bytes.")));

	/// <summary>The Preferences key of a UID's journal.</summary>
	public static string JournalKey(string uidHex) => "scadbuddy.nfcv.journal." + Hex(uidHex).ToUpperInvariant();
}
