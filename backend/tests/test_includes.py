"""Resolving a model's `include <…>`/`use <…>` and `font = "…"` (#253), against
directories laid out as the data volume lays them out."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest

from scadbuddy.library.fonts import normalise_family
from scadbuddy.library.includes import (
    MAX_FILES,
    MAX_FONTS,
    MAX_STATEMENTS,
    MAX_SUGGESTIONS,
    Candidates,
    DependencyReport,
    FontLiteral,
    PinFixer,
    Statement,
    missing_target,
    resolve_dependencies,
    scan,
    statement_target,
)
from scadbuddy.library.libraries import CatalogueLibrary, ModelLibrary

COMMIT = "a" * 40
OTHER = "b" * 40
BOSL2 = CatalogueLibrary(
    name="BOSL2",
    url="https://github.com/BelfrySCAD/BOSL2.git",
    ref="v2.0.761",
    licence="BSD-2-Clause",
    homepage="https://github.com/BelfrySCAD/BOSL2",
)


def pin(
    name: str, commit: str = COMMIT, url: str = BOSL2.url, ref: str = "v2.0.761"
) -> ModelLibrary:
    return ModelLibrary(name=name, url=url, ref=ref, commit=commit)


def checkout(root: Path, name: str, commit: str, *files: str) -> None:
    for file in files:
        path = root / name / commit / name / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("module m() cube(1);\n", encoding="utf-8")


def no_candidates(
    pins: Mapping[str, Sequence[tuple[str, ModelLibrary]]] | None = None,
) -> Candidates:
    return Candidates(catalogue=[BOSL2], pin_index=lambda: pins or {})


def report(
    tmp_path: Path,
    source: str,
    pins: list[ModelLibrary] | None = None,
    *,
    candidates: Candidates | None = None,
    fonts: set[str] | None = None,
) -> DependencyReport:
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True, exist_ok=True)
    return resolve_dependencies(
        model,
        source,
        pins or [],
        libraries_root=tmp_path / "libraries",
        candidates=candidates or no_candidates(),
        resolvable_fonts=fonts,
    )


# ── scanning, as OpenSCAD's lexer reads it ──────────────────────────────────────


def test_statements_are_found_with_their_lines() -> None:
    statements, _ = scan("include <a.scad>\n\nuse<BOSL2/std.scad>\ncube(1);\n")
    assert statements == [
        Statement(kind="include", target="a.scad", line=1),
        Statement(kind="use", target="BOSL2/std.scad", line=3),
    ]


def test_comments_and_strings_hold_no_statements() -> None:
    source = (
        "// include <line.scad>\n"
        "/* use <block.scad>\n include <still.scad> */\n"
        'echo("include <string.scad>");\n'
        "include <real.scad>\n"
    )
    statements, _ = scan(source)
    assert statements == [Statement(kind="include", target="real.scad", line=5)]


def test_a_keyword_inside_an_identifier_is_not_one() -> None:
    statements, _ = scan("myinclude = 1; reuse <x.scad>\n")
    assert statements == []


def test_whitespace_and_line_breaks_before_the_bracket_are_allowed() -> None:
    statements, _ = scan("include\n  <spaced name.scad>\n")
    assert statements == [Statement(kind="include", target="spaced name.scad", line=1)]


def test_font_literals_are_found_and_unescaped() -> None:
    _, fonts = scan(
        'text("A", font = "Lobster Two:style=Bold");\nfont="Say \\"hi\\"";\nf = font;\n'
    )
    assert fonts == [
        FontLiteral(value="Lobster Two:style=Bold", line=1),
        FontLiteral(value='Say "hi"', line=2),
    ]


# ── resolving, as find_valid_path resolves ──────────────────────────────────────


def test_a_file_beside_the_model_resolves_first(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True)
    (model / "helper.scad").write_text("", encoding="utf-8")

    result = report(tmp_path, "include <helper.scad>\n")

    [entry] = result.includes
    assert (entry.status, entry.path, entry.library) == ("resolved", "helper.scad", None)
    assert result.unresolved == 0


def test_a_pinned_library_resolves_into_its_checkout(tmp_path: Path) -> None:
    checkout(tmp_path / "libraries", "BOSL2", COMMIT, "std.scad")

    result = report(tmp_path, "use <BOSL2/std.scad>\n", [pin("BOSL2")])

    [entry] = result.includes
    assert (entry.status, entry.path, entry.library) == ("resolved", "BOSL2/std.scad", "BOSL2")


def test_an_unpinned_curated_library_is_suggested(tmp_path: Path) -> None:
    result = report(tmp_path, "use <BOSL2/std.scad>\n")

    [entry] = result.includes
    assert entry.status == "unresolved"
    assert "the model pins no libraries" in (entry.reason or "")
    assert entry.suggestion is not None
    assert (entry.suggestion.name, entry.suggestion.source, entry.suggestion.ref) == (
        "BOSL2",
        "catalogue",
        "v2.0.761",
    )
    assert entry.suggestion.has_file is None
    assert result.unresolved == 1


def test_a_catalogue_suggestion_says_whether_a_checkout_on_the_volume_has_the_file(
    tmp_path: Path,
) -> None:
    checkout(tmp_path / "libraries", "BOSL2", COMMIT, "std.scad")
    others = {"BOSL2": [("gadget", pin("BOSL2"))]}

    result = report(
        tmp_path, "use <BOSL2/std.scad>\nuse <BOSL2/nope.scad>\n", candidates=no_candidates(others)
    )

    found, missing = result.includes
    assert found.suggestion is not None and found.suggestion.has_file is True
    assert found.suggestion.commit == COMMIT
    assert missing.suggestion is not None and missing.suggestion.has_file is False


def test_a_pin_of_the_catalogue_repository_by_another_spelling_of_its_url_counts(
    tmp_path: Path,
) -> None:
    """`.../BOSL2` and `.../BOSL2.git` are one repository (libraries.py
    `same_repository`), so that checkout answers too (#740 review)."""
    checkout(tmp_path / "libraries", "BOSL2", COMMIT, "std.scad")
    spelled = BOSL2.url.removesuffix(".git") + "/"
    others = {"BOSL2": [("gadget", pin("BOSL2", url=spelled))]}

    result = report(tmp_path, "use <BOSL2/std.scad>\n", candidates=no_candidates(others))

    [entry] = result.includes
    assert entry.suggestion is not None and entry.suggestion.has_file is True
    assert entry.suggestion.commit == COMMIT


def test_a_library_another_model_pins_from_its_own_url_is_suggested(tmp_path: Path) -> None:
    fork = "https://example.com/me/gridfinity.git"
    checkout(tmp_path / "libraries", "gridfinity", OTHER, "base.scad")
    others = {"gridfinity": [("bins", pin("gridfinity", OTHER, url=fork, ref="main"))]}

    result = report(tmp_path, "use <gridfinity/base.scad>\n", candidates=no_candidates(others))

    suggestion = result.includes[0].suggestion
    assert suggestion is not None
    assert (suggestion.source, suggestion.url, suggestion.ref, suggestion.pinned_by) == (
        "installed",
        fork,
        "main",
        "bins",
    )
    assert suggestion.has_file is True


def test_a_pinned_library_without_the_file_says_so_and_suggests_nothing(tmp_path: Path) -> None:
    checkout(tmp_path / "libraries", "BOSL2", COMMIT, "std.scad")

    result = report(tmp_path, "include <BOSL2/rounding.scad>\n", [pin("BOSL2")])

    [entry] = result.includes
    assert entry.status == "unresolved"
    assert entry.reason == "BOSL2 is pinned at v2.0.761 (aaaaaaa), which has no rounding.scad"
    assert entry.suggestion is None


def test_a_pin_whose_checkout_is_gone_is_reported_not_fetched(tmp_path: Path) -> None:
    result = report(tmp_path, "use <BOSL2/std.scad>\n", [pin("BOSL2")])

    assert result.missing_checkouts == ["BOSL2"]
    [entry] = result.includes
    assert entry.status == "unresolved"
    assert "not on this volume" in (entry.reason or "")
    assert not (tmp_path / "libraries").exists()


def test_an_absolute_path_is_unresolved(tmp_path: Path) -> None:
    [entry] = report(tmp_path, "include </etc/passwd>\n").includes
    assert entry.status == "unresolved"
    assert "absolute path" in (entry.reason or "")


# ── nothing outside the model's directory and its checkouts (review of #740) ────


def test_a_relative_escape_is_unresolved_like_an_absolute_path(tmp_path: Path) -> None:
    # A file that does exist, one level above the model's directory.
    (tmp_path / "models").mkdir()
    (tmp_path / "models" / "secret.scad").write_text("", encoding="utf-8")

    present, absent = report(
        tmp_path, "include <../secret.scad>\ninclude <../nope.scad>\n"
    ).includes

    # Whether the file exists makes no difference to the answer.
    for entry in (present, absent):
        assert (entry.status, entry.path, entry.suggestion) == ("unresolved", None, None)
        assert "outside the model's directory" in (entry.reason or "")
    assert present.reason == absent.reason


def test_a_deep_escape_is_refused_without_asking_the_filesystem(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[Path] = []
    is_file = Path.is_file

    def spy(self: Path) -> bool:
        asked.append(self)
        return is_file(self)

    monkeypatch.setattr(Path, "is_file", spy)

    [entry] = report(tmp_path, "include <parts/../../../../../../etc/passwd>\n").includes

    assert entry.status == "unresolved"
    assert "outside the model's directory" in (entry.reason or "")
    assert asked == []


def test_a_library_named_target_that_climbs_out_is_not_suggested(tmp_path: Path) -> None:
    checkout(tmp_path / "libraries", "BOSL2", COMMIT, "std.scad")
    others = {"BOSL2": [("gadget", pin("BOSL2"))]}

    [entry] = report(
        tmp_path, "use <BOSL2/../../../../etc/passwd>\n", candidates=no_candidates(others)
    ).includes

    assert entry.status == "unresolved"
    assert "outside the model's directory" in (entry.reason or "")
    assert entry.suggestion is None


def test_a_path_up_and_back_inside_the_model_still_resolves(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    (model / "parts").mkdir(parents=True)
    (model / "helper.scad").write_text("", encoding="utf-8")
    (model / "parts" / "body.scad").write_text("include <../helper.scad>\n", encoding="utf-8")

    result = report(tmp_path, "include <parts/body.scad>\n")

    assert [(e.target, e.status, e.path) for e in result.includes] == [
        ("parts/body.scad", "resolved", "parts/body.scad"),
        ("../helper.scad", "resolved", "helper.scad"),
    ]


def test_a_symlink_out_of_the_model_is_unresolved_and_not_followed(tmp_path: Path) -> None:
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "real.scad").write_text("include <more.scad>\n", encoding="utf-8")
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True)
    (model / "link.scad").symlink_to(outside / "real.scad")
    (model / "dir").symlink_to(outside)

    result = report(
        tmp_path, "include <link.scad>\ninclude <dir/real.scad>\ninclude <dir/none.scad>\n"
    )

    # Nothing from inside real.scad, and the same answer for a file that is not there.
    assert [e.status for e in result.includes] == ["unresolved"] * 3
    assert len({e.reason for e in result.includes}) == 1
    assert "outside the model's directory" in (result.includes[0].reason or "")


def test_a_symlink_out_of_a_checkout_is_not_resolved_through(tmp_path: Path) -> None:
    root = tmp_path / "libraries"
    checkout(root, "BOSL2", COMMIT, "std.scad")
    (tmp_path / "secret.scad").write_text("", encoding="utf-8")
    (root / "BOSL2" / COMMIT / "BOSL2" / "leak.scad").symlink_to(tmp_path / "secret.scad")

    [entry] = report(tmp_path, "use <BOSL2/leak.scad>\n", [pin("BOSL2")]).includes

    assert (entry.status, entry.path) == ("unresolved", None)


# ── a report is bounded (review of #740) ────────────────────────────────────────


def test_a_dense_source_is_cut_at_the_font_cap(tmp_path: Path) -> None:
    result = report(tmp_path, 'font="a";' * (MAX_FONTS * 20) + "include <helper.scad>\n")

    assert len(result.fonts) == MAX_FONTS
    assert result.truncated
    # The statements after them are still resolved.
    assert [entry.target for entry in result.includes] == ["helper.scad"]


def test_a_dense_source_is_cut_at_the_statement_cap(tmp_path: Path) -> None:
    source = "".join(f"use<lib{index}/x.scad>" for index in range(MAX_STATEMENTS * 20))

    result = report(tmp_path, source)

    assert len(result.includes) == MAX_STATEMENTS
    assert result.unresolved == MAX_STATEMENTS
    assert result.truncated


def test_the_statement_cap_counts_every_file_followed(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True)
    (model / "many.scad").write_text("include <nope.scad>\n" * MAX_STATEMENTS, encoding="utf-8")

    result = report(tmp_path, "include <many.scad>\n")

    assert len(result.includes) == MAX_STATEMENTS
    assert result.truncated


def test_suggestions_stop_at_the_name_cap_and_the_index_is_built_once(tmp_path: Path) -> None:
    built: list[int] = []

    def pin_index() -> dict[str, list[tuple[str, ModelLibrary]]]:
        built.append(1)
        return {}

    names = MAX_SUGGESTIONS + 10
    source = "".join(f"use<lib{index}/x.scad>use<lib{index}/y.scad>" for index in range(names))
    source += "use<BOSL2/std.scad>"

    result = report(tmp_path, source, candidates=Candidates(catalogue=[BOSL2], pin_index=pin_index))

    assert built == [1]
    assert len(result.includes) == names * 2 + 1
    # Past the cap, still reported unresolved, only without a suggestion.
    last = result.includes[-1]
    assert (last.target, last.status, last.suggestion) == ("BOSL2/std.scad", "unresolved", None)
    assert result.truncated


def test_the_index_is_not_built_when_nothing_needs_a_suggestion(tmp_path: Path) -> None:
    def pin_index() -> dict[str, list[tuple[str, ModelLibrary]]]:
        raise AssertionError("the index was built")

    result = report(
        tmp_path,
        "include <helper.scad>\n",
        candidates=Candidates(catalogue=[BOSL2], pin_index=pin_index),
    )

    assert result.unresolved == 1
    assert not result.truncated


def test_a_model_file_is_followed_relative_to_its_own_directory(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    (model / "parts").mkdir(parents=True)
    (model / "parts" / "body.scad").write_text(
        "include <shared.scad>\nuse <BOSL2/std.scad>\n", encoding="utf-8"
    )
    (model / "parts" / "shared.scad").write_text("", encoding="utf-8")

    result = report(tmp_path, "include <parts/body.scad>\n")

    assert [(e.file, e.target, e.status) for e in result.includes] == [
        ("model.scad", "parts/body.scad", "resolved"),
        ("parts/body.scad", "shared.scad", "resolved"),
        ("parts/body.scad", "BOSL2/std.scad", "unresolved"),
    ]
    assert result.includes[1].path == "parts/shared.scad"


def test_a_file_that_includes_itself_is_read_once(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True)
    (model / "loop.scad").write_text("include <loop.scad>\n", encoding="utf-8")

    result = report(tmp_path, "include <loop.scad>\n")

    assert len(result.includes) == 2
    assert not result.truncated


def test_following_stops_at_the_file_cap(tmp_path: Path) -> None:
    model = tmp_path / "models" / "widget"
    model.mkdir(parents=True)
    for index in range(MAX_FILES + 5):
        (model / f"f{index}.scad").write_text(f"include <f{index + 1}.scad>\n", encoding="utf-8")

    result = report(tmp_path, "include <f0.scad>\n")

    assert result.truncated


def test_a_library_file_is_not_followed(tmp_path: Path) -> None:
    root = tmp_path / "libraries"
    checkout(root, "BOSL2", COMMIT, "std.scad")
    (root / "BOSL2" / COMMIT / "BOSL2" / "std.scad").write_text(
        "include <missing-inside.scad>\n", encoding="utf-8"
    )

    result = report(tmp_path, "use <BOSL2/std.scad>\n", [pin("BOSL2")])

    assert [e.target for e in result.includes] == ["BOSL2/std.scad"]


# ── fonts ─────────────────────────────────────────────────────────────────────


def test_a_font_family_fontconfig_does_not_have_is_reported_missing(tmp_path: Path) -> None:
    fonts = {normalise_family("DejaVu Sans")}
    source = 'text("a", font="DejaVu Sans:style=Bold");\ntext("b", font="Lobster:style=Bold");\n'

    result = report(tmp_path, source, fonts=fonts)

    assert [(f.font, f.missing) for f in result.fonts] == [
        ("DejaVu Sans:style=Bold", []),
        ("Lobster:style=Bold", ["Lobster"]),
    ]
    assert result.fonts_checked


def test_without_fontconfig_fonts_are_listed_but_not_judged(tmp_path: Path) -> None:
    result = report(tmp_path, 'font = "Lobster";\n', fonts=None)

    assert [(f.families, f.missing) for f in result.fonts] == [(["Lobster"], [])]
    assert not result.fonts_checked


# ── the pin fix a missing-file diagnostic carries (#8638) ─────────────────────


@pytest.mark.parametrize(
    ("message", "target"),
    [
        ("Can't find include file 'BOSL2/std.scad'.", "BOSL2/std.scad"),
        ("Can't open library 'BOSL2/gears.scad'.", "BOSL2/gears.scad"),
        ("Parser error: syntax error", None),
    ],
)
def test_the_missing_file_is_read_from_openscads_warning(message: str, target: str | None) -> None:
    assert missing_target(message) == target


def test_the_missing_file_is_read_from_the_statement_on_its_line() -> None:
    assert statement_target("include <BOSL2/std.scad>; // a comment") == "BOSL2/std.scad"
    assert statement_target("  use < gridfinity/base.scad >") == "gridfinity/base.scad"
    assert statement_target("cube(1);") is None


def test_an_unpinned_curated_library_gets_a_pin_fix(tmp_path: Path) -> None:
    fixer = PinFixer([], candidates=no_candidates(), libraries_root=tmp_path)

    fix = fixer.fix("BOSL2/std.scad")

    assert fix is not None
    assert (fix.kind, fix.name, fix.url, fix.ref, fix.source) == (
        "pin_library",
        "BOSL2",
        BOSL2.url,
        BOSL2.ref,
        "catalogue",
    )


def test_a_pinned_library_a_sibling_file_or_no_target_gets_no_fix(tmp_path: Path) -> None:
    fixer = PinFixer([pin("BOSL2")], candidates=no_candidates(), libraries_root=tmp_path)

    assert fixer.fix("BOSL2/std.scad") is None
    assert fixer.fix("lib.scad") is None
    assert fixer.fix(None) is None


def test_a_library_no_one_provides_gets_no_fix(tmp_path: Path) -> None:
    fixer = PinFixer([], candidates=no_candidates(), libraries_root=tmp_path)

    assert fixer.fix("NopeLib/x.scad") is None


def test_the_fixer_reads_the_pin_index_once_and_only_when_needed(tmp_path: Path) -> None:
    calls: list[int] = []

    def pin_index() -> Mapping[str, Sequence[tuple[str, ModelLibrary]]]:
        calls.append(1)
        return {}

    fixer = PinFixer(
        [], candidates=Candidates(catalogue=[BOSL2], pin_index=pin_index), libraries_root=tmp_path
    )
    fixer.fix("lib.scad")
    assert calls == []
    fixer.fix("BOSL2/std.scad")
    fixer.fix("BOSL2/gears.scad")
    fixer.fix("Other/x.scad")
    assert calls == [1]
