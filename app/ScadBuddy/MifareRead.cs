namespace ScadBuddy;

/// <summary>
/// The pure decisions of a MIFARE Classic read (#9096): the step after each try of a sector,
/// when a read is complete, its toast and its span's error kind. It uses no MAUI or Android
/// type, so ScadBuddy.Tests compiles this file on its own (net10.0).
/// </summary>
public static class MifareRead
{
	/// <summary>The extra sector tries one tap may make, dropped and refused sectors together.</summary>
	public const int Budget = 2;

	/// <summary>Whether a sector that threw (a dropped transfer) is tried again after a reconnect.</summary>
	public static bool RetriesAfterThrow(int retries, bool stopped) => !stopped && retries < Budget;

	/// <summary>Whether a sector whose key was refused is tried again after a reconnect: once per sector, from the same budget.</summary>
	public static bool RetriesRefused(int retries, bool alreadyRetried, bool stopped) =>
		!alreadyRetried && RetriesAfterThrow(retries, stopped);

	/// <summary>
	/// The step after one try of a sector. <see cref="SectorStep.Retry"/>: reconnect, count the
	/// retry and try the same sector again. <see cref="SectorStep.Advance"/>: keep the sector's
	/// blocks, or mark it refused, and go to the next sector. <see cref="SectorStep.GiveUp"/>:
	/// the read stops with the sector's error. <paramref name="alreadyRetried"/>: a refused key
	/// on this sector was already tried again in this tap.
	/// </summary>
	public static SectorStep Step(SectorResult result, int retries, bool alreadyRetried, bool stopped) =>
		result switch
		{
			SectorResult.Threw => RetriesAfterThrow(retries, stopped) ? SectorStep.Retry : SectorStep.GiveUp,
			SectorResult.Refused => RetriesRefused(retries, alreadyRetried, stopped) ? SectorStep.Retry : SectorStep.Advance,
			_ => SectorStep.Advance,
		};

	/// <summary>A read is complete with no refused sector and no error; anything else stays partial for the next tap.</summary>
	public static bool Complete(int refused, string? error) => refused == 0 && error is null;

	/// <summary>
	/// The toast of a read with no device call. <paramref name="of"/>: the tag's data blocks.
	/// <paramref name="identified"/>: the read has sectors 0-4, which hold every field that
	/// names the filament.
	/// </summary>
	public static string ToastOf(int blocks, int of, bool complete, bool identified) =>
		complete
			? $"Tag read: {blocks} blocks."
			: identified
				? $"Spool identified ({blocks} of {of} blocks). Tap again to finish the full read."
				: $"Read {blocks} of {of} blocks. Hold the tag still and tap again to finish.";

	/// <summary>
	/// The span's error kind: the error's sector and exception type, or the first refused sector.
	/// Never Android's message, the UID or block data.
	/// </summary>
	public static string? KindOf(string? error, IReadOnlyList<int> refused) =>
		error is not null ? string.Join(": ", error.Split(": ").Take(2))
		: refused.Count > 0 ? $"sector {refused[0]}: refused"
		: null;
}

/// <summary>What one try of a sector gave.</summary>
public enum SectorResult
{
	/// <summary>The sector's blocks.</summary>
	Read,

	/// <summary>The sector has no key, so the read does not try it.</summary>
	NoKey,

	/// <summary>The tag refused the sector's key.</summary>
	Refused,

	/// <summary>The transfer threw.</summary>
	Threw,
}

/// <summary>What a read does after one try of a sector.</summary>
public enum SectorStep
{
	Advance,
	Retry,
	GiveUp,
}
