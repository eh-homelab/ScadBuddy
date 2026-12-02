using System.Runtime.CompilerServices;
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
	/// <summary>
	/// A torn write whose old bytes did not all read back after the rollback: the journal stays
	/// for the next tap. Only <c>NfcVTag.Settle</c> gives it; <see cref="NfcVMemory.Resolve"/> never does.
	/// </summary>
	StillTorn,
	/// <summary>
	/// A block of the journal did not read, so the app cannot tell what the tag holds: nothing
	/// goes back, and the journal stays for the next tap.
	/// </summary>
	Unread,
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
	/// The bytes of the tag's memory that the NFC Forum Type 5 capability container names, the
	/// container included: a 4-byte container (magic E1 or E2) and its byte 2 × 8, or the 8-byte
	/// container (byte 2 zero) and its bytes 6 and 7 (MLEN) × 8; at least the container's own
	/// length. Null when the memory starts with no container. OpenPrintTag's
	/// <see href="https://github.com/OpenPrintTag/openprinttag-specification/blob/979482192cd38f98066d4e64377c224d47810b14/utils/nfc_initialize.py">nfc_initialize.py</see>
	/// writes byte 2 as the whole tag's size / 8: its test vectors hold E1 40 27 and are 312 = 39 × 8 bytes.
	/// </summary>
	public static int? MemorySize(byte[] cc)
	{
		if (cc.Length < 4 || (cc[0] != 0xE1 && cc[0] != 0xE2)) return null;
		if (cc[2] != 0) return Math.Max(4, cc[2] * 8);
		if (cc.Length < 8) return null;
		return Math.Max(8, ((cc[6] << 8) | cc[7]) * 8);
	}

	/// <summary>
	/// The NDEF message in the tag's memory: the value of its NDEF TLV (type 03), after the
	/// capability container and any TLVs before it. Null when there is none.
	/// </summary>
	public static byte[]? NdefMessageOf(byte[] memory) =>
		NdefTlv(memory) is { } tlv ? memory[tlv.Start..(tlv.Start + tlv.Length)] : null;

	/// <summary>The NDEF record type of an OpenPrintTag payload.</summary>
	static ReadOnlySpan<byte> OpenPrintTagType => "application/vnd.openprinttag"u8;

	/// <summary>
	/// The offset in the tag's memory of the OpenPrintTag record's payload: the first NDEF record
	/// of media type (TNF 2) <c>application/vnd.openprinttag</c> in the NDEF message. Null when
	/// there is none. <see cref="Refusal"/> refuses each block before the block that holds it:
	/// those hold the capability container, the TLV header, the records before it and the
	/// record's own header.
	/// </summary>
	public static int? PayloadStart(byte[] memory)
	{
		if (NdefTlv(memory) is not { } tlv) return null;
		ReadOnlySpan<byte> message = memory.AsSpan(tlv.Start, tlv.Length);
		var at = 0;
		while (at < message.Length)
		{
			// The header byte: MB, ME, CF, SR, IL and the TNF.
			var header = message[at++];
			if (at >= message.Length) return null;
			int typeLength = message[at++];
			int payloadLength;
			if ((header & 0x10) != 0)
			{
				if (at >= message.Length) return null;
				payloadLength = message[at++];
			}
			else
			{
				if (at + 4 > message.Length) return null;
				var length = System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(message.Slice(at, 4));
				if (length > (uint)message.Length) return null;
				payloadLength = (int)length;
				at += 4;
			}
			var idLength = 0;
			if ((header & 0x08) != 0)
			{
				if (at >= message.Length) return null;
				idLength = message[at++];
			}
			if (at + typeLength + idLength + payloadLength > message.Length) return null;
			var payload = at + typeLength + idLength;
			if ((header & 0x07) == 2 && message.Slice(at, typeLength).SequenceEqual(OpenPrintTagType)) return tlv.Start + payload;
			if ((header & 0x40) != 0) return null;
			at = payload + payloadLength;
		}
		return null;
	}

	/// <summary>Where the NDEF TLV's value lies in the tag's memory; null when there is none.</summary>
	static (int Start, int Length)? NdefTlv(byte[] memory)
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
			if (type == 0x03) return (start, length);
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
	/// whose <paramref name="memory"/> and <paramref name="blockSize"/> the app read just before,
	/// or null when it takes it: another tag's plan, another block size, a tag with no
	/// OpenPrintTag record, a block before the block that holds the record's payload start (the
	/// capability container and the NDEF headers, <see cref="PayloadStart"/>), a block outside
	/// the plan's aux range, a write whose old or new bytes are not one block, a block written
	/// twice, or nothing to write.
	/// </summary>
	public static string? Refusal(WritePlan plan, string uidHex, byte[] memory, int blockSize)
	{
		if (!string.Equals(Hex(plan.Uid), Hex(uidHex), StringComparison.OrdinalIgnoreCase)) return "The plan is for another tag.";
		if (plan.BlockSize is < 1 or > 32 || plan.BlockSize != blockSize) return "The plan's block size is not the tag's.";
		if (PayloadStart(memory) is not { } payloadStart) return "The tag holds no OpenPrintTag record.";
		if (plan.Writes.Count == 0) return "The plan writes nothing.";
		if (plan.Writes.Select(w => w.Block).Distinct().Count() != plan.Writes.Count) return "The plan writes a block twice.";
		foreach (var w in plan.Writes)
		{
			if (w.Block < payloadStart / blockSize) return $"Block {w.Block} holds the tag's headers, which are never written.";
			if (w.Block < plan.AuxFirst || w.Block > plan.AuxLast) return $"Block {w.Block} is outside the aux region.";
			if (w.Old.Length != plan.BlockSize || w.New.Length != plan.BlockSize) return $"Block {w.Block}'s bytes are not one block.";
		}
		return null;
	}

	static string Hex(string uid) => string.Concat(uid.Where(Uri.IsHexDigit));

	/// <summary>
	/// What the tag holds of a journal's blocks: <paramref name="now"/> maps each block that read to
	/// its bytes. <see cref="JournalOutcome.Unread"/> when a journal block is not in it.
	/// </summary>
	public static JournalOutcome Resolve(IReadOnlyList<BlockWrite> journal, IReadOnlyDictionary<int, byte[]> now)
	{
		if (journal.Any(w => !now.ContainsKey(w.Block))) return JournalOutcome.Unread;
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

	/// <summary>
	/// Why the app refuses a read for a write plan (<c>nfcvRead</c>) or a write while it keeps a
	/// journal of an earlier write to the tag, or null when it keeps none.
	/// <paramref name="keptJournal"/> is the Preferences value at the tag's <see cref="JournalKey"/>.
	/// A plan from a torn tag's memory would replace the journal, the only record of the tag's
	/// good bytes. The next tap settles the journal first (<c>NfcVTag.Settle</c>).
	/// </summary>
	public static string? KeptJournalRefusal(string? keptJournal) =>
		JournalOf(keptJournal) is null
			? null
			: "The tag's last weight write did not end. Tap the tag again so the app can settle it, then try again. Nothing was written.";

	/// <summary>
	/// True when a tap settles an NFC-V tag's kept journal (<c>NfcVTag.Settle</c>) as it arrives
	/// (#9589): a tap that goes to a device call (<paramref name="toCall"/>) or to the page's pending
	/// write (<paramref name="toPendingWrite"/>). A device call can turn a tap away without a read,
	/// and a pending write reads nothing first, so the tap settles before either takes it. A tap that
	/// goes to the page's scan is read at once, and settles in that read (<c>NfcBridge.ReadTagFor</c>).
	/// <see cref="TapSettles{TTap}"/> keeps each tap to one settle.
	/// </summary>
	public static bool SettlesAtTap(bool toCall, bool toPendingWrite) => toCall || toPendingWrite;

	/// <summary>The Preferences key of a UID's journal.</summary>
	public static string JournalKey(string uidHex) => "scadbuddy.nfcv.journal." + Hex(uidHex).ToUpperInvariant();
}

/// <summary>
/// What the settle of an NFC-V tag's kept journal found at a tap (#9589). <see cref="Outcome"/> is
/// null when the tag had no journal. <see cref="Failed"/> is true when the settle threw.
/// </summary>
public sealed record TapSettle(JournalOutcome? Outcome, bool Failed)
{
	/// <summary>
	/// True when the tag can hold other bytes than Android read when it found the tag: the settle
	/// wrote blocks back, or stopped before it knew. A read then does not take the cached NDEF message.
	/// </summary>
	public bool CacheStale => Failed || Outcome is JournalOutcome.Torn or JournalOutcome.StillTorn or JournalOutcome.Unread;
}

/// <summary>
/// One settle of an NFC-V tag's kept journal per tap (#9589). A tap is the object Android gives
/// for one discovery of a tag (<c>Tag</c>, a new one at each discovery). The first
/// <see cref="Once"/> for a tap runs the settle and keeps what it found. Each later one for that
/// tap answers the kept settle and does not settle again. So the settle at the tap
/// (<see cref="NfcVMemory.SettlesAtTap"/>) and the reads of that tap (<c>NfcBridge.ReadTagFor</c>,
/// a write's read-back of the same tap included) settle the tag once. A kept settle goes when its
/// tap is collected.
/// </summary>
public sealed class TapSettles<TTap> where TTap : class
{
	readonly ConditionalWeakTable<TTap, Lazy<TapSettle>> settled = new();

	/// <summary>
	/// The settle of <paramref name="tap"/>: the kept one, else the one <paramref name="settle"/> runs now.
	/// The table finds a tap's entry without a wait; the settle runs in that entry's own
	/// <see cref="Lazy{T}"/>, so one tap settles once and two taps never wait on each other. A settle
	/// that throws is kept as a failed settle, so a tap never settles twice.
	/// </summary>
	public TapSettle Once(TTap tap, Func<TapSettle> settle) =>
		settled.GetValue(tap, _ => new Lazy<TapSettle>(() => Run(settle), LazyThreadSafetyMode.ExecutionAndPublication)).Value;

	static TapSettle Run(Func<TapSettle> settle)
	{
		try { return settle(); }
		catch (Exception) { return new TapSettle(null, Failed: true); }
	}
}
