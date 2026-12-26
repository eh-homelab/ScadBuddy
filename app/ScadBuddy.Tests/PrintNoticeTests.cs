using Xunit;

namespace ScadBuddy.Tests;

public class PrintNoticeTests
{
	// Core's own answer: its TestTheAppsFixtureIsWhatCoreAnswers holds the file to it.
	static NoticesRead Read() =>
		PrintNotice.ReadOf(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "notices.json")))!;

	[Fact]
	public void CoresAnswerIsRead()
	{
		var (read, unread) = Read();
		Assert.Equal(["print-notice:p2", "print-notice:p1", "print-notice:p3"], read.Select(n => n.Id));
		Assert.Equal([true, false, false], read.Select(n => n.Attention));
		Assert.All(read, n => Assert.NotEqual("", n.News));

		var paused = read[0];
		Assert.Equal("Right: Paused", paused.Title);
		Assert.Equal("Spaghetti detected. HMS 0C008042 (serious)\nLayer 3/6", paused.Body);
		Assert.Equal("/printers/p2", paused.Path);
		Assert.Equal(new NoticeProgress("Nova", 50, 100), paused.Progress);
		Assert.Equal(new NoticeProgress("Bracket", 32, 100), read[1].Progress);

		var finished = read[2];
		Assert.Equal(("Back: Finished", ""), (finished.Title, finished.Body));
		Assert.Null(finished.Progress);
		Assert.Equal(["print-notice:p4"], unread);
	}

	[Theory]
	[InlineData("<html>")]
	[InlineData("{}")]
	[InlineData("[]")]
	[InlineData("""{"notices": [{"id": 3}]}""")]
	public void WhatIsNoAnswerIsNone(string body) => Assert.Null(PrintNotice.ReadOf(body));

	[Fact]
	public void ASurfaceThatIsNoNotificationIsLeftOut() =>
		Assert.Empty(PrintNotice.ReadOf("""
			{"notices": [
				{"id": "a", "snapshot": {"surface": {"kind": "page"}, "node": {"role": "text", "name": "Hello"}}},
				{"id": "b", "snapshot": {"surface": {"kind": "notification"}, "node": {"role": "stack"}}},
				{"id": "c"}, null]}
			""")!.Notices);

	[Theory]
	[InlineData("/printers/p2", true)]
	[InlineData("/printers/p%2F1", true)]
	[InlineData("//elsewhere.example/x", false)]
	[InlineData("/\\elsewhere.example", false)]
	[InlineData("https://elsewhere.example/", false)]
	[InlineData("javascript:alert(1)", false)]
	[InlineData("", false)]
	[InlineData(null, false)]
	public void ATapOpensOnlyAPathOfScadBuddy(string? path, bool opens)
	{
		var page = PrintNotice.PageOf(path);
		Assert.Equal(opens, page is not null);
		if (page is null) return;
		Assert.False(page.IsAbsoluteUri);
		Assert.Equal("https://scadbuddy.example" + path, new Uri(new Uri("https://scadbuddy.example"), page).AbsoluteUri);
	}

	[Fact]
	public void ANoticeAlertsOnceForEachThingItSays()
	{
		var said = NoticesSaid.Of(null);
		var printing = new PrintNotice("n", false, "one", "/printers/p", "Left: Printing", "", new NoticeProgress("Bracket", 10, 100));
		Assert.Equal(NoticeStep.Post, said.StepFor(printing, shown: false));
		said.Posted(printing);

		var further = printing with { Progress = new NoticeProgress("Bracket", 11, 100) };
		Assert.Equal(NoticeStep.Update, said.StepFor(further, shown: true));
		Assert.Equal(NoticeStep.Leave, said.StepFor(further, shown: false));

		// Android started the app again: it still knows.
		said = NoticesSaid.Of(said.Stored);
		Assert.Equal(NoticeStep.Leave, said.StepFor(further, shown: false));

		var paused = printing with { Attention = true, News = "two" };
		Assert.Equal(NoticeStep.Post, said.StepFor(paused, shown: true));
		Assert.Equal(NoticeStep.Post, said.StepFor(paused, shown: false));
	}

	[Fact]
	public void ANoticeThatIsOverIsForgotten()
	{
		var said = NoticesSaid.Of("""{"a": "1", "b": "2"}""");
		var b = new PrintNotice("b", false, "2", "", "B", "", null);
		Assert.Equal(["a"], said.Over(new([b], [])));
		Assert.Empty(said.Over(new([b], [])));
		Assert.Equal(["b"], said.Over(NoticesRead.None));
		Assert.Equal(NoticeStep.Post, said.StepFor(b, shown: false));
	}

	[Fact]
	public void AFailedReadOfAPrinterBringsNothingBack()
	{
		var said = NoticesSaid.Of(null);
		var paused = new PrintNotice("n", true, "one", "/printers/p", "Left: Paused", "", null);
		said.Posted(paused);
		// Swiped away. Then one read of the printer fails, and the next one says the same again.
		Assert.Empty(said.Over(new([], ["n"])));
		Assert.Empty(said.Over(new([paused], [])));
		Assert.Equal(NoticeStep.Leave, said.StepFor(paused, shown: false));
	}

	[Theory]
	[InlineData("")]
	[InlineData("[1]")]
	[InlineData("null")]
	public void AStoreThatCannotBeReadIsEmpty(string stored) => Assert.Equal("{}", NoticesSaid.Of(stored).Stored);
}
