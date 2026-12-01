"""The store behind `// file` parameters (#204): sniffing, sanitising, limits."""

from __future__ import annotations

import hashlib
import io
import struct
import zlib
from pathlib import Path
from typing import NoReturn

import pytest
from PIL import Image, PngImagePlugin

from scadbuddy.core.paths import THUMBNAIL_NAME
from scadbuddy.library.assets import (
    MAX_ASSET_BYTES,
    MAX_PNG_PIXELS,
    MAX_PNG_SIDE,
    NOT_SAMPLES,
    AssetLicence,
    AssetNotFoundError,
    AssetRejectedError,
    AssetStore,
    AssetUnavailableError,
    asset_ids_in,
    display_name,
    file_assets,
    sample_files,
    sanitise_svg,
    sniff,
    source_asset_ids,
    with_samples,
)
from scadbuddy.render.schema import CustomizerSchema, Parameter
from tests.conftest import PgPool

HEART_SVG = b"""<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">
  <path d="M10 18 L2 8 A4 4 0 0 1 10 4 A4 4 0 0 1 18 8 Z"/>
</svg>
"""


def png_bytes(
    width: int,
    height: int,
    *,
    mode: str = "RGBA",
    text: str | None = None,
    icc: bytes | None = None,
) -> bytes:
    image = Image.new(mode, (width, height))
    info = None
    if text is not None:
        info = PngImagePlugin.PngInfo()
        info.add_text("Comment", text)
    out = io.BytesIO()
    if icc is None:
        image.save(out, format="PNG", pnginfo=info)
    else:
        image.save(out, format="PNG", pnginfo=info, icc_profile=icc)
    return out.getvalue()


@pytest.fixture
def store(tmp_path: Path, pg_pool: PgPool) -> AssetStore:
    return AssetStore(tmp_path / "assets", pg_pool)


def test_an_svg_is_stored_under_the_hash_of_what_was_kept(store: AssetStore) -> None:
    meta = store.put(HEART_SVG, "heart.svg")

    stored = store.blob_path(meta).read_bytes()
    assert meta.kind == "svg"
    assert meta.name == "heart.svg"
    assert meta.id == hashlib.sha256(stored).hexdigest()
    assert meta.size == len(stored)
    assert b"<path" in stored
    assert store.get(meta.id) == meta


def test_the_same_content_is_stored_once(store: AssetStore) -> None:
    first = store.put(HEART_SVG, "a.svg")
    second = store.put(HEART_SVG, "b.svg")

    assert first.id == second.id
    # The bytes alone: the metadata is a row (#591), named by the latest upload.
    assert [p.name for p in store.root.iterdir()] == [f"{first.id}.svg"]
    assert second.name == "b.svg"
    assert store.get(first.id) == second


def test_the_svg_loses_everything_that_runs_or_fetches() -> None:
    hostile = b"""<?xml version="1.0"?>
<?xml-stylesheet href="http://evil.example/x.css"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"
  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     onload="alert(1)" width="10" height="10">
  <script>alert(1)</script>
  <style>@import url(http://evil.example/y.css);</style>
  <defs><linearGradient id="g"/></defs>
  <a xlink:href="javascript:alert(1)">
    <path id="p" d="M0 0L1 1Z" fill="url(http://evil.example/#x)" onclick="x()"/>
  </a>
  <rect width="1" height="1" fill="url(#g)"/>
  <use href="#p"/>
  <image href="http://evil.example/i.png"/>
  <foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>
  <set attributeName="href" to="http://evil.example/"/>
</svg>"""

    cleaned = sanitise_svg(hostile).decode()

    for gone in (
        "script",
        "alert",
        "onload",
        "onclick",
        "evil.example",
        "@import",
        "foreignObject",
        "<image",
        "<set",
        "DOCTYPE",
        "xml-stylesheet",
    ):
        assert gone not in cleaned, gone
    # Geometry and in-document references survive.
    assert 'd="M0 0L1 1Z"' in cleaned
    assert 'href="#p"' in cleaned
    assert 'fill="url(#g)"' in cleaned


@pytest.mark.parametrize(
    ("payload", "reason"),
    [
        (
            b'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa">]>'
            b'<svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
            "entities",
        ),
        (b'<?xml version="1.0"?><html><svg/></html>', "not an SVG"),
        (b"<svg xmlns='http://www.w3.org/2000/svg'", "not well-formed"),
    ],
)
def test_a_hostile_or_broken_svg_is_refused(store: AssetStore, payload: bytes, reason: str) -> None:
    with pytest.raises(AssetRejectedError, match=reason):
        store.put(payload, "x.svg")


@pytest.mark.parametrize(
    "payload",
    [
        b"GIF89a\x01\x00\x01\x00",
        b"\xff\xd8\xff\xe0 a jpeg",
        b"cube(10);",
        b"%PDF-1.7",
        b"",
    ],
)
def test_only_svg_and_png_content_is_accepted_whatever_the_name(
    store: AssetStore, payload: bytes
) -> None:
    with pytest.raises(AssetRejectedError, match="only SVG, PNG, STL, 3MF and OBJ"):
        store.put(payload, "looks-fine.png")


def test_the_kind_comes_from_the_content_not_the_name(store: AssetStore) -> None:
    assert store.put(HEART_SVG, "picture.png").kind == "svg"
    assert sniff(png_bytes(4, 4)) == "png"


def test_a_png_is_downscaled_to_the_long_side_cap(store: AssetStore) -> None:
    meta = store.put(png_bytes(1024, 512), "wide.png")

    assert (meta.width, meta.height) == (MAX_PNG_SIDE, MAX_PNG_SIDE // 2)
    with Image.open(store.blob_path(meta)) as image:
        assert image.size == (MAX_PNG_SIDE, MAX_PNG_SIDE // 2)


def test_a_small_png_keeps_its_size_and_loses_its_metadata(store: AssetStore) -> None:
    meta = store.put(png_bytes(96, 96, text="secret camera serial"), "star.png")

    assert (meta.width, meta.height) == (96, 96)
    assert b"secret camera serial" not in store.blob_path(meta).read_bytes()


def test_a_png_loses_its_icc_profile(store: AssetStore) -> None:
    upload = png_bytes(16, 16, icc=b"not really a profile but opaque bytes")
    assert b"iCCP" in upload

    meta = store.put(upload, "profiled.png")

    kept = store.blob_path(meta).read_bytes()
    assert b"iCCP" not in kept
    with Image.open(io.BytesIO(kept)) as image:
        assert "icc_profile" not in image.info


def test_a_palette_png_is_re_encoded_in_a_mode_surface_reads(store: AssetStore) -> None:
    meta = store.put(png_bytes(8, 8, mode="P"), "palette.png")
    with Image.open(store.blob_path(meta)) as image:
        assert image.mode == "RGBA"


def test_a_png_declaring_too_many_pixels_is_refused_before_decoding(store: AssetStore) -> None:
    with pytest.raises(AssetRejectedError, match="pixels"):
        store.put(png_bytes(6000, 5000, mode="1"), "huge.png")


def test_a_truncated_png_is_refused(store: AssetStore) -> None:
    with pytest.raises(AssetRejectedError, match="not a readable PNG"):
        store.put(png_bytes(32, 32)[:60], "cut.png")


def test_an_undecodable_png_is_refused_without_pillows_text(
    store: AssetStore, caplog: pytest.LogCaptureFixture
) -> None:
    # A PNG signature followed by text. Pillow's own text (in prod "cannot identify image
    # file <_io.BytesIO object at 0x...>") goes to the log, never to the user (#2383).
    data = b"\x89PNG\r\n\x1a\n" + b"not really a picture " * 15
    with caplog.at_level("INFO"), pytest.raises(AssetRejectedError) as refused:
        store.put(data, "bad.png")
    assert str(refused.value) == "the file is not a readable PNG; re-export it as PNG and try again"
    logged = [r for r in caplog.records if r.getMessage() == "a PNG upload could not be decoded"]
    assert len(logged) == 1
    # Pillow's own words go to the log. Not compared with a second decode's: an error
    # naming its BytesIO by address would differ between the two (#3195).
    error = getattr(logged[0], "error", None)
    assert isinstance(error, str) and error


PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _chunk(kind: bytes, data: bytes) -> bytes:
    """One PNG chunk: its length, type, data and CRC."""
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def _with_chunk(kind: bytes, data: bytes) -> bytes:
    """A 4x4 PNG Pillow wrote, with one more chunk right after its IHDR."""
    out = io.BytesIO()
    Image.new("RGB", (4, 4)).save(out, format="PNG")
    png = out.getvalue()
    end_of_ihdr = len(PNG_SIGNATURE) + len(_chunk(b"IHDR", b"\x00" * 13))
    return png[:end_of_ihdr] + _chunk(kind, data) + png[end_of_ihdr:]


def _png_header(width: int, height: int) -> bytes:
    """A PNG that declares ``width`` x ``height`` (1-bit grey) and holds no pixels."""
    ihdr = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    return PNG_SIGNATURE + _chunk(b"IHDR", ihdr) + _chunk(b"IEND", b"")


def test_a_png_with_a_text_chunk_too_large_to_read_is_refused(store: AssetStore) -> None:
    # Pillow raises ValueError for it, which was a 500.
    info = PngImagePlugin.PngInfo()
    info.add_text("comment", "x" * (PngImagePlugin.MAX_TEXT_CHUNK + 10), zip=True)
    out = io.BytesIO()
    Image.new("RGB", (4, 4)).save(out, format="PNG", pnginfo=info)
    with pytest.raises(AssetRejectedError, match="metadata too large to read"):
        store.put(out.getvalue(), "chatty.png")


def test_a_png_with_an_icc_profile_too_large_to_read_is_refused(store: AssetStore) -> None:
    profile = b"icc\x00\x00" + zlib.compress(b"\x00" * (PngImagePlugin.MAX_TEXT_CHUNK + 10))
    with pytest.raises(AssetRejectedError, match="metadata too large to read"):
        store.put(_with_chunk(b"iCCP", profile), "profiled.png")


def test_text_chunks_over_pillows_total_limit_are_metadata_too_large(
    store: AssetStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pillow's other metadata limit, on every text chunk together (MAX_TEXT_MEMORY),
    is refused as metadata too, not as an unreadable PNG. Lowered here, as the real
    limit is 64 MiB of text."""
    monkeypatch.setattr(PngImagePlugin, "MAX_TEXT_MEMORY", 64)
    with pytest.raises(AssetRejectedError, match="metadata too large to read"):
        store.put(_with_chunk(b"tEXt", b"Comment\x00" + b"x" * 200), "chatty.png")


def test_another_value_error_pillow_raises_is_an_unreadable_png(
    store: AssetStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only Pillow's chunk limit is "metadata too large": any other ValueError it
    raises while decoding is refused as an unreadable PNG."""

    def broken(*_: object, **__: object) -> NoReturn:
        raise ValueError("tile cannot extend outside image")

    out = io.BytesIO()
    Image.new("RGB", (4, 4)).save(out, format="PNG")
    monkeypatch.setattr(Image, "open", broken)
    with pytest.raises(AssetRejectedError) as refused:
        store.put(out.getvalue(), "broken.png")
    assert str(refused.value) == "the file is not a readable PNG; re-export it as PNG and try again"


def test_a_png_pillow_refuses_as_a_bomb_is_refused_as_too_large(store: AssetStore) -> None:
    # Over twice Pillow's MAX_IMAGE_PIXELS: refused at open, before the pixel check.
    with pytest.raises(AssetRejectedError) as refused:
        store.put(_png_header(20_000, 20_000), "bomb.png")
    assert str(refused.value) == (
        f"the PNG declares more than {MAX_PNG_PIXELS} pixels; at most {MAX_PNG_PIXELS}"
        " pixels are read"
    )


def test_an_oversized_upload_is_refused(store: AssetStore) -> None:
    with pytest.raises(AssetRejectedError, match="larger than"):
        store.put(b"<svg" + b" " * MAX_ASSET_BYTES, "big.svg")


def test_the_original_name_is_display_only() -> None:
    assert display_name("../../etc/passwd", "svg") == "passwd"
    assert display_name("C:\\Users\\me\\logo.svg", "svg") == "logo.svg"
    assert display_name("bad\x00name\n.png", "png") == "badname.png"
    assert display_name(None, "png") == "upload.png"
    assert display_name("", "svg") == "upload.svg"


@pytest.mark.parametrize("asset_id", ["", "../x", "A" * 64, "0" * 63, "0" * 64])
def test_an_unknown_or_malformed_id_is_not_found(store: AssetStore, asset_id: str) -> None:
    with pytest.raises(AssetNotFoundError):
        store.get(asset_id)


# ── file_assets: what a render may pass for a `file` parameter ────────────────


@pytest.fixture
def model_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "model"
    directory.mkdir()
    (directory / "model.scad").write_text('overlay = ""; // file:svg,png\n')
    return directory


def _file_schema(initial: str = "", accept: tuple[str, ...] = ("svg", "png")) -> CustomizerSchema:
    return CustomizerSchema(
        parameters=[
            Parameter(name="overlay", type="file", initial=initial, accept=list(accept)),
            Parameter(name="label", type="string", initial="hi"),
        ]
    )


def test_a_file_parameter_takes_an_uploaded_id(store: AssetStore, model_dir: Path) -> None:
    meta = store.put(HEART_SVG, "heart.svg")
    assert file_assets(_file_schema(), {"overlay": meta.id, "label": "x"}, store, model_dir) == {
        "overlay": meta
    }


def test_the_empty_value_and_the_models_own_default_need_no_upload(
    store: AssetStore, model_dir: Path
) -> None:
    schema = _file_schema(initial="sample-overlay.svg")
    assert file_assets(schema, {"overlay": ""}, store, model_dir) == {}
    assert file_assets(schema, {"overlay": "sample-overlay.svg"}, store, model_dir) == {}
    assert file_assets(schema, {}, store, model_dir) == {}


def test_a_default_that_is_an_upload_id_is_looked_up_as_a_chosen_upload(
    store: AssetStore, model_dir: Path
) -> None:
    """A template may name an upload's id as its own default: OpenSCAD reads the bare id
    when nothing stages it, so it is looked up whether ``params`` names it or not."""
    meta = store.put(HEART_SVG, "heart.svg")
    schema = _file_schema(initial=meta.id)
    assert file_assets(schema, {}, store, model_dir) == {"overlay": meta}
    assert file_assets(schema, {"overlay": meta.id}, store, model_dir) == {"overlay": meta}
    assert file_assets(schema, {"overlay": ""}, store, model_dir) == {}


@pytest.mark.parametrize("params", [{}, {"overlay": "f" * 64}])
def test_a_default_upload_id_the_store_lacks_is_unavailable(
    store: AssetStore, model_dir: Path, params: dict[str, str]
) -> None:
    with pytest.raises(AssetUnavailableError) as refused:
        file_assets(_file_schema(initial="f" * 64), params, store, model_dir)
    assert refused.value.parameter == "overlay" and refused.value.asset_id == "f" * 64


def test_a_default_upload_of_a_kind_the_parameter_does_not_accept_is_refused(
    store: AssetStore, model_dir: Path
) -> None:
    meta = store.put(HEART_SVG, "heart.svg")
    with pytest.raises(ValueError, match="accepts png, not svg"):
        file_assets(_file_schema(initial=meta.id, accept=("png",)), {}, store, model_dir)


def test_the_ids_a_templates_sources_name(tmp_path: Path) -> None:
    in_root, in_part, hidden = "a" * 64, "b" * 64, "c" * 64
    (tmp_path / "parts").mkdir()
    (tmp_path / ".renders").mkdir()
    (tmp_path / "model.scad").write_text(f'overlay = "{in_root}"; // file:svg\n')
    (tmp_path / "parts" / "roof.scad").write_text(f'// "{in_part}"\n')
    (tmp_path / ".renders" / "old.scad").write_text(f'x = "{hidden}";\n')
    (tmp_path / "notes.txt").write_text(hidden)
    assert source_asset_ids(tmp_path) == {in_root, in_part}


@pytest.mark.parametrize(
    "value",
    ["/etc/passwd", "../../secrets.svg", "other.svg", "a" * 64, 3, True],
)
def test_anything_else_is_refused(
    store: AssetStore, model_dir: Path, value: str | int | bool
) -> None:
    with pytest.raises(ValueError, match="overlay"):
        file_assets(_file_schema(), {"overlay": value}, store, model_dir)


def test_a_kind_the_parameter_does_not_accept_is_refused(
    store: AssetStore, model_dir: Path
) -> None:
    meta = store.put(HEART_SVG, "heart.svg")
    with pytest.raises(ValueError, match="accepts png, not svg"):
        file_assets(_file_schema(accept=("png",)), {"overlay": meta.id}, store, model_dir)


# ── samples: the files a template ships beside its source ─────────────────────


def _ship(model_dir: Path, *names: str) -> None:
    for name in names:
        (model_dir / name).write_bytes(HEART_SVG if name.endswith(".svg") else png_bytes(4, 4))


def test_samples_are_the_bare_named_files_of_an_accepted_kind(model_dir: Path) -> None:
    _ship(
        model_dir,
        "sample-cat.svg",
        "sample-leaf.PNG",
        "sample-rings.svg",
        "notes.txt",
        "part.stl",
        ".hidden.svg",
        "thumbnail.png",
        "_scadbuddy_solid_asset_0123456789abcdef.svg",
        "has space.svg",
    )
    (model_dir / "sub").mkdir()
    (model_dir / "sub" / "nested.svg").write_bytes(HEART_SVG)
    (model_dir / "dir.svg").mkdir()

    assert sample_files(model_dir) == [
        "part.stl",
        "sample-cat.svg",
        "sample-leaf.PNG",
        "sample-rings.svg",
    ]
    assert sample_files(model_dir, ("stl", "3mf")) == ["part.stl"]
    assert sample_files(model_dir, ("png",)) == ["sample-leaf.PNG"]
    assert sample_files(model_dir, ("svg",)) == ["sample-cat.svg", "sample-rings.svg"]


def test_a_symlink_is_never_a_sample(tmp_path: Path, model_dir: Path) -> None:
    outside = tmp_path / "secret.svg"
    outside.write_bytes(HEART_SVG)
    (model_dir / "link.svg").symlink_to(outside)
    assert sample_files(model_dir) == []


def test_a_missing_model_directory_has_no_samples(tmp_path: Path) -> None:
    assert sample_files(tmp_path / "gone") == []


def test_the_served_schema_lists_each_file_parameters_samples(model_dir: Path) -> None:
    _ship(model_dir, "sample-cat.svg", "sample-leaf.png")
    schema = CustomizerSchema(
        parameters=[
            Parameter(name="overlay", type="file", initial="", accept=["svg", "png"]),
            Parameter(name="mask", type="file", initial="", accept=["png"]),
            Parameter(name="label", type="string", initial="hi"),
        ]
    )
    served = with_samples(schema, model_dir)
    assert [p.samples for p in served.parameters] == [
        ["sample-cat.svg", "sample-leaf.png"],
        ["sample-leaf.png"],
        [],
    ]
    # The cached schema it was built from is not changed.
    assert all(p.samples == [] for p in schema.parameters)


def test_a_file_parameter_takes_a_sample_the_template_ships(
    store: AssetStore, model_dir: Path
) -> None:
    _ship(model_dir, "sample-cat.svg", "sample-leaf.png")
    assert file_assets(_file_schema(), {"overlay": "sample-cat.svg"}, store, model_dir) == {}
    assert file_assets(_file_schema(), {"overlay": "sample-leaf.png"}, store, model_dir) == {}


@pytest.mark.parametrize(
    "value",
    [
        "sample-gone.svg",  # not shipped
        "sample-leaf.png",  # shipped, but not a kind this parameter takes
        "thumbnail.png",
        "model.scad",
        "sub/nested.svg",
        "../model/sample-cat.svg",
        "_scadbuddy_solid_asset_0123456789abcdef.svg",
    ],
)
def test_only_a_listed_sample_is_taken(store: AssetStore, model_dir: Path, value: str) -> None:
    _ship(model_dir, "sample-cat.svg", "sample-leaf.png", "thumbnail.png")
    _ship(model_dir, "_scadbuddy_solid_asset_0123456789abcdef.svg")
    (model_dir / "sub").mkdir()
    (model_dir / "sub" / "nested.svg").write_bytes(HEART_SVG)
    with pytest.raises(ValueError, match="overlay"):
        file_assets(_file_schema(accept=("svg",)), {"overlay": value}, store, model_dir)


def test_the_catalogue_thumbnail_is_never_a_sample(model_dir: Path) -> None:
    # Tied to the catalogue's own constant, so a renamed cover image stays excluded.
    _ship(model_dir, THUMBNAIL_NAME, "sample-cat.svg")
    assert THUMBNAIL_NAME in NOT_SAMPLES
    assert sample_files(model_dir) == ["sample-cat.svg"]


def test_an_adopted_asset_is_stored_as_it_was_and_listed(tmp_path: Path, pg_pool: PgPool) -> None:

    source = AssetStore(tmp_path / "api", pg_pool)
    meta = source.put(HEART_SVG, "heart.svg")
    worker = AssetStore(tmp_path / "worker", pg_pool)
    worker.adopt(meta, source.blob_path(meta).read_bytes())
    assert worker.get(meta.id) == meta
    assert worker.ids() == [meta.id]
    assert worker.usage().count == 1
    assert asset_ids_in({"logo": meta.id, "n": 2}) == {meta.id}


def test_an_svg_keeps_its_view_box_and_path_count(store: AssetStore) -> None:
    """#959: what an author sizes an `import()` by, without reading the file."""
    meta = store.put(HEART_SVG, "heart.svg")
    assert (meta.view_box, meta.path_count) == ([0.0, 0.0, 20.0, 20.0], 1)
    assert store.get(meta.id) == meta
    png = store.put(png_bytes(4, 4), "dot.png")
    assert (png.view_box, png.path_count) == (None, None)


@pytest.mark.parametrize(
    ("view_box", "expected"),
    [
        ("-1.5,2 30e0 .5", [-1.5, 2.0, 30.0, 0.5]),
        ("0 0 20", None),
        ("0 0 0 20", None),
        ("0 0 nan 20", None),
        ("a b c d", None),
    ],
)
def test_a_view_box_is_four_numbers_with_a_positive_size(
    store: AssetStore, view_box: str, expected: list[float] | None
) -> None:
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view_box}"><path d="M0 0"/></svg>'
    assert store.put(svg.encode(), "a.svg").view_box == expected


def test_where_an_asset_came_from_is_kept_and_a_plain_upload_never_erases_it(
    store: AssetStore,
) -> None:
    licence = AssetLicence(spdx="CC-BY-4.0", url="https://creativecommons.org/licenses/by/4.0/")
    fetched = store.put(
        HEART_SVG, "heart.svg", source_url="https://openmoji.org/heart.svg", licence=licence
    )
    assert (fetched.source_url, fetched.licence) == ("https://openmoji.org/heart.svg", licence)
    uploaded = store.put(HEART_SVG, "heart.svg")
    assert uploaded.id == fetched.id
    assert store.get(fetched.id) == fetched
