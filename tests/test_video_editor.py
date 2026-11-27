"""Cut validation and MP4 export, including review bugs 1 and 2.

Bug 1: a kept range shorter than one frame produced an MP4 with no video stream.
Bug 2: a cut to the container end failed when the audio outlasted the video.
"""

import argparse
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from media import TIMEBASE as S, frame_ticks
from video_editor import kept_ranges, parse_cuts, render, timestamp

FRAME = frame_ticks({"avg_frame_rate": "30/1"})
EDITOR = Path(__file__).resolve().parents[1] / "src" / "video_editor.py"


def test_timestamp_reads_seconds_and_clock_formats():
    assert timestamp("12.5") == 12_500_000
    assert timestamp("01:02") == 62 * S
    assert timestamp("1:00:00.000001") == 3600 * S + 1
    for bad in ("", "5.", "1:60", "-1", "1:2:3:4", "1.0000001", "١٢"):
        with pytest.raises(argparse.ArgumentTypeError):
            timestamp(bad)


def test_frame_ticks_rounds_up_and_falls_back():
    assert FRAME == 33_334
    assert frame_ticks({"avg_frame_rate": "30000/1001"}) == 33_367
    assert frame_ticks({"avg_frame_rate": "0/0", "r_frame_rate": "25/1"}) == 40_000
    assert frame_ticks({}) == 1


def test_parse_cuts_accepts_only_integer_pairs():
    assert parse_cuts([[0, 1]]) == [[0, 1]]
    for bad in (None, {}, [[0]], [[0, 1, 2]], [[0, "1"]], [[True, 2]], [[0.5, 1]]):
        with pytest.raises(ValueError):
            parse_cuts(bad)


def test_kept_ranges_merges_overlapping_cuts():
    cuts = [[3 * S, 4 * S], [1 * S, 2 * S], [1_500_000, 3_500_000]]
    assert kept_ranges(cuts, 6 * S, 6 * S, FRAME) == [(0, 1 * S), (4 * S, 6 * S)]


def test_kept_ranges_drops_sub_frame_gap_between_cuts():  # Bug 1
    cuts = [[1 * S, 2 * S], [2_010_000, 3 * S]]
    assert kept_ranges(cuts, 6 * S, 6 * S, FRAME) == [(0, 1 * S), (3 * S, 6 * S)]


def test_kept_ranges_treats_a_sub_frame_remainder_as_nothing_left():  # Bug 1
    with pytest.raises(ValueError, match="entire video"):
        kept_ranges([[0, 5_990_000]], 6 * S, 6 * S, FRAME)


def test_kept_ranges_keeps_a_one_frame_remainder():
    assert kept_ranges([[0, 6 * S - FRAME]], 6 * S, 6 * S, FRAME) == [(6 * S - FRAME, 6 * S)]


def test_cut_may_reach_container_end_but_output_stops_with_video():  # Bug 2
    assert kept_ranges([[5 * S, 6_500_000]], 6 * S, 6_500_000, FRAME) == [(0, 5 * S)]
    assert kept_ranges([[6_200_000, 6_500_000]], 6 * S, 6_500_000, FRAME) == [(0, 6 * S)]


def test_cut_past_container_end_is_rejected():
    with pytest.raises(ValueError, match="outside the video"):
        kept_ranges([[5 * S, 6_600_000]], 6 * S, 6_500_000, FRAME)


def test_render_matches_spike_a(make_video, streams, tmp_path):
    output = tmp_path / "out.mp4"
    render(make_video("plain.mp4", 6, 6), [[2 * S, 3_500_000], [4_200_000, 5 * S]], output)
    result = streams(output)
    assert result["video"][1] == 111
    assert result["video"][0] == pytest.approx(3.7, abs=1 / 30)
    assert result["audio"][0] == pytest.approx(3.7, abs=1 / 30)
    assert [path.name for path in tmp_path.iterdir()] == ["out.mp4"]  # Temp folder removed.


def test_render_cut_to_container_end_with_longer_audio(make_video, streams, tmp_path):  # Bug 2
    output = tmp_path / "out.mp4"
    render(make_video("long_audio.mp4", 6, 6.5), [[5 * S, 6_500_000]], output)
    result = streams(output)
    assert result["video"][1] == 150
    assert result["audio"][0] == pytest.approx(5.0, abs=1 / 30)


def test_render_drops_sub_frame_gap(make_video, streams, tmp_path):  # Bug 1
    output = tmp_path / "out.mp4"
    render(make_video("plain.mp4", 6, 6), [[1 * S, 2 * S], [2_010_000, 3 * S]], output)
    result = streams(output)
    assert result["video"][1] == 120
    assert result["audio"][0] == pytest.approx(4.0, abs=1 / 30)


def test_render_refuses_cuts_that_leave_no_frame(make_video, tmp_path):  # Bug 1
    with pytest.raises(ValueError, match="entire video"):
        render(make_video("long_audio.mp4", 6, 6.5), [[0, 5_990_000]], tmp_path / "out.mp4")
    assert not any(tmp_path.iterdir())


def test_render_never_overwrites(make_video, tmp_path):
    output = tmp_path / "out.mp4"
    output.write_bytes(b"keep")
    with pytest.raises(FileExistsError):
        render(make_video("plain.mp4", 6, 6), [], output)
    assert output.read_bytes() == b"keep"


def test_cli_new_and_export_with_korean_paths(make_video, streams, tmp_path):
    source = tmp_path / "원본 영상.mp4"
    shutil.copy(make_video("long_audio.mp4", 6, 6.5), source)
    project, output = tmp_path / "편집.vedit", tmp_path / "완료 영상.mp4"
    for command in (["new", source, project, "--cut", "00:05-6.5"], ["export", project, output]):
        subprocess.run([sys.executable, EDITOR, *map(str, command)], check=True,
                       capture_output=True)
    assert streams(output)["video"][1] == 150
