"""Tests for the status window's pure logic.

Everything the window renders or acts on is derived by a module-level helper that
takes a RuntimeState snapshot and returns plain data; no Tk needed. That keeps
the user-facing copy locked (e.g. the cloud-camera guidance can't silently
regress to claiming a now-supported provider "can't be used"), keeps every colour
routed through the design.css mirror, and lets the new actions be verified
without a display.
"""

from __future__ import annotations

import os
import threading
from datetime import UTC
from pathlib import Path

import procuremate_agent.ui.status_window as status_window
from procuremate_agent.ui.status_window import (
    _BRAND_MARK,
    _BRAND_WORDMARK,
    _background_start_action,
    _bounded_window_height,
    _camera_overflow_text,
    _camera_rows,
    _dashboard_url,
    _dot_color,
    _footer_text,
    _hide_window,
    _log_reveal_target,
    _next_step_text,
    _pairing_refresh_action,
    _pairing_refresh_button_state,
    _request_quit,
    _reveal_command,
    _scan_button_state,
    _set_app_user_model_id,
    _setup_url,
    _status_text,
    _workspace_switch_action,
    _workspace_switch_button_state,
    resource_path,
)


def test_windows_app_id_is_a_cross_platform_noop_without_windll(monkeypatch) -> None:
    import ctypes

    monkeypatch.delattr(ctypes, "windll", raising=False)

    _set_app_user_model_id()


def test_connecting_when_cloud_error():
    kind, head, code, detail = _status_text({"cloud_error": "timeout"})
    assert kind == "connecting"
    assert code == ""
    assert "timeout" in detail


def test_storage_warning_takes_priority_over_normal_status():
    kind, head, code, detail = _status_text(
        {
            "storage_warning": "A pending frame journal was quarantined.",
            "paired": True,
            "cameras": [{"ip": "10.0.0.2"}],
        }
    )
    assert kind == "attention"
    assert "needs attention" in head
    assert code == ""
    assert "quarantined" in detail


def test_authentication_failure_is_an_operator_attention_state():
    kind, head, code, detail = _status_text(
        {"authentication_required": "Open Camera setup and link this helper again."}
    )
    assert kind == "attention"
    assert "needs attention" in head
    assert code == ""
    assert "link this helper again" in detail


def test_pairing_carries_the_claim_url():
    kind, head, url, _ = _status_text(
        {"paired": False, "pairing_url": "https://cloud.test/camera/connect?pair=ag-1"}
    )
    assert kind == "pairing"
    assert head == "Finish sign-in in your browser on this computer"
    assert url == "https://cloud.test/camera/connect?pair=ag-1"


def test_expired_setup_link_keeps_a_recovery_action_visible():
    snap = {
        "paired": False,
        "pairing_url": None,
        # Legacy wire key (desktop supervisor contract): the claim window lapsed.
        "pairing_code_expired": True,
        "pairing_refreshing": False,
    }

    kind, head, url, detail = _status_text(snap)

    assert kind == "pairing"
    assert head == "This setup link expired"
    assert url == ""
    assert "fresh setup link" in detail
    assert _pairing_refresh_button_state(snap) == (True, "Get a fresh setup link", True)


def test_newer_pairing_failure_supersedes_the_expired_message():
    snap = {
        "paired": False,
        "pairing_code_expired": True,
        "cloud_error": "Install the latest Camera Helper to continue.",
    }

    kind, head, url, detail = _status_text(snap)

    assert kind == "connecting"
    assert head == "Connecting to ProcureMate…"
    assert url == ""
    assert "latest Camera Helper" in detail
    assert status_window._pairing_panel_state(snap) == (False, False)
    assert _pairing_refresh_button_state(snap) == (False, "Get a fresh setup link", False)


def test_expired_pairing_panel_hides_the_dead_link_but_stays_mounted():
    assert status_window._pairing_panel_state(
        {"paired": False, "pairing_url": None, "pairing_code_expired": True}
    ) == (True, False)
    assert status_window._pairing_panel_state(
        {
            "paired": False,
            "pairing_url": "https://cloud.test/camera/connect?pair=live",
            "pairing_code_expired": False,
        }
    ) == (True, True)
    assert status_window._pairing_panel_state({"paired": False}) == (False, False)


def test_fresh_link_action_is_visible_only_during_unpaired_pairing():
    live = "https://cloud.test/camera/connect?pair=ag-1"
    assert _pairing_refresh_button_state(
        {"paired": False, "pairing_url": live, "pairing_refreshing": False}
    ) == (True, "Get a fresh setup link", True)
    assert _pairing_refresh_button_state(
        {"paired": False, "pairing_url": live, "pairing_refreshing": True}
    ) == (True, "Getting a fresh setup link...", False)
    assert _pairing_refresh_button_state({"paired": False}) == (
        False,
        "Get a fresh setup link",
        False,
    )
    assert _pairing_refresh_button_state({"paired": True, "pairing_url": live}) == (
        False,
        "Get a fresh setup link",
        False,
    )


def test_fresh_link_action_invokes_the_shared_callback_once():
    calls: list[bool] = []

    assert _pairing_refresh_action(lambda: calls.append(True) or True) is True
    assert calls == [True]
    assert _pairing_refresh_action(None) is False


def test_relinking_shows_fresh_link_instead_of_hiding_it_behind_warning():
    kind, head, url, detail = _status_text(
        {
            "paired": False,
            "pairing_url": "https://cloud.test/camera/connect?pair=ag-new",
            "authentication_required": "The previous account link expired.",
        }
    )
    assert kind == "pairing"
    assert head == "Finish sign-in in your browser on this computer"
    assert url == "https://cloud.test/camera/connect?pair=ag-new"
    assert "browser" in detail.lower()


def test_starting_when_unpaired_without_link():
    kind, _, url, _ = _status_text({"paired": False})
    assert kind == "starting"
    assert url == ""


def test_ready_reports_camera_count_without_network_details():
    snap = {"paired": True, "cameras": [{"ip": "192.168.1.5"}, {"ip": "192.168.1.6"}]}
    kind, head, _, detail = _status_text(snap)
    assert kind == "found"
    assert "Found 2 cameras" in head
    assert "check the live view" in detail
    assert "192.168.1.5" not in detail and "192.168.1.6" not in detail


def test_ready_singular_camera():
    kind, head, _, _ = _status_text({"paired": True, "cameras": [{"ip": "10.0.0.2"}]})
    assert kind == "found"
    assert "Found 1 camera." in head  # singular, no trailing 's'


# ----- what each connected camera is actually doing (#614) -----


def _connected(ip: str, watch_state: str | None) -> dict[str, object]:
    return {"ip": ip, "connected": True, "watch_state": watch_state}


def test_a_connected_camera_with_no_stream_is_not_a_calm_green_found():
    """The #614 window: green dot, "Found 1 camera.", "Connected" — while the
    stream had failed for ten hours and the cloud said nothing was watched."""
    kind, head, _, detail = _status_text(
        {"paired": True, "cameras": [_connected("192.168.86.250", "no_stream")]}
    )
    assert kind == "attention"
    assert head == "1 camera needs attention"
    assert "isn't sending video" in detail and "login" in detail
    assert "192.168.86.250" not in head and "192.168.86.250" not in detail


def test_watching_headline_counts_watching_cameras_out_of_all_found():
    kind, head, _, detail = _status_text(
        {
            "paired": True,
            "cameras": [
                _connected("10.0.0.1", "watching"),
                _connected("10.0.0.2", "watching"),
                {"ip": "10.0.0.3", "needs_credentials": True},
            ],
        }
    )
    assert kind == "found"
    assert head == "Watching 2 of 3 cameras"
    assert detail == "Open camera setup to set up the other camera."


def test_watching_headline_is_singular_aware():
    kind, head, _, detail = _status_text(
        {"paired": True, "cameras": [_connected("10.0.0.1", "watching")]}
    )
    assert kind == "found"
    assert head == "Watching 1 of 1 camera"
    assert detail.startswith("Every camera is sending video.")


def test_watching_detail_names_the_camera_that_still_needs_attention():
    _, head, _, detail = _status_text(
        {
            "paired": True,
            "cameras": [_connected("10.0.0.1", "watching"), _connected("10.0.0.2", "no_area")],
        }
    )
    assert head == "Watching 1 of 2 cameras"
    assert detail.startswith("1 camera needs attention. ")
    assert "Choose what the camera should watch" in detail


def test_attention_detail_names_the_most_useful_next_step_first():
    # A failing stream is a fault; a missing area is a setup step; another
    # helper owning the camera is usually fine. Rank them that way.
    _, head, _, detail = _status_text(
        {
            "paired": True,
            "cameras": [
                _connected("10.0.0.1", "not_enabled"),
                _connected("10.0.0.2", "no_area"),
                _connected("10.0.0.3", "no_stream"),
            ],
        }
    )
    assert head == "3 cameras need attention"
    assert detail.startswith("The camera isn't sending video.")

    _, _, _, detail = _status_text(
        {
            "paired": True,
            "cameras": [
                _connected("10.0.0.1", "not_enabled"),
                _connected("10.0.0.2", "no_area"),
            ],
        }
    )
    assert detail.startswith("Choose what the camera should watch")

    _, _, _, detail = _status_text(
        {"paired": True, "cameras": [_connected("10.0.0.1", "not_enabled")]}
    )
    assert "workspace camera allowance" in detail
    assert "another Camera Helper" not in detail


def test_a_connected_camera_without_a_verdict_yet_is_starting_not_failing():
    # Every helper start passes through this for a few seconds; a red "needs
    # attention" flash on each launch would teach people to ignore red.
    for state in (None, "starting"):
        kind, head, _, detail = _status_text(
            {"paired": True, "cameras": [_connected("10.0.0.1", state)]}
        )
        assert kind == "starting", state
        assert head == "Starting to watch 1 camera…"
        assert "first video" in detail


def test_the_next_step_stops_asking_for_a_login_once_a_camera_is_watching():
    assert _next_step_text("found") == (
        "Enter the camera login, check the view, and choose a room."
    )
    assert _next_step_text("found", watching=True) == (
        "You can minimize this window. Monitoring continues in the background."
    )


def test_footer_claims_monitoring_only_while_a_camera_is_watching():
    assert _footer_text({}, "0.2.0") == "Nothing is being watched right now  ·  v0.2.0"
    assert _footer_text({"cameras": [_connected("10.0.0.1", "no_stream")]}, "0.2.0") == (
        "Nothing is being watched right now  ·  v0.2.0"
    )
    assert _footer_text(
        {"cameras": [_connected("10.0.0.1", "no_stream"), _connected("10.0.0.2", "watching")]},
        "0.2.0",
    ) == ("Monitoring continues when minimized  ·  v0.2.0")


def test_camera_attention_state_still_surfaces_on_a_background_start():
    failing = {"paired": True, "cameras": [_connected("10.0.0.1", "no_stream")]}
    assert _background_start_action(failing) == "show"
    healthy = {"paired": True, "cameras": [_connected("10.0.0.1", "watching")]}
    assert _background_start_action(healthy) == "minimize"


def test_scanning_when_paired_and_scanning():
    kind, _, _, _ = _status_text({"paired": True, "cameras": [], "scanning": True})
    assert kind == "scanning"


def test_empty_guidance_is_accurate_about_cloud_cameras():
    kind, head, _, detail = _status_text({"paired": True, "cameras": [], "scanning": False})
    assert kind == "empty"
    # Nest is now a supported provider — the empty-state must NOT claim it can't be
    # used. It should steer cloud-only cameras toward a local bridge instead.
    assert "Nest" not in detail
    assert "ONVIF" in detail and "bridge" in detail


def test_window_close_hides_without_requesting_shutdown():
    stop_event = threading.Event()
    calls: list[str] = []

    _hide_window(stop_event, lambda: calls.append("iconify"))

    assert not stop_event.is_set()
    assert calls == ["iconify"]


def test_background_start_minimizes_a_linked_healthy_helper():
    assert _background_start_action({"paired": True, "scanning": True}) == "minimize"
    assert _background_start_action({"paired": True, "cameras": [{"ip": "10.0.0.2"}]}) == "minimize"


def test_background_start_keeps_pairing_and_attention_visible():
    assert (
        _background_start_action(
            {"paired": False, "pairing_url": "https://cloud.test/camera/connect?pair=ag-1"}
        )
        == "show"
    )
    assert (
        _background_start_action({"paired": True, "monitoring_fault": "Monitoring stopped."})
        == "show"
    )
    assert (
        _background_start_action(
            {"paired": True, "cloud_error": "ProcureMate is temporarily unavailable."}
        )
        == "show"
    )


def test_background_start_waits_for_the_worker_to_load_saved_identity():
    assert _background_start_action({"paired": False}) == "wait"


def test_explicit_quit_requests_shared_shutdown_before_destroying():
    calls: list[str] = []

    class _StopEvent(threading.Event):
        def set(self) -> None:
            calls.append("stop")
            super().set()

    stop_event = _StopEvent()
    _request_quit(stop_event, lambda: calls.append("destroy"))

    assert stop_event.is_set()
    assert calls == ["stop", "destroy"]


def test_found_state_gives_one_plain_language_next_step():
    assert _next_step_text("found") == (
        "Enter the camera login, check the view, and choose a room."
    )


def test_storage_warning_gives_operator_action_instead_of_retry_claim():
    kind, _, _, _ = _status_text({"storage_warning": "Review the local journal."})
    assert kind == "attention"
    assert _next_step_text(kind) == "Open camera setup to review this warning."


def test_dynamic_copy_grows_window_without_exceeding_visible_screen():
    assert _bounded_window_height(720, 900) == 720
    assert _bounded_window_height(1200, 800) == 720


# ----- colour: every dot comes from the design.css mirror -----


def test_tokens_mirror_the_web_palette() -> None:
    """The helper cannot import design.css, so the mirror must be exact."""
    from procuremate_agent.ui.status_window import _TOKENS

    assert _TOKENS["ink"] == "#222222"
    assert _TOKENS["ink_2"] == "#717171"
    assert _TOKENS["ink_3"] == "#9b9b9b"
    assert _TOKENS["navy"] == "#00143f"
    assert _TOKENS["aqua_soft"] == "#eafeff"
    assert _TOKENS["aqua_deep"] == "#0b7d83"
    assert _TOKENS["bg"] == "#ffffff"
    assert _TOKENS["surface"] == "#f7f7f7"
    assert _TOKENS["line"] == "#dddddd"
    assert _TOKENS["line_soft"] == "#ededed"
    assert _TOKENS["pos"] == "#008a05"
    assert _TOKENS["warn"] == "#a8650a"
    assert _TOKENS["err"] == "#c13515"


def test_every_status_dot_colour_is_a_token() -> None:
    """The dots used to hardcode #C87516/#0B7D83/#9B9B9B — one of which matched
    no token at all. Every kind _status_text can return must resolve to a token
    value, and the unknown-kind fallback must too."""
    from procuremate_agent.ui.status_window import _TOKENS

    palette = set(_TOKENS.values())
    kinds = (
        "starting",
        "connecting",
        "pairing",
        "scanning",
        "found",
        "empty",
        "attention",
    )
    for kind in kinds:
        assert _dot_color(kind) in palette, kind
    assert _dot_color("something-new") == _TOKENS["ink_3"]


def test_dot_colour_semantics_match_the_pill_vocabulary() -> None:
    from procuremate_agent.ui.status_window import _TOKENS

    assert _dot_color("found") == _TOKENS["pos"]
    assert _dot_color("attention") == _TOKENS["err"]
    assert _dot_color("empty") == _TOKENS["warn"]
    assert _dot_color("scanning") == _TOKENS["aqua_deep"]


# ----- discovered cameras: which ones, not just how many -----


def test_camera_rows_name_each_camera_with_address_and_state() -> None:
    rows = _camera_rows(
        {
            "cameras": [
                {
                    "brand": "Axis",
                    "model": "M3045-V",
                    "ip": "192.168.1.5",
                    "connected": True,
                    "watch_state": "watching",
                },
                {"brand": "Hikvision", "ip": "192.168.1.6", "needs_credentials": True},
                {"ip": "192.168.1.7"},
            ]
        }
    )
    assert rows == (
        ("Axis M3045-V", "192.168.1.5  ·  Watching"),
        ("Hikvision", "192.168.1.6  ·  Needs camera sign-in"),
        ("Camera", "192.168.1.7  ·  Ready to set up"),
    )


def test_camera_rows_say_what_the_worker_is_doing_never_connected() -> None:
    """A row used to read "Connected" from a saved login plus a discovery hit,
    which is not the claim the cloud makes ("a worker decoded a frame")."""
    rows = _camera_rows(
        {
            "cameras": [
                _connected("10.0.0.1", "no_stream"),
                _connected("10.0.0.2", "no_area"),
                _connected("10.0.0.3", "not_enabled"),
                _connected("10.0.0.4", "starting"),
            ]
        }
    )
    assert [meta for _name, meta in rows] == [
        "10.0.0.1  ·  No stream — check camera login",
        "10.0.0.2  ·  Not watching — no area chosen",
        "10.0.0.3  ·  Monitoring not enabled",
        "10.0.0.4  ·  Starting…",
    ]
    assert all("Connected" not in meta for _name, meta in rows)


def test_camera_rows_treat_a_connected_camera_without_a_verdict_as_starting() -> None:
    rows = _camera_rows({"cameras": [{"ip": "10.0.0.1", "connected": True}]})
    assert rows == (("Camera", "10.0.0.1  ·  Starting…"),)


def test_camera_rows_are_capped_and_the_remainder_is_counted() -> None:
    snap = {"cameras": [{"ip": f"10.0.0.{n}"} for n in range(7)]}
    assert len(_camera_rows(snap)) == 4
    assert _camera_overflow_text(snap) == "+3 more found on this network"


def test_no_camera_list_and_no_overflow_when_nothing_is_discovered() -> None:
    assert _camera_rows({"paired": True, "cameras": []}) == ()
    assert _camera_overflow_text({"paired": True, "cameras": []}) == ""
    assert _camera_overflow_text({"cameras": [{"ip": "10.0.0.1"}]}) == ""


def test_camera_rows_tolerate_a_missing_cameras_key() -> None:
    assert _camera_rows({}) == ()


# ----- scan now -----


def test_scan_is_offered_only_once_a_paired_cycle_loop_exists() -> None:
    assert _scan_button_state({"paired": False}) == ("Scan for cameras now", False)
    assert _scan_button_state({"paired": True, "scanning": False}) == (
        "Scan for cameras now",
        True,
    )


def test_scan_button_reports_an_in_flight_scan_instead_of_re_arming() -> None:
    assert _scan_button_state({"paired": True, "scanning": True}) == ("Scanning…", False)
    # Optimistic state between the click and the worker flipping `scanning`.
    assert _scan_button_state({"paired": True, "scanning": False}, pending=True) == (
        "Scanning…",
        False,
    )


def test_workspace_switch_is_offered_only_for_a_linked_helper() -> None:
    assert _workspace_switch_button_state({"paired": False}) == (False, False)
    assert _workspace_switch_button_state({"paired": True}) == (True, True)
    assert _workspace_switch_button_state({"paired": True}, pending=True) == (True, False)


def test_workspace_switch_invokes_the_preserving_rotation_callback() -> None:
    calls: list[bool] = []

    assert _workspace_switch_action(lambda: calls.append(True) or True) is True
    assert calls == [True]
    assert _workspace_switch_action(None) is False


# ----- open dashboard / open setup -----


def test_dashboard_and_setup_are_different_destinations() -> None:
    assert _dashboard_url("https://www.procuremateai.com") == (
        "https://www.procuremateai.com/dashboard"
    )
    assert _setup_url("https://www.procuremateai.com") == ("http://127.0.0.1:47615/setup")
    # A trailing slash must not produce a double slash.
    assert _dashboard_url("https://www.procuremateai.com/") == (
        "https://www.procuremateai.com/dashboard"
    )


# ----- view logs -----


def test_reveal_command_selects_the_file_per_platform() -> None:
    target = Path("/data/logs/camera-helper.log")
    assert _reveal_command("win32", target, is_file=True) == [
        "explorer",
        f"/select,{target}",
    ]
    assert _reveal_command("darwin", target, is_file=True) == ["open", "-R", str(target)]
    # Linux has no portable "reveal"; open the containing folder instead.
    assert _reveal_command("linux", target, is_file=True) == ["xdg-open", str(target.parent)]


def test_reveal_command_opens_the_folder_when_there_is_no_file_yet() -> None:
    folder = Path("/data/logs")
    assert _reveal_command("win32", folder, is_file=False) == ["explorer", str(folder)]
    assert _reveal_command("darwin", folder, is_file=False) == ["open", str(folder)]
    assert _reveal_command("linux", folder, is_file=False) == ["xdg-open", str(folder)]


def test_reveal_command_never_goes_through_a_shell() -> None:
    """argv is a list with no shell metacharacter interpolation."""
    argv = _reveal_command("win32", Path("/tmp/a b/c.log"), is_file=True)
    assert isinstance(argv, list) and all(isinstance(part, str) for part in argv)


def test_log_reveal_target_prefers_the_file_then_the_folder_then_nothing(tmp_path) -> None:
    logs = tmp_path / "logs"
    missing = logs / "camera-helper.log"
    assert _log_reveal_target(missing) is None

    logs.mkdir()
    assert _log_reveal_target(missing) == (logs, False)

    missing.write_text("hello", encoding="utf-8")
    assert _log_reveal_target(missing) == (missing, True)


# ----- branding -----


def test_brand_assets_ship_in_the_source_tree() -> None:
    """A packaging miss degrades to the drawn mark, so nothing here can crash —
    which also means a missing asset would be silent. Pin it instead."""
    for rel in (_BRAND_WORDMARK, _BRAND_MARK):
        path = resource_path(rel)
        assert os.path.exists(path), path
        assert os.path.getsize(path) > 0


def test_resource_path_finds_assets_outside_the_windows_installer_folder() -> None:
    """resource_path used to hardcode installer/windows, so a macOS or Linux
    source run could never load any asset."""
    wordmark = resource_path(_BRAND_WORDMARK)
    assert os.path.exists(wordmark)
    assert "windows" not in Path(wordmark).parts
    # The Windows app icon still resolves, from its own folder.
    assert os.path.exists(resource_path("procuremate.ico"))


def test_unknown_resource_returns_a_path_instead_of_raising() -> None:
    missing = resource_path("no-such-asset.png")
    assert isinstance(missing, str)
    assert not os.path.exists(missing)


# ----- shared journey contract -----


def test_journey_from_snapshot_uses_the_shared_contract() -> None:
    from procuremate_agent.ui.status_window import _journey_from_snapshot

    journey = _journey_from_snapshot({"paired": True, "cameras": [{"key": "a"}], "scanning": False})

    assert journey.active_step == 3
    assert [s.state for s in journey.steps] == ["done", "done", "active"]


def test_unpaired_snapshot_sits_on_step_one() -> None:
    from procuremate_agent.ui.status_window import _journey_from_snapshot

    journey = _journey_from_snapshot({"paired": False, "cameras": [], "scanning": True})

    assert journey.active_step == 1


def test_pairing_after_a_revoke_says_what_happened_instead_of_almost_there():
    from datetime import datetime, timedelta

    at = (datetime.now(UTC) - timedelta(minutes=12)).isoformat()
    claim_url = "https://cloud.test/camera/connect?pair=ag-new"
    kind, head, url, detail = _status_text(
        {
            "paired": False,
            "pairing_url": claim_url,
            "relink_note": {"reason": "cloud_rejected", "at": at, "previous_agent_id": "ag-old"},
        }
    )
    assert kind == "pairing"
    assert url == claim_url
    assert "stopped trusting this helper" in head
    assert head != "Finish sign-in in your browser on this computer"
    assert "12 minutes ago" in detail
    assert "still on this computer" in detail
    assert "setup link" in detail


def test_pairing_after_a_workspace_switch_is_not_an_alarm():
    from datetime import datetime

    kind, head, _, detail = _status_text(
        {
            "paired": False,
            "pairing_url": "https://cloud.test/camera/connect?pair=ag-new",
            "relink_note": {"reason": "workspace_switch", "at": datetime.now(UTC).isoformat()},
        }
    )
    assert kind == "pairing"
    assert head == "Link this helper to its new workspace"
    assert "stopped trusting" not in detail


def test_a_malformed_relink_note_falls_back_to_first_link_copy():
    claim_url = "https://cloud.test/camera/connect?pair=ag-new"
    _, head, url, _ = _status_text(
        {"paired": False, "pairing_url": claim_url, "relink_note": {"reason": "???", "at": 5}}
    )
    assert head == "Finish sign-in in your browser on this computer"
    assert url == claim_url
