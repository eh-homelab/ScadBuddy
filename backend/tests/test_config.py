from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from scadbuddy.core import config as config_module
from scadbuddy.core.config import (
    ACTIVITY_TIMEOUT_MARGIN,
    DEFAULT_JOB_TTL,
    Config,
    available_cpus,
    default_solid_concurrency,
    load_config,
)
from scadbuddy.core.settings import Settings
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


@pytest.fixture(autouse=True)
def _database_url(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every `Settings` needs one (#401); these tests are about the other fields."""
    monkeypatch.setenv("SCADBUDDY_DATABASE_URL", UNUSED_DATABASE_URL)
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_ADDRESS", UNUSED_TEMPORAL_ADDRESS)


@pytest.mark.parametrize("value", [None, "", "  "])
def test_settings_refuse_to_start_without_a_database_url(
    value: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Named, so the log of a pod that will not start says what to set (#401)."""
    if value is None:
        monkeypatch.delenv("SCADBUDDY_DATABASE_URL")
    else:
        monkeypatch.setenv("SCADBUDDY_DATABASE_URL", value)
    with pytest.raises(ValueError, match="SCADBUDDY_DATABASE_URL is required"):
        Settings()


@pytest.mark.parametrize(
    "variable",
    [
        "SCADBUDDY_TEMPORAL_ADDRESS",
        "SCADBUDDY_TEMPORAL_NAMESPACE",
        "SCADBUDDY_TEMPORAL_TASK_QUEUE_RENDER",
        "SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY",
    ],
)
@pytest.mark.parametrize("value", ["  ", " temporal:7233", "temporal:7233\n"])
def test_a_temporal_setting_with_whitespace_is_refused_by_name(
    variable: str, value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Whitespace-only would read as "set" (the Temporal path) with a garbage value."""
    monkeypatch.setenv(variable, value)
    with pytest.raises(ValueError, match=variable):
        Settings()


@pytest.mark.parametrize(
    "variable",
    [
        "SCADBUDDY_TEMPORAL_NAMESPACE",
        "SCADBUDDY_TEMPORAL_TASK_QUEUE_RENDER",
        "SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY",
    ],
)
def test_an_empty_temporal_namespace_or_queue_is_refused_by_name(
    variable: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(variable, "")
    with pytest.raises(ValueError, match=variable):
        Settings()


def test_prints_run_on_the_bambuddy_queue_without_search_attributes_by_default() -> None:
    """#1052: spec 2026-10-01 §4.3, §5.5; the attributes need the clusters change first."""
    settings = Settings(_env_file=None, temporal_address="temporal:7233")  # type: ignore[call-arg]
    assert settings.temporal_task_queue_bambuddy == "bambuddy"
    assert settings.temporal_search_attributes is False


@pytest.mark.parametrize("value", ["0", "-1"])
def test_a_render_concurrency_below_one_is_refused_by_name(value: str) -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_RENDER_CONCURRENCY must be at least 1"):
        load_config({"SCADBUDDY_RENDER_CONCURRENCY": value})


def test_the_default_render_concurrency_loads() -> None:
    assert load_config({}).render_concurrency >= 1


def test_a_negative_lsp_sessions_is_refused_by_name() -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_LSP_SESSIONS must be at least 0"):
        load_config({"SCADBUDDY_LSP_SESSIONS": "-1"})


def test_a_negative_realtime_sockets_is_refused_by_name() -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_REALTIME_SOCKETS must be at least 0"):
        load_config({"SCADBUDDY_REALTIME_SOCKETS": "-1"})


def test_realtime_sockets_defaults_and_loads() -> None:
    assert load_config({}).realtime_sockets == 256
    assert load_config({"SCADBUDDY_REALTIME_SOCKETS": "3"}).realtime_sockets == 3


def test_zero_lsp_sessions_loads() -> None:
    assert load_config({"SCADBUDDY_LSP_SESSIONS": "0"}).lsp_sessions == 0


@pytest.mark.parametrize("value", ["0", "-1"])
def test_a_database_pool_size_below_one_is_refused_by_name(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SCADBUDDY_DATABASE_POOL_SIZE", value)
    with pytest.raises(ValueError, match="SCADBUDDY_DATABASE_POOL_SIZE must be at least 1"):
        Settings()


@pytest.mark.parametrize("value", ["0", "-1"])
def test_a_library_max_bytes_below_one_is_refused_by_name(value: str) -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_LIBRARY_MAX_BYTES must be at least 1"):
        load_config({"SCADBUDDY_LIBRARY_MAX_BYTES": value})


def test_a_library_max_bytes_below_one_is_refused_through_settings(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path, library_max_bytes=0)
    with pytest.raises(ValueError, match="SCADBUDDY_LIBRARY_MAX_BYTES must be at least 1"):
        settings.to_config()


@pytest.mark.parametrize(
    ("cpus", "workers", "checks", "expected"),
    [
        (8, 2, 1, 3),  # the deployment today: 2 x 3 + 1 = 7 processes on 8 CPUs
        (9, 2, 1, 4),
        (2, 2, 1, 1),
        (1, 2, 1, 1),
        (3, 2, 0, 1),
        (64, 2, 1, 8),
        (4, 1, 0, 4),
        (4, 1, 1, 3),
    ],
)
def test_the_default_solid_concurrency_shares_the_cpus_the_checks_leave(
    cpus: int, workers: int, checks: int, expected: int
) -> None:
    assert default_solid_concurrency(cpus, workers, checks) == expected


def test_above_the_sequential_floor_the_derived_default_never_oversubscribes() -> None:
    for cpus in range(1, 65):
        for workers in range(1, 5):
            for checks in range(3):
                slots = default_solid_concurrency(cpus, workers, checks)
                if slots > 1:
                    assert workers * slots + checks <= cpus


@pytest.mark.parametrize(
    ("cpu_max", "limit"),
    [("200000 100000\n", 2), ("150000 100000\n", 2), ("50000 100000\n", 1)],
)
def test_available_cpus_honours_a_cgroup_v2_cpu_limit(
    cpu_max: str, limit: int, tmp_path: Path
) -> None:
    (tmp_path / "cpu.max").write_text(cpu_max, encoding="utf-8")
    uncapped = available_cpus(tmp_path / "nowhere")
    assert available_cpus(tmp_path) == min(uncapped, limit)


@pytest.mark.parametrize("controller", ["cpu", "cpu,cpuacct"])
def test_available_cpus_honours_a_cgroup_v1_cpu_limit(controller: str, tmp_path: Path) -> None:
    (tmp_path / controller).mkdir()
    (tmp_path / controller / "cpu.cfs_quota_us").write_text("100000\n", encoding="utf-8")
    (tmp_path / controller / "cpu.cfs_period_us").write_text("100000\n", encoding="utf-8")
    assert available_cpus(tmp_path) == 1


def test_available_cpus_without_a_cgroup_limit_is_the_affinity_mask(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    v2 = tmp_path / "v2"
    v2.mkdir()
    (v2 / "cpu.max").write_text("max 100000\n", encoding="utf-8")
    v1 = tmp_path / "v1"
    (v1 / "cpu").mkdir(parents=True)
    (v1 / "cpu" / "cpu.cfs_quota_us").write_text("-1\n", encoding="utf-8")

    assert available_cpus(v2) == available_cpus(v1) == available_cpus(tmp_path / "none") >= 1
    # An explicit "no limit" is silent; no readable controller at all is not. Only this
    # module's records count: another test's pool can log a warning here too (#5412).
    warnings = [
        r.getMessage()
        for r in caplog.records
        if r.levelname == "WARNING" and r.name == "scadbuddy.core.config"
    ]
    assert len(warnings) == 1
    assert "no cgroup CPU limit is readable" in warnings[0]
    assert str(tmp_path / "none") in warnings[0]


def test_an_explicit_solid_concurrency_wins_over_the_derived_one() -> None:
    config = load_config({"SCADBUDDY_SOLID_CONCURRENCY": "3"})
    assert config.solid_concurrency == 3
    assert config.solid_slots() == 3


def test_the_default_solid_concurrency_is_derived() -> None:
    config = load_config({})
    assert config.solid_concurrency == 0
    assert config.solid_slots() == default_solid_concurrency(
        available_cpus(), config.render_concurrency, config.check_concurrency
    )


def test_a_process_serving_no_editor_checks_keeps_no_cpu_back_for_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The standalone render worker (prod: 4 CPUs, 2 renders at once) gets 2 slots a
    job, not the API's (4 - 1) // 2 = 1."""
    monkeypatch.setattr(config_module, "available_cpus", lambda: 4)
    api = Config(render_concurrency=2, check_concurrency=1)
    assert api.solid_slots() == 1
    assert replace(api, serves_checks=False).solid_slots() == 2
    # A value set by hand wins either way.
    assert replace(api, serves_checks=False, solid_concurrency=3).solid_slots() == 3


def test_a_negative_solid_concurrency_is_refused_by_name(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_SOLID_CONCURRENCY must be at least 0"):
        load_config({"SCADBUDDY_SOLID_CONCURRENCY": "-1"})
    monkeypatch.setenv("SCADBUDDY_SOLID_CONCURRENCY", "5")
    assert Settings().to_config().solid_concurrency == 5


def test_the_asset_caps_and_sweep_interval_take_zero() -> None:
    config = load_config(
        {
            "SCADBUDDY_ASSET_MAX_TOTAL_BYTES": "0",
            "SCADBUDDY_ASSET_MAX_COUNT": "0",
            "SCADBUDDY_ASSET_SWEEP_INTERVAL": "0",
        }
    )
    assert config.asset_max_total_bytes == 0
    assert config.asset_max_count == 0
    assert config.asset_sweep_interval == 0


@pytest.mark.parametrize(
    "name",
    [
        "SCADBUDDY_ASSET_MAX_TOTAL_BYTES",
        "SCADBUDDY_ASSET_MAX_COUNT",
        "SCADBUDDY_ASSET_SWEEP_INTERVAL",
    ],
)
def test_a_negative_asset_setting_is_refused_by_name(name: str) -> None:
    with pytest.raises(ValueError, match=f"{name} must be at least 0"):
        load_config({name: "-1"})


def test_an_asset_sweep_grace_under_an_hour_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_ASSET_SWEEP_GRACE must be at least 3600"):
        load_config({"SCADBUDDY_ASSET_SWEEP_GRACE": "60"})
    with pytest.raises(ValueError, match="SCADBUDDY_ASSET_SWEEP_GRACE must be at least 3600"):
        Settings(data_dir=tmp_path, asset_sweep_grace=0).to_config()


def test_the_duplicate_staging_max_age_defaults_to_an_hour_and_is_read() -> None:
    assert load_config({}).duplicate_staging_max_age == 3600
    config = load_config({"SCADBUDDY_DUPLICATE_STAGING_MAX_AGE": "600"})
    assert config.duplicate_staging_max_age == 600


@pytest.mark.parametrize("value", ["0", "0.5", "-1"])
def test_a_duplicate_staging_max_age_under_one_is_refused(tmp_path: Path, value: str) -> None:
    with pytest.raises(ValueError, match="SCADBUDDY_DUPLICATE_STAGING_MAX_AGE must be at least 1"):
        load_config({"SCADBUDDY_DUPLICATE_STAGING_MAX_AGE": value})
    with pytest.raises(ValueError, match="SCADBUDDY_DUPLICATE_STAGING_MAX_AGE must be at least 1"):
        Settings(data_dir=tmp_path, duplicate_staging_max_age=float(value)).to_config()


def test_temporal_settings_reach_the_config() -> None:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        temporal_address="temporal:7233",
        render_timeout=45.0,
    )
    config = settings.to_config()
    assert config.temporal_address == "temporal:7233"
    assert config.temporal_namespace == "scadbuddy"
    assert config.temporal_task_queue_render == "render"
    assert config.activity_timeout == 45.0 + ACTIVITY_TIMEOUT_MARGIN


@pytest.mark.parametrize("value", ['abc"def', "abc def", "abc\tdef", " abc"])
def test_a_revision_with_a_quote_or_whitespace_is_refused(value: str) -> None:
    """The worker's drain puts it inside a quoted visibility query (#424)."""
    with pytest.raises(ValueError, match="SCADBUDDY_REVISION must not contain"):
        Settings(revision=value)


def test_a_commit_or_tag_revision_loads() -> None:
    assert Settings(revision="d5028c3b").revision == "d5028c3b"
    assert Settings(revision="v1.2.3-rc.1+build.7").revision == "v1.2.3-rc.1+build.7"


@pytest.mark.parametrize("value", [None, "", "  "])
def test_settings_refuse_to_start_without_a_temporal_address(
    value: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every render runs on Temporal (#546)."""
    if value is None:
        monkeypatch.delenv("SCADBUDDY_TEMPORAL_ADDRESS")
    else:
        monkeypatch.setenv("SCADBUDDY_TEMPORAL_ADDRESS", value)
    with pytest.raises(ValueError, match="SCADBUDDY_TEMPORAL_ADDRESS is required"):
        Settings()


def test_the_store_caps_reach_the_config_from_either_source(tmp_path: Path) -> None:
    env = {
        "SCADBUDDY_STORE_MAX_TOTAL_BYTES": "0",
        "SCADBUDDY_STORE_MAX_COUNT": "5",
        "SCADBUDDY_WORKER_CACHE_MAX_BYTES": "1024",
    }
    loaded = load_config(env)
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        store_max_total_bytes=0,
        store_max_count=5,
        worker_cache_max_bytes=1024,
    ).to_config()
    for config in (loaded, settings):
        assert (config.store_max_total_bytes, config.store_max_count) == (0, 5)
        assert config.worker_cache_max_bytes == 1024


def test_the_spool_and_a_private_download_cache_reach_the_config_from_either_source(
    tmp_path: Path,
) -> None:
    """#7316: the spools and the download cache can move off the data volume onto a
    node-local directory. Unset, both are as before."""
    unset = load_config({})
    assert (unset.spool_dir, unset.download_cache_private) == (None, False)
    env = {"SCADBUDDY_SPOOL_DIR": "/node/spool", "SCADBUDDY_DOWNLOAD_CACHE_PRIVATE": "true"}
    loaded = load_config(env)
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        spool_dir=Path("/node/spool"),
        download_cache_private=True,
    ).to_config()
    for config in (loaded, settings):
        assert (config.spool_dir, config.download_cache_private) == (Path("/node/spool"), True)


def test_the_blob_cache_dir_reaches_the_config_from_either_source(tmp_path: Path) -> None:
    """#7318: the API's piece cache can move off the data volume onto a node-local
    directory. Unset, it stays under the data volume's ``blobs/``."""
    assert load_config({}).blob_cache_dir is None
    loaded = load_config({"SCADBUDDY_BLOB_CACHE_DIR": "/node/blobs"})
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        blob_cache_dir=Path("/node/blobs"),
    ).to_config()
    for config in (loaded, settings):
        assert config.blob_cache_dir == Path("/node/blobs")


def test_the_temporal_ui_url_is_empty_by_default_and_seeded_by_its_variable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert Settings().temporal_ui_url is None
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_UI_URL", "")
    assert Settings().temporal_ui_url is None
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_UI_URL", "https://temporal.lan")
    assert Settings().temporal_ui_url == "https://temporal.lan"


@pytest.mark.parametrize(
    "value",
    ["javascript:alert(1)", "temporal.lan", "ftp://temporal.lan", "https://", "http:// x"],
)
def test_a_temporal_ui_url_that_is_not_http_is_refused_by_name(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It becomes a link on the Settings page, so only an http(s) URL is one."""
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_UI_URL", value)
    with pytest.raises(ValueError, match="SCADBUDDY_TEMPORAL_UI_URL"):
        Settings()


def test_a_trace_url_template_is_empty_by_default_and_needs_http_and_a_trace_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert Settings().trace_url_template is None
    monkeypatch.setenv("SCADBUDDY_TRACE_URL_TEMPLATE", "https://g.lan/t/{trace_id}")
    assert Settings().trace_url_template == "https://g.lan/t/{trace_id}"
    for value in ("javascript:{trace_id}", "https://g.lan/t"):
        monkeypatch.setenv("SCADBUDDY_TRACE_URL_TEMPLATE", value)
        with pytest.raises(ValueError, match="SCADBUDDY_TRACE_URL_TEMPLATE"):
            Settings()


def test_an_hms_search_url_template_defaults_to_a_search_and_needs_http_and_a_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9457: a link beside each HMS code; {code} or {short} is where the code goes."""
    assert Settings().hms_search_url_template == (
        "https://www.bing.com/search?q={code}+bambu+lab+hms"
    )
    for kept in ("https://wiki.lan/hms/{short}", "https://s.lan/?q={code}"):
        monkeypatch.setenv("SCADBUDDY_HMS_SEARCH_URL_TEMPLATE", kept)
        assert Settings().hms_search_url_template == kept
    monkeypatch.setenv("SCADBUDDY_HMS_SEARCH_URL_TEMPLATE", "")
    assert Settings().hms_search_url_template is None
    for value in ("javascript:{code}", "https://s.lan/?q=hms", "https://s.lan/?q={code} hms"):
        monkeypatch.setenv("SCADBUDDY_HMS_SEARCH_URL_TEMPLATE", value)
        with pytest.raises(ValueError, match="SCADBUDDY_HMS_SEARCH_URL_TEMPLATE"):
            Settings()


def test_a_job_ttl_of_0_keeps_renders_forever_but_never_sweeps_at_once(tmp_path: Path) -> None:
    """#6236: 0 turns the render prune off. A sweep's grace never drops to 0, which would
    race a write that has not recorded its reference yet."""
    kept = Config(data_dir=tmp_path, job_ttl=0)
    assert kept.sweep_grace == DEFAULT_JOB_TTL
    assert Config(data_dir=tmp_path, job_ttl=600).sweep_grace == 600
    with pytest.raises(ValueError, match="SCADBUDDY_JOB_TTL"):
        Config(data_dir=tmp_path, job_ttl=-1)
