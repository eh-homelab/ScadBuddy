"""What a source writes into an activity row's detail (#9488, #9490)."""

from __future__ import annotations

from scadbuddy.activity.detail import SUMMARY_CHARS, request_refs, summary_line


def test_a_summary_is_the_first_line_cut_to_its_length() -> None:
    assert summary_line(None) is None
    assert summary_line("  \n \n") is None
    assert summary_line("\n  why it failed  \nmore") == "why it failed"
    long = summary_line("x" * (SUMMARY_CHARS + 10))
    assert long is not None and len(long) == SUMMARY_CHARS and long.endswith("…")


def test_refs_are_only_the_requests_top_level_ids() -> None:
    assert request_refs(None) == {}
    assert request_refs(
        {
            "order_id": "o1",
            "archive_id": 7,
            "flag_id": False,
            "empty_id": "",
            "long_id": "a" * 129,
            "list_id": [1],
            "token": "secret",
        }
    ) == {"order_id": "o1", "archive_id": 7}
