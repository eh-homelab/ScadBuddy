using System.Text.RegularExpressions;

namespace ScadBuddy;

/// <summary>A piece of a task text's paragraph: its text, its emphasis, and the address it opens when tapped, if any.</summary>
public sealed record TextRun(string Text, bool Bold = false, bool Italic = false, bool Code = false, Uri? Link = null);

/// <summary>
/// A context <c>text</c> block's Markdown (spec §6.4, #10359) as paragraphs of runs: list items
/// as bullets, headings as plain lines, <c>**bold**</c>, <c>*italic*</c>, <c>`code`</c> and
/// <c>[links](https://…)</c>, whose text keeps its emphasis. As the web's Markdown.tsx
/// (<c>safeHttpUrl</c>), a link opens only an absolute http or https address; any other keeps its
/// text as plain text. It uses no MAUI type, so ScadBuddy.Tests compiles this file on its own.
/// </summary>
public static class TaskText
{
	// A link's target may hold one level of parentheses (https://host/a_(b)). Emphasis takes a
	// link inside it only whole, so a '_' or '*' in the link's address does not end it, and each
	// link has one parse: an opening mark that never closes does not backtrack through the links.
	const string Link = @"\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)";
	const string LinkBody = @"\[[^\]]+\]\((?:[^()\s]|\([^()\s]*\))+\)";
	const string Inner = @"((?:" + LinkBody + @"|(?!" + LinkBody + @").)+?)";

	// Leftmost match wins; at one place, a link, then bold before italic. The match timeout bounds
	// each match, not the whole parse, and is far above a match in a task's text: a paragraph
	// whose parse reaches it is shown as plain text (Runs).
	static readonly Regex Inline = new(Link + @"|\*\*" + Inner + @"\*\*|__" + Inner + @"__|\*" + Inner + @"\*|_" + Inner + @"_|`(.+?)`", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(250));
	static readonly Regex Paragraph = new("\n\\s*\n", RegexOptions.CultureInvariant);
	static readonly Regex ListMark = new(@"^\s*([-*+]|\d+\.)\s+", RegexOptions.CultureInvariant);

	/// <summary>The text's paragraphs (split at blank lines), each as its runs.</summary>
	public static List<List<TextRun>> Paragraphs(string markdown)
	{
		var paragraphs = new List<List<TextRun>>();
		foreach (var paragraph in Paragraph.Split(markdown.Replace("\r", "")))
		{
			var lines = paragraph.Split('\n').Select(l => ListMark.Replace(l.TrimEnd(), m => m.Value.Trim() is "-" or "*" or "+" ? "•  " : m.Value.TrimStart()));
			paragraphs.Add(Runs(string.Join("\n", lines).TrimStart('#', ' ')));
		}
		return paragraphs;
	}

	/// <summary>
	/// One paragraph's runs. Emphasis inside a link, and a link inside emphasis, keep both. A
	/// paragraph whose parse passes the match timeout is one plain run of its text.
	/// </summary>
	public static List<TextRun> Runs(string text)
	{
		var runs = new List<TextRun>();
		try { Add(runs, text, new TextRun("")); }
		catch (RegexMatchTimeoutException) { return [new TextRun(text)]; }
		return runs;
	}

	static void Add(List<TextRun> runs, string text, TextRun style)
	{
		var at = 0;
		foreach (Match m in Inline.Matches(text))
		{
			if (m.Index > at) runs.Add(style with { Text = text[at..m.Index] });
			if (m.Groups[1].Success) Add(runs, m.Groups[1].Value, style with { Link = style.Link ?? LinkOf(m.Groups[2].Value) });
			else if (m.Groups[7].Success) runs.Add(style with { Text = m.Groups[7].Value, Code = true });
			else if (m.Groups[3].Success || m.Groups[4].Success) Add(runs, (m.Groups[3].Success ? m.Groups[3] : m.Groups[4]).Value, style with { Bold = true });
			else Add(runs, (m.Groups[5].Success ? m.Groups[5] : m.Groups[6]).Value, style with { Italic = true });
			at = m.Index + m.Length;
		}
		if (at < text.Length) runs.Add(style with { Text = text[at..] });
	}

	/// <summary>The address a link's target opens, or null when it is not an absolute http or https address.</summary>
	public static Uri? LinkOf(string target) =>
		Uri.TryCreate(target, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https" ? uri : null;
}
