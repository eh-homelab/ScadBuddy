using ScadBuddy;
using Xunit;

namespace ScadBuddy.Tests;

/// <summary>#9077 — a task read that never ends must not stop every later read of the list.</summary>
public class TaskReadGateTests
{
	static readonly TimeSpan Limit = TimeSpan.FromMilliseconds(200);

	// Ends within a few seconds, or fails: a hung gate must fail the test, not hang it.
	static async Task<T> Within<T>(Task<T> task)
	{
		var done = await Task.WhenAny(task, Task.Delay(TimeSpan.FromSeconds(5)));
		Assert.True(done == task, "the gate did not let the read run");
		return await task;
	}

	[Fact]
	public async Task AReadThatNeverEndsFreesTheGateForTheNextRead()
	{
		var gate = new TaskReadGate(Limit);
		// A request parked in a read that ignores its token (Android's HttpURLConnection after the
		// network went away): its task never completes.
		var parked = new TaskCompletionSource();
		var first = gate.Run(_ => parked.Task);

		var read = false;
		var second = await Within(gate.Run(turn =>
		{
			turn.Commit(() => read = true);
			return Task.CompletedTask;
		}));

		Assert.False(await Within(first));
		Assert.True(second);
		Assert.True(read);
	}

	[Fact]
	public async Task ALateResultChangesNothing()
	{
		var gate = new TaskReadGate(Limit);
		var late = new TaskCompletionSource();
		var applied = false;
		var committed = true;
		var first = gate.Run(async turn =>
		{
			await late.Task;
			committed = turn.Commit(() => applied = true);
		});
		Assert.False(await Within(first));
		late.SetResult();
		await Task.Delay(50);
		Assert.False(committed);
		Assert.False(applied);
	}

	[Fact]
	public async Task TurnsRunOneAtATimeAndCommitInOrder()
	{
		var gate = new TaskReadGate(TimeSpan.FromSeconds(5));
		var order = new List<int>();
		var release = new TaskCompletionSource();
		var first = gate.Run(async turn =>
		{
			await release.Task;
			turn.Commit(() => order.Add(1));
		});
		var second = gate.Run(turn =>
		{
			turn.Commit(() => order.Add(2));
			return Task.CompletedTask;
		});
		await Task.Delay(50);
		Assert.Empty(order);
		release.SetResult();
		Assert.True(await Within(first));
		Assert.True(await Within(second));
		Assert.Equal([1, 2], order);
	}

	[Fact]
	public async Task AFailedReadAnswersFalseAndFreesTheGate()
	{
		var gate = new TaskReadGate(Limit);
		Assert.False(await Within(gate.Run(_ => throw new HttpRequestException("offline"))));
		Assert.True(await Within(gate.Run(_ => Task.CompletedTask)));
	}
}
