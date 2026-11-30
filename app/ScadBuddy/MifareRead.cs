namespace ScadBuddy;

/// <summary>
/// The pure decisions of a MIFARE Classic read (#9096): when a sector is tried again within one
/// tap, when a read is complete, its toast and its span's error kind. It uses no MAUI or Android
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

	/// <summary>A read is complete with no refused sector and no error; anything else stays partial for the next tap.</summary>
	public static bool Complete(int refused, string? error) => refused == 0 && error is null;

	/// <summary>
	/// The toast of a read with no device call. <paramref name="identified"/>: the read has
	/// sectors 0-4, which hold every field that names the filament.
	/// </summary>
	public static string ToastOf(int blocks, bool complete, bool identified) =>
		complete
			? $"Tag read: {blocks} blocks."
			: identified
				? $"Spool identified ({blocks} of 48 blocks). Tap again to finish the full read."
				: $"Read {blocks} of 48 blocks. Hold the tag still and tap again to finish.";

	/// <summary>
	/// The span's error kind: the error's sector and exception type, or the first refused sector.
	/// Never Android's message, the UID or block data.
	/// </summary>
	public static string? KindOf(string? error, IReadOnlyList<int> refused) =>
		error is not null ? string.Join(": ", error.Split(": ").Take(2))
		: refused.Count > 0 ? $"sector {refused[0]}: refused"
		: null;
}
