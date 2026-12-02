using Android.Nfc;
using Android.Nfc.Tech;

namespace ScadBuddy;

/// <summary>
/// An ISO 15693 (NFC-V) tag's raw memory over Android's <c>NfcV</c> (#8067): the read when
/// Android has no NDEF message of it, the read core plans an OpenPrintTag write from, the write,
/// and the undo journal a write of more than one block keeps until it is read back. The frames,
/// the plan's check and the journal's decision are <see cref="NfcVMemory"/>.
/// </summary>
public static class NfcVTag
{
	public static bool Is(Tag tag) => tag.GetTechList()?.Contains("android.nfc.tech.NfcV") == true;

	/// <summary>The tag's UID as hex, in Android's order.</summary>
	public static string UidOf(Tag tag) => Convert.ToHexString(tag.GetId() ?? []);

	/// <summary>A refusal the page shows as it is.</summary>
	public sealed class NfcVError(string name, string message) : Exception(message)
	{
		public string Name { get; } = name;
	}

	static NfcV Connect(Tag tag)
	{
		var v = NfcV.Get(tag) ?? throw new NfcVError("NotSupportedError", "This tag is not an NFC-V tag.");
		v.Connect();
		return v;
	}

	static void Close(NfcV v)
	{
		try { v.Close(); } catch (Java.IO.IOException) { }
		v.Dispose();
	}

	/// <summary>A command's data, tried <see cref="NfcVMemory.Tries"/> times; null when every try failed or was refused.</summary>
	static byte[]? Send(NfcV v, byte[] frame)
	{
		for (var i = 0; i < NfcVMemory.Tries; i++)
		{
			try
			{
				if (NfcVMemory.Data(v.Transceive(frame)) is { } data) return data;
			}
			catch (Java.IO.IOException) when (i < NfcVMemory.Tries - 1) { }
		}
		return null;
	}

	static byte[] Block(NfcV v, byte[] uid, int block) =>
		Send(v, NfcVMemory.ReadSingle(uid, block)) ?? throw new NfcVError("NetworkError", $"Block {block} did not read. Hold the tag still and try again.");

	/// <summary>
	/// The tag's memory as far as its capability container names it, in whole blocks, and its
	/// block size: READ MULTIPLE BLOCKS in chunks, each block of a chunk that fails read on its own.
	/// </summary>
	public static (byte[] Memory, int BlockSize) ReadMemory(Tag tag)
	{
		var uid = tag.GetId() ?? [];
		var v = Connect(tag);
		try { return ReadMemory(v, uid); }
		finally { Close(v); }
	}

	static (byte[] Memory, int BlockSize) ReadMemory(NfcV v, byte[] uid)
	{
		var first = Block(v, uid, 0);
		var blockSize = first.Length;
		if (blockSize is < 1 or > 32) throw new NfcVError("NotSupportedError", "This tag's blocks are not a size the app reads.");
		var cc = first;
		if (cc.Length < 8 && cc.Length >= 3 && cc[2] == 0) cc = [.. first, .. Block(v, uid, 1)];
		var size = NfcVMemory.MemorySize(cc) ?? throw new NfcVError("NotSupportedError", "This tag holds no NDEF data.");
		if (size > NfcVMemory.MemoryMax) throw new NfcVError("NotSupportedError", "This tag's memory is larger than the app reads.");
		var blocks = (size + blockSize - 1) / blockSize;
		var memory = new List<byte>(blocks * blockSize);
		for (var at = 0; at < blocks; at += NfcVMemory.ChunkBlocks)
		{
			var count = Math.Min(NfcVMemory.ChunkBlocks, blocks - at);
			var chunk = Send(v, NfcVMemory.ReadMultiple(uid, at, count));
			if (chunk is not null && chunk.Length == count * blockSize)
			{
				memory.AddRange(chunk);
				continue;
			}
			for (var b = at; b < at + count; b++) memory.AddRange(Block(v, uid, b));
		}
		return ([.. memory], blockSize);
	}

	/// <summary>
	/// Refuses the operation while a journal of an earlier write to the tag of
	/// <paramref name="uidHex"/> is kept (<see cref="NfcVMemory.KeptJournalRefusal"/>).
	/// </summary>
	static void RefuseWhileJournalKept(string uidHex)
	{
		if (NfcVMemory.KeptJournalRefusal(Preferences.Get(NfcVMemory.JournalKey(uidHex), "")) is { } refusal)
			throw new NfcVError("InvalidStateError", refusal);
	}

	/// <summary>
	/// The page's <c>nfcvRead</c>: <see cref="ReadMemory(Tag)"/>, for core to plan a write from.
	/// Refused while a journal of an earlier write to the tag is kept.
	/// </summary>
	public static (byte[] Memory, int BlockSize) ReadForPlan(Tag tag)
	{
		RefuseWhileJournalKept(UidOf(tag));
		return ReadMemory(tag);
	}

	/// <summary>
	/// The tag's memory from block 0, for the raw check (#9566, <see cref="TagMemory.OfNfcV"/>): as far
	/// as its capability container names it (<see cref="ReadMemory(Tag)"/>). With no container, the
	/// blocks of one READ MULTIPLE BLOCKS chunk, up to the first block that does not read.
	/// </summary>
	public static byte[] ReadRaw(Tag tag)
	{
		var uid = tag.GetId() ?? [];
		var v = Connect(tag);
		try
		{
			var first = Block(v, uid, 0);
			var cc = first;
			if (cc.Length < 8 && cc.Length >= 3 && cc[2] == 0 && Send(v, NfcVMemory.ReadSingle(uid, 1)) is { } second) cc = [.. first, .. second];
			if (NfcVMemory.MemorySize(cc) is not null) return ReadMemory(v, uid).Memory;
			var memory = new List<byte>(cc);
			for (var b = cc.Length / Math.Max(1, first.Length); b < NfcVMemory.ChunkBlocks; b++)
			{
				if (Send(v, NfcVMemory.ReadSingle(uid, b)) is not { } data) break;
				memory.AddRange(data);
			}
			return [.. memory];
		}
		finally { Close(v); }
	}

	/// <summary>
	/// Writes a plan: refuses it while a journal of an earlier write to the tag is kept
	/// (<see cref="NfcVMemory.KeptJournalRefusal"/>); reads the tag's memory, then refuses one <see cref="NfcVMemory.Refusal"/>
	/// refuses for that memory, a locked block, or a block that no longer holds its old bytes,
	/// before any block is written; keeps a journal when more than one block changes; writes each
	/// block; reads every written block back; drops the journal only when each holds its new
	/// bytes. Answers the blocks written.
	/// </summary>
	public static int Write(Tag tag, WritePlan plan)
	{
		var uid = tag.GetId() ?? [];
		var hex = Convert.ToHexString(uid);
		RefuseWhileJournalKept(hex);
		var v = Connect(tag);
		try
		{
			var (memory, blockSize) = ReadMemory(v, uid);
			if (NfcVMemory.Refusal(plan, hex, memory, blockSize) is { } refusal) throw new NfcVError("NotAllowedError", refusal);
			var first = plan.Writes.Min(w => w.Block);
			var last = plan.Writes.Max(w => w.Block);
			// GET MULTIPLE BLOCK SECURITY STATUS: bit 0 of each block's byte is its lock. A tag that
			// does not answer is written, and a locked block then fails its write.
			if (Send(v, NfcVMemory.SecurityStatus(uid, first, last - first + 1)) is { } status &&
				plan.Writes.Any(w => w.Block - first < status.Length && (status[w.Block - first] & 0x01) != 0))
				throw new NfcVError("NotAllowedError", "The tag's weight blocks are locked. Nothing was written.");
			foreach (var w in plan.Writes)
				if (!Block(v, uid, w.Block).AsSpan().SequenceEqual(w.Old))
					throw new NfcVError("InvalidStateError", "The tag changed since it was read. Read it again. Nothing was written.");
			var key = NfcVMemory.JournalKey(hex);
			if (plan.Writes.Count > 1) Preferences.Set(key, NfcVMemory.JournalJson(plan.Writes));
			foreach (var w in plan.Writes)
				if (Send(v, NfcVMemory.Write(uid, w.Block, w.New)) is null)
					throw new NfcVError("NetworkError", plan.Writes.Count > 1
						? "The write stopped part way. Tap the tag again: the app puts its old weight back."
						: "The tag did not answer the write. The write may not have finished: read the tag again.");
			foreach (var w in plan.Writes)
				if (!Block(v, uid, w.Block).AsSpan().SequenceEqual(w.New))
					throw new NfcVError("NetworkError", plan.Writes.Count > 1
						? "The tag did not read back what was written. Tap it again: the app puts its old weight back."
						: "The tag did not read back what was written. The write may not have finished: read the tag again.");
			Preferences.Remove(key);
			Android.Util.Log.Info("ScadBuddyNfc", $"nfcv wrote {hex} blocks={plan.Writes.Count}");
			return plan.Writes.Count;
		}
		finally { Close(v); }
	}

	/// <summary>
	/// At a tap, the journal of a write to this tag that did not end: drops it when every block
	/// holds its new bytes or every block its old ones, else writes the old bytes back and drops
	/// it once they read back. Answers what it found, null when there is no journal. The journal
	/// stays when a block did not read (<see cref="JournalOutcome.Unread"/>: nothing is written),
	/// and when the old bytes did not all read back (<see cref="JournalOutcome.StillTorn"/>).
	/// </summary>
	public static JournalOutcome? Settle(Tag tag)
	{
		var uid = tag.GetId() ?? [];
		var hex = Convert.ToHexString(uid);
		var key = NfcVMemory.JournalKey(hex);
		var journal = NfcVMemory.JournalOf(Preferences.Get(key, ""));
		if (journal is null)
		{
			Preferences.Remove(key);
			return null;
		}
		var v = Connect(tag);
		try
		{
			Dictionary<int, byte[]> Now()
			{
				var now = new Dictionary<int, byte[]>();
				foreach (var w in journal)
					if (Send(v, NfcVMemory.ReadSingle(uid, w.Block)) is { } b) now[w.Block] = b;
				return now;
			}
			var now = Now();
			var outcome = NfcVMemory.Resolve(journal, now);
			// A block that did not read can hold its new bytes: a rollback could undo a write that ended.
			if (outcome == JournalOutcome.Unread) return outcome;
			if (outcome == JournalOutcome.Torn)
			{
				foreach (var w in NfcVMemory.Rollback(journal, now))
				{
					byte[]? written = null;
					try { written = Send(v, NfcVMemory.Write(uid, w.Block, w.Old)); }
					finally
					{
						// Logged both when every try was refused and when the last one threw.
						if (written is null) Android.Util.Log.Warn("ScadBuddyNfc", $"nfcv rollback {hex} block {w.Block} not written");
					}
				}
				// Kept until every block reads back old: the next tap tries again.
				if (NfcVMemory.Resolve(journal, Now()) != JournalOutcome.NotWritten) return JournalOutcome.StillTorn;
			}
			Preferences.Remove(key);
			Android.Util.Log.Info("ScadBuddyNfc", $"nfcv journal {hex} {outcome}");
			return outcome;
		}
		finally { Close(v); }
	}
}
