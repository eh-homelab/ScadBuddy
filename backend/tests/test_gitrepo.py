"""The shared git core (#2503, plan 2026-10-11-flow-grants-and-git.md Task C1), on a bare
`GitRepo`: what model history and the flows repository both stand on."""

from __future__ import annotations

import fcntl
import os
import subprocess
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.core.authorship import AGENT_AUTHOR_NAME, AgentAuthor, authored_as
from scadbuddy.core.gitrepo import (
    AUTHOR_NAME,
    DEAD_LOCK_SECONDS,
    DEAD_REF_LOCK_SECONDS,
    LOCK_NAME,
    MAINTAIN_TIMEOUT,
    GitError,
    GitRepo,
    GitTimeoutError,
    RevisionNotFoundError,
    git_env,
)

pytestmark = pytest.mark.requires_git


@pytest.fixture
def repo(tmp_path: Path) -> GitRepo:
    made = GitRepo(tmp_path / "repo")
    made.ensure_repo()
    return made


def write(repo: GitRepo, path: str, text: str) -> None:
    (repo.root / path).parent.mkdir(parents=True, exist_ok=True)
    (repo.root / path).write_text(text)


def test_a_commit_carries_the_authors_trailers_then_its_own(repo: GitRepo) -> None:
    write(repo, "a/f.txt", "one\n")
    with authored_as(AgentAuthor(principal="token:p1", session="s1")):
        commit = repo.commit("Add a", "a", trailers=["X-Thing: 1"])
    assert commit is not None and commit == repo.head()
    [revision] = repo.log("a")
    assert (revision.author, revision.message) == (AGENT_AUTHOR_NAME, "Add a")
    assert revision.agent == AgentAuthor(principal="token:p1", session="s1")
    body = repo._out("log", "-1", "--format=%(trailers:only)")
    assert body.split("\n")[:3] == [
        "ScadBuddy-Agent-Principal: token:p1",
        "ScadBuddy-Agent-Session: s1",
        "X-Thing: 1",
    ]


def test_an_unchanged_commit_is_none_unless_empty_is_allowed(repo: GitRepo) -> None:
    write(repo, "a/f.txt", "one\n")
    first = repo.commit("Add a", "a")
    assert repo.commit("Again", "a") is None
    again = repo.commit("Again", "a", allow_empty=True)
    assert again is not None and repo.parent(again) == first


def test_a_date_is_the_author_and_committer_date(repo: GitRepo) -> None:
    when = datetime(2026, 10, 10, 1, 2, 3, tzinfo=UTC)
    write(repo, "a/f.txt", "one\n")
    repo.commit("Add a", "a", date=when)
    [revision] = repo.log("a")
    assert revision.date == when
    # Seconds, not `%cI`, whose UTC spelling (`Z` or `+00:00`) differs between git versions.
    assert repo._out("log", "-1", "--format=%ct").strip() == str(int(when.timestamp()))
    assert revision.author == AUTHOR_NAME


def test_show_diff_and_restore_as_a_new_commit(repo: GitRepo) -> None:
    write(repo, "a/f.txt", "one\n")
    first = repo.commit("one", "a")
    write(repo, "a/f.txt", "two\n")
    write(repo, "a/g.txt", "new\n")
    second = repo.commit("two", "a")
    assert first is not None and second is not None
    assert repo.show(first, "a/f.txt") == b"one\n"
    with pytest.raises(RevisionNotFoundError):
        repo.show(first, "a/g.txt")
    patch = repo.diff(repo.revision_range(first, second), "a", relative="a/")
    assert "--- a/f.txt" in patch and "+two" in patch

    restored = repo.restore("a", first)
    assert restored not in (first, second) and repo.parent(restored) == second
    assert (repo.root / "a/f.txt").read_text() == "one\n"
    assert not (repo.root / "a/g.txt").exists()
    # The same content again: no commit, unless one is wanted.
    assert repo.restore("a", first) == restored
    forced = repo.restore("a", first, "Again", allow_empty=True)
    assert repo.parent(forced) == restored


def test_the_write_lock_wait_is_bounded(repo: GitRepo) -> None:
    repo.timeout = 0.2
    with (repo.root / LOCK_NAME).open("w") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        write(repo, "a/f.txt", "one\n")
        with pytest.raises(GitTimeoutError):
            repo.commit("Add a", "a")
        fcntl.flock(held, fcntl.LOCK_UN)


class SlowAdd(GitRepo):
    """`git add` of a `*.slow` file blocks in a clean filter, holding `index.lock`."""

    def _filters(self) -> Sequence[str]:
        return ("filter.slow.clean=sleep 30; cat",)

    def _gitattributes_body(self) -> str | None:
        return "*.slow filter=slow\n"


def _wait_for(path: Path) -> None:
    deadline = time.monotonic() + 10
    while not path.exists():
        assert time.monotonic() < deadline, f"{path} never appeared"
        time.sleep(0.01)


def _aged(path: Path, seconds: float) -> None:
    then = time.time() - seconds
    os.utime(path, (then, then))


@pytest.fixture
def slow(tmp_path: Path) -> GitRepo:
    made = SlowAdd(tmp_path / "slow")
    made.ensure_repo()
    return made


def test_a_git_past_its_deadline_takes_its_lock_file_with_it(
    slow: GitRepo, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Killed outright, as `subprocess.run` does, `git add` leaves `index.lock`, and no
    replica writes to the repository again."""
    write(slow, "a/f.slow", "one\n")
    run = slow._run

    def short_add(*args: str, **kwargs: Any) -> Any:
        # The deadline of the `add` only: a loaded runner may not reach it otherwise.
        return run(*args, **{"timeout": 1.0, **kwargs} if args[0] == "add" else kwargs)

    monkeypatch.setattr(slow, "_run", short_add)
    with pytest.raises(GitTimeoutError, match="git add"):
        slow.commit("Add a", "a")
    assert not (slow.root / ".git/index.lock").exists()

    (slow.root / "a/f.slow").unlink()
    write(slow, "a/f.txt", "one\n")
    assert slow.commit("Add a", "a") is not None


def test_a_killed_gits_lock_is_removed_once_it_is_old(
    slow: GitRepo, caplog: pytest.LogCaptureFixture
) -> None:
    """The pod killed mid-write: its git gets a SIGKILL, and the lock it held stays."""
    lock = slow.root / ".git/index.lock"
    write(slow, "a/f.slow", "one\n")
    process = subprocess.Popen(slow.command("add", "-A", "--", "a"), cwd=slow.root, env=git_env())
    _wait_for(lock)
    process.kill()
    process.wait()
    assert lock.exists()
    (slow.root / "a/f.slow").unlink()

    # Young, it may be someone's git at work: left alone, and the write fails on it.
    write(slow, "a/f.txt", "one\n")
    with pytest.raises(GitError, match=r"index\.lock"):
        slow.commit("Add a", "a")
    assert lock.exists()

    _aged(lock, DEAD_LOCK_SECONDS + 5)
    assert slow.commit("Add a", "a") is not None
    assert not lock.exists()
    assert "removed a lock file a killed git left" in caplog.text


@pytest.mark.parametrize("name", ["HEAD.lock", "refs/heads/main.lock"])
def test_a_dead_ref_lock_is_removed_too(repo: GitRepo, name: str) -> None:
    lock = repo.root / ".git" / name
    lock.touch()
    # A `gc`, which runs outside the write lock, may still hold it.
    _aged(lock, MAINTAIN_TIMEOUT)
    write(repo, "a/f.txt", "one\n")
    with pytest.raises(GitError, match=r"\.lock"):
        repo.commit("Add a", "a")
    assert lock.exists()

    _aged(lock, DEAD_REF_LOCK_SECONDS + 5)
    assert repo.commit("Add a", "a") is not None
    assert not lock.exists()


def test_a_killed_gcs_lock_is_removed_so_the_next_one_packs(repo: GitRepo) -> None:
    write(repo, "a/f.txt", "one\n")
    repo.commit("Add a", "a")
    lock = repo.root / ".git/packed-refs.lock"
    lock.touch()
    _aged(lock, DEAD_REF_LOCK_SECONDS + 5)
    with pytest.raises(GitError, match=r"packed-refs\.lock"):
        repo.maintain(loose_objects=1)

    write(repo, "a/f.txt", "two\n")
    assert repo.commit("Edit a", "a") is not None
    assert not lock.exists()
    assert repo.maintain(loose_objects=1)


def test_a_running_gcs_lock_is_left_alone(repo: GitRepo) -> None:
    """A `gc` packs refs outside the write lock, so a commit beside it finds its lock."""
    lock = repo.root / ".git/packed-refs.lock"
    lock.touch()
    _aged(lock, MAINTAIN_TIMEOUT)
    write(repo, "a/f.txt", "one\n")
    # A commit does not take that lock, so it goes through beside it.
    assert repo.commit("Add a", "a") is not None
    assert lock.exists()


def test_a_lock_is_never_dead_within_twice_the_git_timeout(repo: GitRepo) -> None:
    lock = repo.root / ".git/index.lock"
    lock.touch()
    _aged(lock, DEAD_LOCK_SECONDS + 5)
    repo.timeout = DEAD_LOCK_SECONDS
    write(repo, "a/f.txt", "one\n")
    with pytest.raises(GitError, match=r"index\.lock"):
        repo.commit("Add a", "a")
    assert lock.exists()


def test_a_dead_locks_age_is_read_on_the_volumes_clock(
    repo: GitRepo, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A host clock an hour ahead of the NAS makes no live lock look dead."""
    lock = repo.root / ".git/index.lock"
    lock.touch()
    now = time.time
    monkeypatch.setattr(time, "time", lambda: now() + 3600)
    write(repo, "a/f.txt", "one\n")
    with pytest.raises(GitError, match=r"index\.lock"):
        repo.commit("Add a", "a")
    assert lock.exists()


def test_a_boot_after_a_killed_git_keeps_its_history(repo: GitRepo) -> None:
    write(repo, "a/f.txt", "one\n")
    lock = repo.root / ".git/index.lock"
    lock.touch()
    _aged(lock, DEAD_LOCK_SECONDS + 5)
    assert repo.ensure_repo() is not None
    assert not lock.exists()
