using Xunit;

namespace ScadBuddy.Tests;

public class TaskTextTests
{
	const string Labels = "https://sb.example/filament/labels?ids=a%2Cb";

	[Fact]
	public void ALinkIsItsTextWithItsAddressAndKeepsItsEmphasis()
	{
		// The spool put-away flow's link (#10359).
		var runs = TaskText.Runs($"Then [**Print label**]({Labels}).");
		Assert.Equal(3, runs.Count);
		Assert.Equal(new TextRun("Then "), runs[0]);
		Assert.Equal("Print label", runs[1].Text);
		Assert.True(runs[1].Bold);
		Assert.Equal(Labels, runs[1].Link!.AbsoluteUri);
		Assert.Equal(new TextRun("."), runs[2]);
	}

	[Fact]
	public void ALinkInsideEmphasisKeepsTheEmphasis()
	{
		var runs = TaskText.Runs("*see [the labels](https://sb.example/l) now*");
		Assert.All(runs, r => Assert.True(r.Italic));
		Assert.Equal(["see ", "the labels", " now"], runs.Select(r => r.Text));
		Assert.Null(runs[0].Link);
		Assert.Equal("https://sb.example/l", runs[1].Link!.AbsoluteUri);
		Assert.Null(runs[2].Link);
	}

	[Fact]
	public void PartOfALinksTextMayHaveItsOwnEmphasis()
	{
		var runs = TaskText.Runs("[Print *one* label](http://sb.example/x)");
		Assert.Equal(["Print ", "one", " label"], runs.Select(r => r.Text));
		Assert.All(runs, r => Assert.Equal("http://sb.example/x", r.Link!.AbsoluteUri));
		Assert.Equal([false, true, false], runs.Select(r => r.Italic));
	}

	[Theory]
	[InlineData("_see [the labels](https://sb.example/a_b)_", "https://sb.example/a_b")]
	[InlineData("*see [the labels](https://sb.example/a*b)*", "https://sb.example/a*b")]
	[InlineData("**see [the labels](https://sb.example/a**b)**", "https://sb.example/a**b")]
	public void AMarkInALinksAddressDoesNotEndTheEmphasisAroundIt(string text, string address)
	{
		var runs = TaskText.Runs(text);
		Assert.Equal(["see ", "the labels"], runs.Select(r => r.Text));
		Assert.All(runs, r => Assert.True(r.Italic || r.Bold));
		Assert.Equal(new Uri(address).AbsoluteUri, runs[1].Link!.AbsoluteUri);
	}

	[Fact]
	public void AnEmphasisMarkThatNeverClosesBeforeManyLinksParsesAtOnce()
	{
		var text = "_x " + string.Concat(Enumerable.Repeat("[a](https://sb.example/b) ", 40));
		// A parse that backtracks through the links passes TaskText.ParseBudget, and Runs then
		// gives one plain run, with no link: this test is the time bound.
		var runs = TaskText.Runs(text);
		Assert.Equal(40, runs.Count(r => r.Link is not null));
		Assert.All(runs, r => Assert.False(r.Italic));
		Assert.Equal(text, string.Concat(runs.Select(r => r.Link is null ? r.Text : $"[{r.Text}](https://sb.example/b)")));
	}

	[Fact]
	public void AParagraphPastItsBudgetIsOnePlainRun()
	{
		const string text = "a **b** [c](https://sb.example/c) `d`";
		Assert.Equal([new TextRun(text)], TaskText.Runs(text, TimeSpan.Zero));
	}

	[Fact]
	public void ALinksAddressMayHoldParentheses()
	{
		var runs = TaskText.Runs("[the part](https://sb.example/a_(b)).");
		Assert.Equal(["the part", "."], runs.Select(r => r.Text));
		Assert.Equal("https://sb.example/a_(b)", runs[0].Link!.AbsoluteUri);
		Assert.Null(runs[1].Link);
	}

	[Theory]
	[InlineData("javascript:alert%281%29")]
	[InlineData("javascript:alert(1)")]
	[InlineData("scadbuddy:spool:00000000-0000-0000-0000-000000000000")]
	[InlineData("mailto:someone@sb.example")]
	[InlineData("file:///etc/passwd")]
	[InlineData("/filament/labels")]
	[InlineData("filament/labels")]
	[InlineData("ftp://sb.example/x")]
	public void ALinkThatIsNotHttpIsPlainText(string target)
	{
		var runs = TaskText.Runs($"[**Print label**]({target})");
		var run = Assert.Single(runs);
		Assert.Equal("Print label", run.Text);
		Assert.True(run.Bold);
		Assert.Null(run.Link);
	}

	[Fact]
	public void EmphasisAndCodeAreKept()
	{
		var runs = TaskText.Runs("a **b** __c__ *d* _e_ `f*g*`");
		Assert.Equal(
			[new TextRun("a "), new TextRun("b", Bold: true), new TextRun(" "), new TextRun("c", Bold: true), new TextRun(" "),
			 new TextRun("d", Italic: true), new TextRun(" "), new TextRun("e", Italic: true), new TextRun(" "), new TextRun("f*g*", Code: true)],
			runs);
	}

	[Fact]
	public void ParagraphsListsAndHeadingsAreKept()
	{
		var paragraphs = TaskText.Paragraphs("## Put it away\r\n\r\n- one\n* two\n3. three\n\nlast");
		Assert.Equal(["Put it away", "•  one\n•  two\n3. three", "last"], paragraphs.Select(p => string.Concat(p.Select(r => r.Text))));
	}

	[Fact]
	public void TextWithNoMarkupIsOneRun() =>
		Assert.Equal([new TextRun("Weigh the spool")], TaskText.Runs("Weigh the spool"));
}
