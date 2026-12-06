"""Model history: ``data/models`` is a git repository, and git is the version store.

Every catalogue action — create, source edit, metadata change, delete, built-in
sync, restore — is exactly one commit. Nothing here keeps a parallel index of
revisions: ``git log``, ``git show`` and ``git diff`` are the read side, so an
operator with a shell on the volume sees precisely what the API serves.

How ScadBuddy talks to git -- why it shells out to ``git`` rather than dulwich or
pygit2, how every call is kept hermetic, the write lock across replicas -- is
``core/gitrepo.py``, which the flow scripts' repository (#2503) shares. What is here is
the model-specific part: the layout (a template per directory, built-ins under
``_builtin/``), the ``.gitignore`` of render byproducts, the commit listener, seeding,
the symlink-safe tree reads, export and merge.

A repository made from #7314 on keeps its meshes in Git LFS: a pointer in git, the bytes
under ``.git/lfs``, and the mesh itself on the volume. One that has a commit is never
turned into such a repository. The filter is passed on every call, and it is required: a
mesh that cannot be read is an error, never a pointer in its place.
"""

from __future__ import annotations

import io
import logging
import os
import posixpath
import re
import shutil
import tarfile
import tempfile
import threading
from collections.abc import Callable, Sequence
from functools import partial
from pathlib import Path
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

from scadbuddy.core.gitrepo import (
    AUTHOR_EMAIL,
    AUTHOR_NAME,
    FIELD_SEPARATOR,
    FULL_ID,
    RECORD_SEPARATOR,
    GitRepo,
)
from scadbuddy.core.gitrepo import COMMIT_ATTEMPTS as COMMIT_ATTEMPTS
from scadbuddy.core.gitrepo import COMMIT_ID_PATTERN as COMMIT_ID_PATTERN
from scadbuddy.core.gitrepo import COMMIT_RETRY_SECONDS as COMMIT_RETRY_SECONDS
from scadbuddy.core.gitrepo import DEFAULT_BRANCH as DEFAULT_BRANCH
from scadbuddy.core.gitrepo import DEFAULT_LOG_LIMIT as DEFAULT_LOG_LIMIT
from scadbuddy.core.gitrepo import DEFAULT_TIMEOUT as DEFAULT_TIMEOUT
from scadbuddy.core.gitrepo import EMPTY_TREE as EMPTY_TREE
from scadbuddy.core.gitrepo import FRESH_POLL_MAX_SECONDS as FRESH_POLL_MAX_SECONDS
from scadbuddy.core.gitrepo import GIT as GIT
from scadbuddy.core.gitrepo import GITATTRIBUTES_NAME as GITATTRIBUTES_NAME
from scadbuddy.core.gitrepo import GITIGNORE_NAME as GITIGNORE_NAME
from scadbuddy.core.gitrepo import LOCK_NAME as LOCK_NAME
from scadbuddy.core.gitrepo import LOCK_POLL_SECONDS as LOCK_POLL_SECONDS
from scadbuddy.core.gitrepo import MAINTAIN_LOOSE_OBJECTS as MAINTAIN_LOOSE_OBJECTS
from scadbuddy.core.gitrepo import MAINTAIN_PACKS as MAINTAIN_PACKS
from scadbuddy.core.gitrepo import MAINTAIN_TIMEOUT as MAINTAIN_TIMEOUT
from scadbuddy.core.gitrepo import MAX_SUBJECT as MAX_SUBJECT
from scadbuddy.core.gitrepo import RECOVERED_MESSAGE as RECOVERED_MESSAGE
from scadbuddy.core.gitrepo import REF_LOCK_ERROR as REF_LOCK_ERROR
from scadbuddy.core.gitrepo import FileChange as FileChange
from scadbuddy.core.gitrepo import GitError as GitError
from scadbuddy.core.gitrepo import GitTimeoutError as GitTimeoutError
from scadbuddy.core.gitrepo import GitUnavailableError as GitUnavailableError
from scadbuddy.core.gitrepo import HeadChange as HeadChange
from scadbuddy.core.gitrepo import HeadMovedError as HeadMovedError
from scadbuddy.core.gitrepo import RepoCoordinator as RepoCoordinator
from scadbuddy.core.gitrepo import RepoHold as RepoHold
from scadbuddy.core.gitrepo import Revision as Revision
from scadbuddy.core.gitrepo import RevisionNotFoundError as RevisionNotFoundError
from scadbuddy.core.gitrepo import RevisionRange as RevisionRange
from scadbuddy.core.gitrepo import git_env as git_env
from scadbuddy.core.gitrepo import subject_line as subject_line
from scadbuddy.core.paths import BUILTIN_DIR, BUILTIN_PREFIX, RENDERS_DIR_NAME, model_path
from scadbuddy.core.tracing import span

logger = logging.getLogger(__name__)

#: The subject the pre-#155 copy-if-absent seed committed a bundled model under:
#: ``Seed name-keychain and tag from the image``.
_SEED_SUBJECT = re.compile(r"^Seed .+ from the image$")
#: A full SHA-1 or SHA-256 object id, on its own (not part of a longer hex run).
_OBJECT_ID = re.compile(r"(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])")

#: Git's modes for a regular file and for a symlink in a tree entry.
FILE_MODES = ("100644", "100755")
SYMLINK_MODE = "120000"
TREE_MODE = "040000"
#: As the kernel's own limit on symlinks followed in one lookup (`ELOOP`).
MAX_SYMLINK_HOPS = 40
#: The longest symlink target read: Linux's PATH_MAX.
MAX_PATH_BYTES = 4096


class BlobTooLargeError(ValueError):
    """A file at a revision is larger than the caller will read."""


GIT_LFS = "git-lfs"
#: The meshes a repository made here keeps in Git LFS.
LFS_PATTERNS = ("*/meshes/*.3mf", "_builtin/*/meshes/*.3mf")
LFS_POINTER = b"version https://git-lfs.github.com/spec/v1\n"
LFS_SIZE = re.compile(rb"^size (\d+)$", re.MULTILINE)
#: A first push sends every mesh; a later one sends only what the remote lacks.
LFS_PUSH_TIMEOUT = 600.0


def lfs_endpoint(url: str) -> str | None:
    """Where the remote ``url`` keeps its LFS objects, by git-lfs's own rule; None for
    one that is not http(s)."""
    if urlsplit(url).scheme.lower() not in ("http", "https"):
        return None
    base = url.rstrip("/")
    return f"{base}{'' if base.endswith('.git') else '.git'}/info/lfs"


def _is_mesh(path: str) -> bool:
    parts = path.split("/")
    if parts[0] == BUILTIN_DIR:
        parts = parts[1:]
    return len(parts) == 3 and parts[1] == "meshes" and parts[2].endswith(".3mf")


def _gitignore_body(wrapper_prefix: str) -> str:
    # Every transient file a render drops beside a model: the colour wrappers and,
    # since #204, the uploaded assets staged for `import()` -- which are not .scad
    # -- and what the legacy queue kept under the template (`RENDERS_DIR_NAME`).
    transient = f"{wrapper_prefix}*" if wrapper_prefix else "*.scad"
    return (
        "# Written by ScadBuddy. Everything here is regenerated from the model\n"
        "# source, so versioning it would only add noise to the history.\n"
        f"{transient}\n"
        f"{RENDERS_DIR_NAME}/\n"
        f"{LOCK_NAME}\n"
        "# Template videos (#274) stay out of the history so the repository stays\n"
        "# small; their order in model.json is still committed. Images are kept.\n"
        "*/media/*.mp4\n"
        "*/media/*.webm\n"
        "_builtin/*/media/*.mp4\n"
        "_builtin/*/media/*.webm\n"
    )


#: Why a template's row is refreshed outside a HEAD transaction (#7317): a commit with
#: no coordinator, a change that committed nothing, or a catalogue without git.
RefreshPath = Literal["commit", "no_commit", "no_git"]


class TemplateRowsHook(Protocol):
    """How the history keeps each template's ``templates`` row (#7317, model records
    spec §5.2) with what it commits. Neither method raises: a failed refresh never
    fails the write."""

    def for_commit(self, models: list[str], commit: str) -> Callable[[Any], None] | None:
        """Read the rows of ``models`` as ``commit`` left them, and answer what writes
        them on the connection of the transaction that records the HEAD. None when
        they could not be read: the HEAD is still recorded."""
        ...

    def refresh_locked(self, models: list[str], *, path: RefreshPath) -> None:
        """Read and write the rows of ``models`` in a transaction of its own, under
        the write lock."""
        ...

    def count_failure(self, path: str) -> None:
        """Count one refresh under ``path`` that failed outside the hook's own calls;
        the caller has logged it."""
        ...


class _RowsWrite:
    """A commit's rows write (`TemplateRowsHook.for_commit`), and whether it raised:
    a write that raised was counted by the hook, so a failed HEAD record does not count
    it again (review of db7ef61)."""

    def __init__(self, models: list[str], write: Callable[[Any], None]) -> None:
        self.models = models
        self.write = write
        self.raised = False

    def __call__(self, conn: Any) -> None:
        try:
            self.write(conn)
        except Exception:
            self.raised = True
            raise


class ModelHistory(GitRepo):
    """The git repository under ``data/models``.

    Sync on purpose: the methods shell out, so an ``async`` caller hands them to
    :func:`asyncio.to_thread` rather than this class pretending to be awaitable.
    """

    label = "model history"

    def __init__(
        self,
        root: Path,
        *,
        git: str = GIT,
        wrapper_prefix: str = "",
        timeout: float = DEFAULT_TIMEOUT,
        coordinator: RepoCoordinator | None = None,
    ) -> None:
        super().__init__(root, git=git, timeout=timeout, coordinator=coordinator)
        self.wrapper_prefix = wrapper_prefix
        #: Called with each new commit and the templates it touched, after the write
        #: lock is released -- how the app publishes ``version.committed``. It must
        #: not raise; a failure is logged, never reported as a failed commit.
        self.on_commit: Callable[[str, list[str]], None] | None = None
        #: `last_commits` as of a HEAD (#2289): the walk is the whole history, over NFS.
        self._last_commits: tuple[str, dict[str, str]] | None = None
        self._last_commits_lock = threading.Lock()
        #: Writes each template's row with what touches it (#7317). Set once the
        #: migrations have run; None writes no rows.
        self.template_rows: TemplateRowsHook | None = None
        #: The templates the running `commit` or `restore` names, under the write
        #: lock: whose rows a commit refreshes when git cannot list what it touched.
        self._writing: list[str] = []

    def _gitignore_body(self) -> str:
        return _gitignore_body(self.wrapper_prefix)

    def _commit_retry_seconds(self) -> float:
        return COMMIT_RETRY_SECONDS

    # ── meshes in Git LFS (#7314) ─────────────────────────────────────────────

    def _gitattributes_body(self) -> str | None:
        if shutil.which(GIT_LFS) is None:
            logger.warning("git-lfs is not on PATH; meshes go into git itself")
            return None
        return "".join(f"{p} filter=lfs diff=lfs merge=lfs -text\n" for p in LFS_PATTERNS)

    def _filters(self) -> Sequence[str]:
        return (
            f"filter.lfs.clean={GIT_LFS} clean -- %f",
            f"filter.lfs.smudge={GIT_LFS} smudge -- %f",
            f"filter.lfs.process={GIT_LFS} filter-process",
            # A filter that fails is an error: without this git takes the file as it is.
            "filter.lfs.required=true",
        )

    def _uses_lfs(self, commit: str) -> bool:
        # The root's is the only ``.gitattributes`` written here (`_gitattributes_body`).
        listed = self._run("cat-file", "blob", f"{commit}:{GITATTRIBUTES_NAME}", check=False)
        assert isinstance(listed.stdout, str)
        return listed.returncode == 0 and "filter=lfs" in listed.stdout

    def _push_large(
        self, url: str, commit: str, *, env: dict[str, str], config: Sequence[str]
    ) -> None:
        """The meshes first: git sends only their pointers, and the hook that would send
        them is off. The endpoint is pinned to the remote's own, so no ``.lfsconfig`` in
        a commit sends them, or the credential, anywhere else."""
        if not self._uses_lfs(commit):
            return
        pinned = ["lfs.locksverify=false"]
        endpoint = lfs_endpoint(url)
        if endpoint is not None:
            pinned += [f"lfs.url={endpoint}", f"lfs.pushurl={endpoint}"]
        self._run(
            "lfs",
            "push",
            url,
            commit,
            env=env,
            timeout=LFS_PUSH_TIMEOUT,
            config=[*config, *pinned],
        )

    def deleted_templates(self) -> set[str]:
        """Each template and built-in that a commit up to HEAD deleted and HEAD no longer
        holds (#7649). One that only lost a file, or came back, is not. Empty in a
        repository with no commit."""
        if self.head() is None:
            return set()
        tree = self._run("ls-tree", "-r", "--name-only", "-z", "HEAD", text=False)
        assert isinstance(tree.stdout, bytes)
        held = {_model_id(name) for name in os.fsdecode(tree.stdout).split("\0")}
        log = self._run(
            "log",
            "--no-renames",
            "--diff-filter=D",
            "--format=",
            "--name-only",
            "-z",
            "HEAD",
            text=False,
        )
        assert isinstance(log.stdout, bytes)
        names = os.fsdecode(log.stdout).split("\0")
        return {slug for slug in map(_model_id, names) if slug is not None} - held

    def show(self, commit: str, path: str) -> bytes:
        """As :meth:`GitRepo.show`; a mesh's bytes where git holds its pointer."""
        resolved = self.resolve(commit)
        return self._mesh_or(super().show(resolved, path), resolved, path)

    def _mesh_or(self, data: bytes, resolved: str, path: str, *, limit: int | None = None) -> bytes:
        """``data``, the blob at ``path``; a mesh's bytes where it is a mesh's pointer.
        :class:`BlobTooLargeError` for a mesh over ``limit``, before it is read."""
        if not (_is_mesh(path) and data.startswith(LFS_POINTER)):
            return data
        size = LFS_SIZE.search(data)
        if limit is not None and size is not None and int(size[1]) > limit:
            raise BlobTooLargeError(f"{path!r} at {resolved} is over {limit} bytes")
        done = self._run("cat-file", "--filters", f"{resolved}:{path}", text=False)
        assert isinstance(done.stdout, bytes)
        return done.stdout

    # ── lifecycle ─────────────────────────────────────────────────────────────

    def ensure_repo(self) -> str | None:
        """Initialise the repository if it is not one yet, and commit what is there.

        A models directory that already holds files becomes revision 1 rather than
        being left untracked, which is what makes the first built-in sync land on top
        of revision 1 on a fresh volume. See :meth:`GitRepo.ensure_repo`.
        """
        return super().ensure_repo()

    def maintain(self, *, loose_objects: int | None = None, packs: int | None = None) -> bool:
        """Pack the repository when it has piled up loose objects or packs (#2289):
        :meth:`GitRepo.maintain` at this module's thresholds. Every listing walks the
        whole history (`last_commits`)."""
        return super().maintain(
            loose_objects=MAINTAIN_LOOSE_OBJECTS if loose_objects is None else loose_objects,
            packs=MAINTAIN_PACKS if packs is None else packs,
        )

    # ── writing ───────────────────────────────────────────────────────────────

    def commit(  # type: ignore[override]
        self,
        message: str,
        *paths: str,
        prepare: Callable[[], None] | None = None,
        rollback: Callable[[], None] | None = None,
    ) -> str | None:
        """:meth:`GitRepo.commit`, then the commit listener with the templates it
        touched."""
        with self._exclusive():
            self._writing = _ids_of(paths)
            try:
                created = self._commit_action(message, paths, prepare=prepare, rollback=rollback)
            except Exception:
                self._refresh_uncommitted(paths)
                raise
            finally:
                self._writing = []
            if created is None:
                self._refresh_uncommitted(paths)
            touched = self._touched_by(created)
        self._announce(created, touched)
        return created

    def _refresh_uncommitted(self, paths: Sequence[str]) -> None:
        """Under the write lock: refresh the rows of ``paths`` when no commit landed
        (#7317). A media caption or reorder changes rows and files git does not
        track; a failed commit may have changed files all the same."""
        ids = _ids_of(paths)
        if self.template_rows is not None and ids:
            self._guarded(ids, partial(self.template_rows.refresh_locked, ids, path="no_commit"))

    def _guarded(self, models: Sequence[str] | None, call: Callable[[], Any]) -> Any:
        """``call`` to the rows hook, which must not raise; one that does is logged,
        never let replace a commit's own outcome (#7317, review B-M2)."""
        try:
            return call()
        except Exception:
            logger.exception("the template rows hook raised", extra={"templates": models})
            return None

    def _also_record(self, change: HeadChange) -> Callable[[Any], None] | None:
        """The rows of the templates ``change`` touched, written in the transaction
        that records it (#7317). When git could not list them (``models`` None), the
        templates the write named (review of #7484); None when it named none, and the
        copy run catches those."""
        models = change.models if change.models is not None else list(self._writing)
        if self.template_rows is None or not models:
            return None
        found: Callable[[Any], None] | None = self._guarded(
            models, partial(self.template_rows.for_commit, models, change.commit)
        )
        return None if found is None else _RowsWrite(models, found)

    def _unrecorded(self, change: HeadChange, also: Callable[[Any], None] | None) -> None:
        """The HEAD record failed, and the rows written in its transaction rolled back
        with it (review of db7ef61, Blocking 2): logged with the template ids and counted
        under ``commit``. The copy run repairs them."""
        if not isinstance(also, _RowsWrite) or also.raised or self.template_rows is None:
            return
        logger.error(
            "a commit's template rows rolled back with its HEAD record",
            extra={"commit": change.commit, "templates": also.models},
        )
        self._guarded(also.models, partial(self.template_rows.count_failure, "commit"))

    def _landed_alone(self, commit: str) -> None:
        """With no coordinator, the rows of ``commit`` in a transaction of their own,
        still under the write lock (#7317, plan decision 3)."""
        if self.template_rows is None:
            return
        try:
            models = self._changed_models(commit)
        except GitError:
            logger.exception("could not list what a commit touched", extra={"commit": commit})
            models = list(self._writing)
            if not models:
                # Nothing names its templates: none is refreshed, and the miss is
                # counted (review of db7ef61); the copy run repairs them.
                self._guarded(None, partial(self.template_rows.count_failure, "commit"))
                return
        if models:
            self._guarded(models, partial(self.template_rows.refresh_locked, models, path="commit"))

    def _touched_by(self, commit: str | None) -> list[str]:
        """The templates ``commit`` changed, when anyone is listening for it."""
        if commit is None or self.on_commit is None:
            return []
        try:
            return self._changed_models(commit)
        except GitError:
            logger.exception("could not list what a commit touched", extra={"commit": commit})
            return []

    def _change_of(self, commit: str) -> HeadChange:
        """The templates ``commit`` touched, for the other replicas to refresh (#2507)."""
        return HeadChange(commit, self._changed_models(commit))

    def _changed_models(self, commit: str) -> list[str]:
        """The templates ``commit`` touched."""
        names = self._out("diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commit)
        models: list[str] = []
        for name in names.splitlines():
            model_id = _model_id(name.strip())
            if model_id is not None and model_id not in models:
                models.append(model_id)
        return models

    def _announce(self, commit: str | None, touched: list[str]) -> None:
        if commit is None or self.on_commit is None:
            return
        try:
            self.on_commit(commit, touched)
        except Exception:
            logger.exception("a commit listener failed", extra={"commit": commit})

    def restore(self, slug: str, commit: str) -> str:  # type: ignore[override]
        """Put ``slug`` back as it was at ``commit``, as a new commit. Never a rewrite."""
        with self._exclusive():
            # Under the lock, once settled: a revision another replica just made is
            # not yet visible before (#2385).
            resolved = self.resolve(commit)
            self._writing = _ids_of([slug])
            try:
                created = self._restore_locked(slug, resolved, f"Restore {slug} to {resolved[:7]}")
            except Exception:
                self._refresh_uncommitted([slug])
                raise
            finally:
                self._writing = []
            if created is None:
                self._refresh_uncommitted([slug])
            touched = self._touched_by(created)
        self._announce(created, touched)
        if created is None:
            # Already identical: the caller still wants a revision id to point
            # at, and it is this model's own, not the repository HEAD -- which
            # may be a commit against a different model entirely.
            return self.last_commit(slug) or resolved
        return created

    # ── reading ───────────────────────────────────────────────────────────────

    def touched(self, commit: str, path: str) -> bool:
        """Whether ``commit`` (a full id, as :meth:`resolve` answers) changed ``path``."""
        completed = self._run("log", "-1", "--format=%H", commit, "--", path, check=False)
        assert isinstance(completed.stdout, str)
        return completed.returncode == 0 and completed.stdout.strip() == commit

    def tree(self, commit: str, path: str) -> str | None:
        """The object id of ``path`` at ``commit`` (a directory's is its tree id);
        ``None`` where it is absent. Kept for a full commit id, whose tree never
        changes (#849); an absence is not, as the commit may not be visible yet."""
        key = ("tree", commit, path)
        cacheable = FULL_ID.fullmatch(commit) is not None
        if cacheable and (known := self._recall(key)) is not None:
            return known
        completed = self._run("rev-parse", "--verify", "--quiet", f"{commit}:{path}", check=False)
        assert isinstance(completed.stdout, str)
        found = completed.stdout.strip() or None if completed.returncode == 0 else None
        if cacheable and found is not None:
            self._remember(key, found)
        return found

    def head_if_clean(self, path: str) -> str | None:
        """HEAD's commit id when the working tree under ``path`` is as HEAD has it
        (as :meth:`clean`), else ``None``: one ``git status`` for both (#849)."""
        completed = self._run(
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "--",
            path,
            check=False,
        )
        assert isinstance(completed.stdout, str)
        if completed.returncode != 0:
            return None
        head: str | None = None
        for line in completed.stdout.splitlines():
            if not line.startswith("# "):
                return None  # an entry: something under path differs from HEAD
            if line.startswith("# branch.oid "):
                oid = line.removeprefix("# branch.oid ").strip()
                head = oid if FULL_ID.fullmatch(oid) else None  # "(initial)"
        return head

    def clean(self, path: str) -> bool:
        """Whether the working tree under ``path`` is as HEAD has it: nothing edited,
        staged, deleted or untracked."""
        completed = self._run(
            "status", "--porcelain", "--untracked-files=all", "--", path, check=False
        )
        assert isinstance(completed.stdout, str)
        return completed.returncode == 0 and not completed.stdout.strip()

    def last_two_commits(self, slug: str) -> tuple[str | None, str | None]:
        """:meth:`last_commit` and the commit before it in the model's own history
        (#1071: what its current revision was made from; None for its first commit),
        from ONE ``git log`` (#2158): two runs could straddle a commit to the model, and
        then name a "previous" that is not the current revision's parent."""
        completed = self._run("log", "-2", "--format=%H", "--", slug, check=False)
        assert isinstance(completed.stdout, str)
        if completed.returncode != 0:
            return None, None
        commits = completed.stdout.split()
        return (
            commits[0] if commits else None,
            commits[1] if len(commits) > 1 else None,
        )

    def seed_commit(self, slug: str) -> str | None:
        """The ``Seed … from the image`` commit ``slug`` as it stands was copied in by.

        Walks the model's own history newest first. ``None`` when the model was
        made some other way -- uploaded, duplicated, or recreated after a delete --
        since an older seed of the same slug is then not its origin. The subject
        alone is not trusted: any commit can carry it, so the seed must also be
        authored and committed as ScadBuddy.
        """
        log = self._out("log", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s", "--", slug)
        ours = [AUTHOR_NAME, AUTHOR_EMAIL, AUTHOR_NAME, AUTHOR_EMAIL]
        for line in log.splitlines():
            commit, *identity, subject = line.split(FIELD_SEPARATOR, 5)
            if _SEED_SUBJECT.match(subject) and identity == ours:
                return commit
            if subject in (f"Add {slug}", f"Delete {slug}") or subject.endswith(f" as {slug}"):
                return None
        return None

    def blobs(self, commit: str, path: str) -> dict[str, str]:
        """Each file under ``path`` at ``commit``, relative to ``path``, to its blob id."""
        blobs: dict[str, str] = {}
        for line in self._out("ls-tree", "-r", commit, "--", f"{path}/").splitlines():
            meta, _, name = line.partition("\t")
            blobs[name.removeprefix(f"{path}/")] = meta.split()[2]
        return blobs

    def last_commits(self) -> dict[str, str]:
        """Every model's current revision, from ONE walk of the history.

        `last_commit` per model turns a catalogue listing into N forks, and each
        one walks the shared history until it hits a path match -- so the cost
        per model grows with every OTHER model's commits too. One `git log` with
        `--name-only`, newest first, answers the whole page: the first time a
        slug appears is by definition its newest commit.

        Kept as of HEAD (#2289): a listing walked the whole history every request,
        ~11 s over NFS. A commit, here or on another replica, moves HEAD, so it is
        walked again then and only then.
        """
        with span("model_history.last_commits") as current:
            # Read outside the lock: a commit landing before the walk files a newer walk
            # under this older HEAD, which costs only one more walk next call (#3058).
            head = self.head()
            with self._last_commits_lock:
                kept = self._last_commits
                if head is not None and kept is not None and kept[0] == head:
                    current.set_attribute("scadbuddy.cache_hit", True)
                    return dict(kept[1])
                current.set_attribute("scadbuddy.cache_hit", False)
                newest = self._walk_last_commits()
                if head is not None and newest is not None:
                    self._last_commits = (head, newest)
                return dict(newest or {})

    def _walk_last_commits(self) -> dict[str, str] | None:
        """`last_commits` read from the history; None when git could not read it."""
        completed = self._run("log", "--format=%x1e%H", "--name-only", check=False)
        assert isinstance(completed.stdout, str)
        if completed.returncode != 0:
            return None
        newest: dict[str, str] = {}
        for record in completed.stdout.split(RECORD_SEPARATOR):
            commit, _, paths = record.strip().partition("\n")
            if not commit:
                continue
            for path in paths.splitlines():
                model_id = _model_id(path)
                if model_id:
                    newest.setdefault(model_id, commit)
        return newest

    def last_commits_since(self, base: str, ids: Sequence[str]) -> dict[str, str]:
        """The newest commit in ``base..HEAD`` that touched each of ``ids``, from one
        ``git log`` (#7317, plan decision 5): what a copy run corrects its walk with
        when HEAD moved since. An id no such commit touched is absent."""
        if not ids:
            return {}
        wanted = set(ids)
        log = self._out(
            "log",
            "--format=%x1e%H",
            "--name-only",
            f"{base}..HEAD",
            "--",
            *(model_path(model_id) for model_id in wanted),
        )
        newest: dict[str, str] = {}
        for record in log.split(RECORD_SEPARATOR):
            commit, _, paths = record.strip().partition("\n")
            if not commit:
                continue
            for path in paths.splitlines():
                model_id = _model_id(path)
                if model_id in wanted:
                    newest.setdefault(model_id, commit)
        return newest

    def object_ids_in(self, *pathspecs: str) -> set[str]:
        """Every full object id (40 or 64 hex digits) written into any version of
        the files ``pathspecs`` match, on any ref, deleted files included.

        ONE ``git log -p`` over the whole history, not a read per revision. Each
        value a file ever held appears on an added line of some diff, so scanning
        every line of every diff finds them all; it cannot tell a library pin from
        any other id in those files, and so errs towards finding too many.

        A repository with no commit yet gives an empty set. A HEAD that git cannot
        read raises `GitError` (`GitRepo.empty`), so a sweep removes nothing.
        """
        if self.head() is None and self.empty():
            return set()
        text = self._patch(
            "log",
            "--all",
            "-p",
            "-m",
            "--format=",
            "--no-color",
            "--no-ext-diff",
            "--unified=0",
            "--",
            *pathspecs,
        )
        return set(_OBJECT_ID.findall(text))

    def read_blob(self, commit: str, path: str, *, limit: int, root: str | None = None) -> bytes:
        """The bytes of the file ``path`` at a revision, at most ``limit`` of them.

        The revision is resolved once; the tree entry gives the blob's id and size, so
        one over ``limit`` is refused (:class:`BlobTooLargeError`) without reading it,
        and the bytes read are that blob's by id, the one that was sized.

        A symlink (mode 120000, a blob holding its target's path), at the end of the
        path or as a directory along it, is followed only with a ``root``, and only
        while each target, relative and resolved against the link's directory, stays
        under it -- as the working tree's reader follows a link inside a model's
        directory and refuses one out of it. Without a root it is no file.
        :class:`RevisionNotFoundError` when no regular file is there (a directory, a
        symlink that leaves ``root`` or loops included); :class:`GitError` when git
        cannot read the tree.
        """
        resolved = self.resolve(commit)
        missing = RevisionNotFoundError(f"{path!r} is not a file at {commit}")
        current = path
        for _ in range(MAX_SYMLINK_HOPS + 1):
            segments = current.split("/")
            prefixes = ["/".join(segments[: i + 1]) for i in range(len(segments))]
            # Every prefix in one tree read: a plain file costs one, a missing one too.
            entries = self._tree_entries(resolved, prefixes)
            for index, prefix in enumerate(prefixes):
                entry = entries.get(prefix)
                if entry is None:
                    raise missing
                mode, oid, size = entry
                if mode == SYMLINK_MODE:
                    if root is None or size > MAX_PATH_BYTES:
                        raise missing
                    target = self._blob(oid).decode("utf-8", "replace")
                    followed = _follow(prefix, target, segments[index + 1 :], root)
                    if followed is None:
                        raise missing
                    current = followed
                    break
                if index < len(prefixes) - 1:
                    if mode != TREE_MODE:
                        raise missing
                elif mode in FILE_MODES:
                    if size > limit:
                        raise BlobTooLargeError(f"{path!r} at {commit} is over {limit} bytes")
                    return self._mesh_or(self._blob(oid), resolved, current, limit=limit)
                else:
                    raise missing
        raise missing

    def _tree_entries(self, resolved: str, paths: list[str]) -> dict[str, tuple[str, str, int]]:
        """Each of ``paths`` that exists at ``resolved``, as its mode, object id and size
        (0 for a directory), from one ``ls-tree``. :class:`GitError` when git cannot read
        the tree."""
        listing = self._out("ls-tree", "-z", "-l", "-t", resolved, "--", *paths)
        entries: dict[str, tuple[str, str, int]] = {}
        # `<mode> <type> <object> <size>\t<path>\0`, size `-` for a tree; `-t` lists a
        # directory itself as well as what is under it on the way to a deeper path.
        for record in listing.split("\0"):
            meta, _, name = record.partition("\t")
            fields = meta.split()
            if len(fields) == 4 and fields[0] in (*FILE_MODES, SYMLINK_MODE, TREE_MODE):
                size = int(fields[3]) if fields[3].isdigit() else 0
                entries[name] = (fields[0], fields[2], size)
        return entries

    def _blob(self, oid: str) -> bytes:
        completed = self._run("cat-file", "blob", oid, text=False)
        assert isinstance(completed.stdout, bytes)
        return completed.stdout

    def diff(
        self,
        revisions: RevisionRange,
        slug: str | None = None,
        *,
        relative: str | None = None,
        exclude: Sequence[str] = (),
    ) -> str:
        """A unified patch across ``revisions``, optionally scoped to one model.

        A built-in's headers name ``<slug>/...``, as a template of mine's do: the
        ``_builtin/`` mirror is where it is stored, not a path the API reports.
        """
        if relative is None and slug is not None and slug.startswith(f"{BUILTIN_DIR}/"):
            relative = f"{BUILTIN_DIR}/"
        return super().diff(revisions, slug, relative=relative, exclude=exclude)

    def diff_dirs(
        self,
        base: str | None,
        base_path: str,
        head: str,
        head_path: str,
        *,
        label: str,
        exclude: tuple[str, ...] = (),
    ) -> str:
        """A unified patch from ``base_path`` at ``base`` to ``head_path`` at ``head``.

        The two directories are compared as trees, so a directory that moved between
        the revisions diffs file by file rather than as one removed and one added.
        Headers name ``<label>/...``; a side that does not exist is the empty tree.
        """
        args = ["diff", "--no-color", f"--src-prefix=a/{label}/", f"--dst-prefix=b/{label}/"]
        args += [self._tree(base, base_path), self._tree(head, head_path)]
        if exclude:
            args += ["--", ".", *(f":(exclude){name}" for name in exclude)]
        return self._patch(*args)

    def _tree(self, commit: str | None, path: str) -> str:
        if commit is None:
            return EMPTY_TREE
        completed = self._run("rev-parse", "--verify", "--quiet", f"{commit}:{path}", check=False)
        assert isinstance(completed.stdout, str)
        return completed.stdout.strip() if completed.returncode == 0 else EMPTY_TREE

    def export(self, slug: str, commit: str, dest: Path) -> None:
        """Write ``slug``'s tree at ``commit`` into ``dest`` (the slug prefix stripped).

        Used to render an old revision without restoring it: the destination is an
        ordinary model directory, so the schema cache and the renderer work on it
        unchanged.
        """
        resolved = self.resolve(commit)
        completed = self._run("archive", "--format=tar", resolved, slug, check=False, text=False)
        if completed.returncode != 0:
            assert isinstance(completed.stderr, bytes)
            stderr = completed.stderr.decode("utf-8", "replace").strip()
            if self._files_at(resolved, slug):
                raise GitError(f"could not export {slug!r} at {commit}: {stderr}", stderr)
            raise RevisionNotFoundError(f"{slug!r} does not exist at {commit}")
        assert isinstance(completed.stdout, bytes)
        dest.mkdir(parents=True, exist_ok=True)
        prefix = f"{slug}/"
        with tarfile.open(fileobj=io.BytesIO(completed.stdout)) as archive:
            members = [
                _reparent(member, prefix)
                for member in archive.getmembers()
                if member.name.startswith(prefix) and member.name != prefix
            ]
            archive.extractall(dest, members=members, filter="data")

    def files_at(self, commit: str, path: str) -> list[str]:
        """The files under ``path`` at ``commit``, relative to ``path``."""
        prefix = f"{path}/"
        return [name[len(prefix) :] for name in self._files_at(commit, path)]

    def merge_file(
        self, ours: str, base: str, theirs: str, *, labels: tuple[str, str, str]
    ) -> tuple[str, int]:
        """``git merge-file -p --diff3`` over three texts: the result and its conflict count.

        Needs no repository -- the three sides are temporary files -- but runs through
        the same hermetic invocation as everything else here.
        """
        with tempfile.TemporaryDirectory(prefix="scadbuddy-merge-") as scratch:
            sides = []
            for name, text in (("ours", ours), ("base", base), ("theirs", theirs)):
                side = Path(scratch) / name
                side.write_bytes(text.encode())
                sides.append(str(side))
            label_args = [arg for label in labels for arg in ("-L", label)]
            # Bytes both ways: text mode would turn a CRLF result into LF.
            completed = self._run(
                "merge-file", "-p", "--diff3", *label_args, *sides, check=False, text=False
            )
        assert isinstance(completed.stdout, bytes)
        # The exit status is the number of conflicts (capped at 127); a negative
        # one -- 255 as an unsigned status -- is a failure to merge at all.
        if completed.returncode < 0 or completed.returncode > 127:
            stderr = completed.stderr.decode("utf-8", "replace")
            raise GitError(f"git merge-file failed: {stderr.strip()}", stderr)
        return completed.stdout.decode(), completed.returncode


def _follow(link: str, target: str, rest: list[str], root: str) -> str | None:
    """The path a symlink at ``link`` leads to, with ``rest`` after it, or None when
    its target is absolute, leaves ``root`` or names a hidden segment under it (a
    dot-file or dot-directory, as no plain path may)."""
    if target.startswith("/"):
        return None
    followed = posixpath.normpath(posixpath.join(posixpath.dirname(link), target))
    if not followed.startswith(f"{root}/"):
        return None
    if any(part.startswith(".") for part in followed[len(root) + 1 :].split("/")):
        return None
    return "/".join([followed, *rest])


def _model_id(path: str) -> str | None:
    """The template a repository path belongs to: its first component, or
    ``builtin:<second>`` under the mirror. ``None`` for a file at the root."""
    parts = path.split("/")
    if parts[0] == BUILTIN_DIR:
        return f"{BUILTIN_PREFIX}{parts[1]}" if len(parts) > 2 else None
    return parts[0] if len(parts) > 1 else None


def _ids_of(paths: Sequence[str]) -> list[str]:
    """The templates a change's paths name (#7317, plan decision 4): a slug itself,
    ``_builtin/<slug>`` as ``builtin:<slug>``. The bare ``_builtin`` names none: the
    start copy follows the built-in sync."""
    ids: list[str] = []
    for path in paths:
        parts = path.strip("/").split("/")
        if parts[0] == BUILTIN_DIR:
            model_id = f"{BUILTIN_PREFIX}{parts[1]}" if len(parts) > 1 else None
        else:
            model_id = parts[0] if parts[0] and not parts[0].startswith(".") else None
        if model_id is not None and model_id not in ids:
            ids.append(model_id)
    return ids


def _reparent(member: tarfile.TarInfo, prefix: str) -> tarfile.TarInfo:
    member = member.replace(name=member.name[len(prefix) :], deep=False)
    return member
