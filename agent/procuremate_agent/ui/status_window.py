"""Native status window for the Camera Helper.

The standalone agent is otherwise a headless background process — double-clicking
the exe showed nothing in the taskbar and popped no window, only a Task Manager
entry. This Tk window gives that standalone helper a real desktop-application
presence: an icon in the taskbar and a visible window that shows live status
(pairing link, cameras found, connection state) and the actions a person can
actually take from here. Tk must own the main thread, so the agent's
discovery/pairing loop runs on a background thread (see ``main.py``).

Everything here is best-effort and never raises into the caller: if Tk is
unavailable for any reason, ``run_status_window`` falls back to simply blocking
so the background agent thread keeps running.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import webbrowser
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from procuremate_agent.relink_note import RelinkNote, relink_copy
from procuremate_agent.ui.journey import SetupJourney, derive_setup_step
from procuremate_agent.util.logging import get_logger, log_file_path

logger = get_logger("agent.ui.status")

#: Mirror of the web app's palette. SOURCE OF TRUTH:
#: apps/web/app/(app)/design.css -- tkinter cannot read CSS, so these hex values
#: are copied by hand. If design.css changes, change these and the test that
#: pins them (test_status_window.test_tokens_mirror_the_web_palette).
#: Every colour drawn by this window comes from here; nothing below may inline a
#: hex literal (that drift is how the status dots ended up a shade of orange
#: that exists nowhere in the product).
_TOKENS = {
    "ink": "#222222",  # --pm-ink
    "ink_2": "#717171",  # --pm-ink-2
    "ink_3": "#9b9b9b",  # --pm-ink-3
    "navy": "#00143f",  # --pm-navy (the wordmark's own colour)
    "aqua_soft": "#eafeff",  # --pm-aqua-soft
    "aqua_deep": "#0b7d83",  # --pm-aqua-deep
    "bg": "#ffffff",  # --pm-bg
    "surface": "#f7f7f7",  # --pm-surface
    "line": "#dddddd",  # --pm-line
    "line_soft": "#ededed",  # --pm-line-soft
    "pos": "#008a05",  # --pm-pos
    "warn": "#a8650a",  # --pm-warn
    "err": "#c13515",  # --pm-err
}

#: Status-dot colour per ``_status_text`` kind. Keyed by the same vocabulary the
#: headline uses so the signal and the words can never disagree.
_DOT_TOKENS = {
    "starting": "ink_3",
    "connecting": "warn",
    "pairing": "aqua_deep",
    "scanning": "aqua_deep",
    "found": "pos",
    "empty": "warn",
    "attention": "err",
}

#: Bundled brand assets (see ``resource_path``). Downscaled once from
#: apps/web/public/brand/{wordmark-navy,icon-aqua}.png — Tk can only
#: nearest-neighbour ``subsample``, which mangles a 4000px logo at runtime.
_BRAND_WORDMARK = os.path.join("brand", "pm-wordmark.png")
_BRAND_MARK = os.path.join("brand", "pm-mark.png")

#: How many discovered cameras to list before collapsing into "+N more".
_CAMERA_LIST_LIMIT = 4

#: Row label per watch state (inference/watch_state.py) for a CONNECTED camera.
#: "Connected" is not in this table on purpose: it was local state — a saved
#: login plus a discovery hit — printed while the cloud said nothing was being
#: watched (#614). Cameras that are not connected keep their setup labels.
_WATCH_LABELS = {
    "watching": "Watching",
    "no_stream": "No stream — check camera login",
    "no_area": "Not watching — no area chosen",
    "not_enabled": "Monitoring not enabled",
    "starting": "Starting…",
}

#: Watch states that need a person, ranked by how useful the fix is: a failing
#: stream is a fault, a missing area is a setup step, and a camera not enabled
#: here needs its workspace settings checked. The detail names the top one.
_ATTENTION_STATES = ("no_stream", "no_area", "not_enabled")
_ATTENTION_DETAILS = {
    "no_stream": (
        "The camera isn't sending video. Open camera setup to check its login and that it's online."
    ),
    "no_area": (
        "Choose what the camera should watch on ProcureMate's Cameras page to start monitoring."
    ),
    "not_enabled": (
        "This camera is not enabled for monitoring here. Check its status, room "
        "and workspace camera allowance on ProcureMate's Cameras page."
    ),
}


def _hide_window(
    stop_event: threading.Event,
    hide_window: Callable[[], None],
) -> None:
    """Hide/minimize without stopping monitoring."""
    if not stop_event.is_set():
        hide_window()


def _request_quit(
    stop_event: threading.Event,
    close_window: Callable[[], None],
) -> None:
    """Request application shutdown, then close the native window."""

    stop_event.set()
    close_window()


#: Source-checkout locations a bundled resource may live in. Frozen builds flatten
#: everything under ``sys._MEIPASS``; from source the icon still lives beside the
#: Windows installer while shared art lives in ``installer/brand``.
_SOURCE_ASSET_ROOTS = (
    ("installer",),
    ("installer", "windows"),
    ("installer", "macos"),
    ("installer", "linux"),
)


def resource_path(rel: str) -> str:
    """Absolute path to a bundled resource, working both frozen and from source.

    PyInstaller unpacks data files under ``sys._MEIPASS``. From a source checkout
    the file is searched for under each of ``_SOURCE_ASSET_ROOTS`` — this used to
    hardcode ``installer/windows``, so a macOS/Linux developer run could never
    find any asset at all.
    """
    base = getattr(sys, "_MEIPASS", None)
    if base:
        return os.path.join(base, rel)
    here = os.path.dirname(os.path.abspath(__file__))
    agent_root = os.path.normpath(os.path.join(here, "..", ".."))
    candidates = [
        os.path.normpath(os.path.join(agent_root, *root, rel)) for root in _SOURCE_ASSET_ROOTS
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    return candidates[0]


def _set_app_user_model_id() -> None:
    """Give Windows an explicit AppUserModelID so the taskbar shows our own icon
    and groups the window under the Camera Helper, not under python.exe."""
    try:
        import ctypes

        # ``ctypes.windll`` exists only on Windows. Resolve it dynamically so the
        # module stays importable and strictly type-checkable on Linux CI and macOS.
        windll = getattr(ctypes, "windll", None)
        shell32 = getattr(windll, "shell32", None)
        set_app_id = getattr(shell32, "SetCurrentProcessExplicitAppUserModelID", None)
        if set_app_id is not None:
            set_app_id("ProcureMate.CameraHelper")
    except Exception:  # noqa: BLE001 — non-Windows or no shell32; purely cosmetic
        pass


def _relink_note(snap: dict[str, Any]) -> RelinkNote | None:
    """The persisted "why am I unlinked" note, or None when this is a first link."""
    raw = snap.get("relink_note")
    if not isinstance(raw, dict):
        return None
    reason = raw.get("reason")
    at = raw.get("at")
    if not isinstance(reason, str) or not isinstance(at, str):
        return None
    try:
        return RelinkNote(reason=reason, at=at)
    except ValueError:
        return None


def _status_text(snap: dict[str, Any]) -> tuple[str, str, str, str]:
    """Map a RuntimeState snapshot to (kind, headline, pairing_url, detail).

    ``kind`` is one of attention/connecting/pairing/scanning/found/empty/starting and
    drives the status-dot colour in the window. ``pairing_url`` is the cloud claim
    URL the pairing screen's button opens, or "" outside pairing.
    """
    storage_warning = snap.get("storage_warning")
    monitoring_fault = snap.get("monitoring_fault")
    authentication_required = snap.get("authentication_required")
    cloud_error = snap.get("cloud_error")
    paired = snap.get("paired")
    pairing_url = snap.get("pairing_url")
    # Legacy wire key; means the pairing/claim window lapsed (see RuntimeState).
    link_expired = snap.get("pairing_code_expired")
    cams = snap.get("cameras") or []
    scanning = snap.get("scanning")

    if storage_warning:
        return ("attention", "Camera Helper needs attention", "", str(storage_warning))
    # Ranked with storage: the loop that watches the shelves has stopped, which no
    # other line on this window would reveal — the helper is still "running".
    if monitoring_fault:
        return ("attention", "Camera Helper needs attention", "", str(monitoring_fault))
    if not paired and pairing_url:
        relink = _relink_note(snap)
        if relink is not None:
            # Not a first install: the previous link was discarded (revoked on the
            # dashboard, or the operator switched workspaces). Say so and when, and
            # that nothing on this computer was lost — otherwise this screen after
            # a restart is indistinguishable from "never set up".
            headline, detail = relink_copy(relink, now=datetime.now(UTC))
            return ("pairing", headline, str(pairing_url), detail)
        return (
            "pairing",
            "Finish sign-in in your browser on this computer",
            str(pairing_url),
            "Opening ProcureMate in your browser. If nothing opened, use the "
            "button below to finish sign-in.",
        )
    if authentication_required:
        return (
            "attention",
            "Camera Helper needs attention",
            "",
            str(authentication_required),
        )
    if cloud_error:
        return ("connecting", "Connecting to ProcureMate…", "", str(cloud_error))
    if not paired and link_expired:
        return (
            "pairing",
            "This setup link expired",
            "",
            "Get a fresh setup link to finish linking this helper to your account.",
        )
    if not paired:
        return ("starting", "Starting up…", "", "Connecting to ProcureMate.")
    # Paired.
    if cams:
        # The web hub counts watching / needs-attention over the same cameras;
        # use its words so the window and the dashboard can never disagree.
        states = [_watch_state(camera) for camera in cams]
        watching = states.count("watching")
        attention = [state for state in states if state in _ATTENTION_STATES]
        starting = states.count("starting")
        if watching:
            return (
                "found",
                f"Watching {watching} of {_plural(len(cams), 'camera')}",
                "",
                _watching_detail(
                    attention=attention,
                    starting=starting,
                    unconnected=len(cams) - watching - len(attention) - starting,
                ),
            )
        if attention:
            count = len(attention)
            return (
                "attention",
                f"{_plural(count, 'camera')} need{'s' if count == 1 else ''} attention",
                "",
                _attention_detail(attention),
            )
        if starting:
            return (
                "starting",
                f"Starting to watch {_plural(starting, 'camera')}…",
                "",
                "Waiting for the first video from the camera. This usually takes a few seconds.",
            )
        # Found, not set up: a setup step, not a fault.
        return (
            "found",
            f"Found {_plural(len(cams), 'camera')}.",
            "",
            "Open camera setup to enter the camera login, check the live view, "
            "and choose its room. ProcureMate will keep looking for other cameras.",
        )
    if scanning:
        return (
            "scanning",
            "Connected. Looking for cameras…",
            "",
            "Scanning your network for compatible (ONVIF) cameras.",
        )
    return (
        "empty",
        "Connected — no cameras found yet",
        "",
        "ProcureMate works with any ONVIF or RTSP camera on this network. If your "
        "camera has an “ONVIF” or “RTSP” option in its app, turn it on and it'll "
        "appear here automatically. Purely cloud cameras (Ring, Wyze, etc.) aren't "
        "visible on the network on their own — they need a local bridge to be used "
        "on-site.",
    )


def _dot_color(kind: str) -> str:
    """The status dot's colour, always via the shared token table."""
    return _TOKENS[_DOT_TOKENS.get(kind, "ink_3")]


def _next_step_text(kind: str, *, watching: bool = False) -> str:
    """One plain-language action for the current helper state.

    ``watching`` is the "found" kind's other face: at least one camera is
    sending video, so the login/room instructions no longer apply.
    """
    if kind == "found" and watching:
        return "You can minimize this window. Monitoring continues in the background."
    return {
        "pairing": "Link this helper to your ProcureMate account.",
        "found": "Enter the camera login, check the view, and choose a room.",
        "scanning": "You can minimize this window while it keeps looking.",
        "empty": "Turn on ONVIF or RTSP in your camera app, then check again.",
        "connecting": "It will retry automatically, even when minimized.",
        "starting": "It will keep running when this window is minimized.",
        "attention": "Open camera setup to review this warning.",
    }.get(kind, "Open camera setup to continue.")


def _background_start_action(snap: dict[str, Any]) -> str:
    """Choose whether a login launch should stay hidden, minimize, or surface.

    The worker loads its saved identity asynchronously, so an empty first
    snapshot is not yet proof that pairing is required. Once the state is known,
    healthy linked helpers should stay out of the user's way while pairing and
    operator-attention states must remain visible.
    """
    kind, _, _, _ = _status_text(snap)
    if kind in {"pairing", "attention", "connecting"}:
        return "show"
    if snap.get("paired"):
        return "minimize"
    return "wait"


def _pairing_refresh_button_state(snap: dict[str, Any]) -> tuple[bool, str, bool]:
    """Return (visible, label, enabled) for the pairing recovery action."""
    visible, _link_visible = _pairing_panel_state(snap)
    refreshing = bool(snap.get("pairing_refreshing"))
    label = "Getting a fresh setup link..." if refreshing else "Get a fresh setup link"
    return visible, label, visible and not refreshing


def _pairing_panel_state(snap: dict[str, Any]) -> tuple[bool, bool]:
    """Return (panel visible, live setup link visible) for pairing and recovery."""
    if snap.get("paired") or snap.get("authentication_required") or snap.get("cloud_error"):
        return False, False
    has_link = bool(snap.get("pairing_url"))
    # "pairing_code_expired" is the legacy wire key for a lapsed claim window.
    return has_link or bool(snap.get("pairing_code_expired")), has_link


def _pairing_refresh_action(callback: Callable[[], bool] | None) -> bool:
    """Invoke the one shared refresh operation when the desktop can offer it."""
    return callback() if callback is not None else False


def _scan_button_state(snap: dict[str, Any], *, pending: bool = False) -> tuple[str, bool]:
    """Return (label, enabled) for "Scan for cameras now".

    Discovery only runs on the paired cycle loop, so before pairing the action
    would silently do nothing — it is disabled rather than lying about it.
    """
    if not snap.get("paired"):
        return ("Scan for cameras now", False)
    if pending or snap.get("scanning"):
        return ("Scanning…", False)
    return ("Scan for cameras now", True)


def _workspace_switch_button_state(
    snap: dict[str, Any], *, pending: bool = False
) -> tuple[bool, bool]:
    """Return (visible, enabled) for the locally confirmed workspace switch."""
    visible = bool(snap.get("paired"))
    return visible, visible and not pending


def _workspace_switch_action(callback: Callable[[], bool] | None) -> bool:
    """Invoke the identity rotation without touching camera credentials or evidence."""
    return callback() if callback is not None else False


def _field(camera: Any, name: str) -> Any:
    """Read one field from a snapshot camera (a dict) defensively."""
    if isinstance(camera, dict):
        return camera.get(name)
    return getattr(camera, name, None)


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}{'' if count == 1 else 's'}"


def _watch_state(camera: Any) -> str | None:
    """A connected camera's verdict from the runtime, or None when not connected.

    A connected camera the runtime has not judged yet is starting — the honest
    word for "no frame, no failure, no verdict" — never "Connected".
    """
    if not _field(camera, "connected"):
        return None
    state = _field(camera, "watch_state")
    return state if isinstance(state, str) and state in _WATCH_LABELS else "starting"


def _attention_detail(states: list[str]) -> str:
    """The most useful next step for the cameras that need a person."""
    return _ATTENTION_DETAILS[min(states, key=_ATTENTION_STATES.index)]


def _watching_detail(*, attention: list[str], starting: int, unconnected: int) -> str:
    """The line under "Watching N of M": what the other cameras still need."""
    if attention:
        count = len(attention)
        return (
            f"{_plural(count, 'camera')} need{'s' if count == 1 else ''} attention. "
            + _attention_detail(attention)
        )
    if unconnected:
        others = "camera" if unconnected == 1 else f"{unconnected} cameras"
        return f"Open camera setup to set up the other {others}."
    if starting:
        others = "camera is" if starting == 1 else f"{starting} cameras are"
        return f"The other {others} starting up."
    return "Every camera is sending video. ProcureMate will keep looking for other cameras."


def _footer_text(snap: dict[str, Any], version: str) -> str:
    """The standing footer line.

    "Monitoring continues when minimized" is a claim, and it used to be printed
    unconditionally — including through ten hours of no stream (#614). It is
    only true while at least one camera is actually watching.
    """
    watching = any(_watch_state(camera) == "watching" for camera in snap.get("cameras") or [])
    if watching:
        return f"Monitoring continues when minimized  ·  v{version}"
    return f"Nothing is being watched right now  ·  v{version}"


def _camera_rows(
    snap: dict[str, Any],
    *,
    limit: int = _CAMERA_LIST_LIMIT,
) -> tuple[tuple[str, str], ...]:
    """(name, meta) per discovered camera — what the window actually lists.

    The window used to render only a count, which left "Found 3 cameras" with no
    way to tell WHICH three, or whether the one you care about is among them.
    The address is deliberately included here (unlike in the headline copy): this
    is the operator's own machine, on their own LAN, and it is the only way to
    tell two identical cameras apart. A connected camera's state is what its
    monitoring worker is actually doing (``_WATCH_LABELS``), not the fact that a
    login is saved.
    """
    rows: list[tuple[str, str]] = []
    for camera in (snap.get("cameras") or [])[:limit]:
        brand = str(_field(camera, "brand") or "").strip()
        model = str(_field(camera, "model") or "").strip()
        name = " ".join(part for part in (brand, model) if part) or "Camera"
        watch_state = _watch_state(camera)
        if watch_state is not None:
            state = _WATCH_LABELS[watch_state]
        elif _field(camera, "needs_credentials"):
            state = "Needs camera sign-in"
        else:
            state = "Ready to set up"
        address = str(_field(camera, "ip") or "").strip()
        rows.append((name, "  ·  ".join(part for part in (address, state) if part)))
    return tuple(rows)


def _camera_overflow_text(snap: dict[str, Any], *, limit: int = _CAMERA_LIST_LIMIT) -> str:
    """Return the "+N more" line when the list exceeds the visible limit."""
    extra = len(snap.get("cameras") or []) - limit
    return f"+{extra} more found on this network" if extra > 0 else ""


def _reveal_command(platform: str, target: Path, *, is_file: bool) -> list[str]:
    """The OS file-manager command that reveals ``target``.

    Pure so the argv can be tested per platform. Never goes through a shell, and
    the path is ours (the agent data dir), not user input.
    """
    if platform.startswith("win"):
        # `explorer /select,<file>` highlights the file inside its folder; the
        # comma form is one argument, not two.
        return ["explorer", f"/select,{target}"] if is_file else ["explorer", str(target)]
    if platform == "darwin":
        return ["open", "-R", str(target)] if is_file else ["open", str(target)]
    # Linux file managers have no portable "reveal"; open the containing folder.
    return ["xdg-open", str(target.parent if is_file else target)]


def _log_reveal_target(path: Path) -> tuple[Path, bool] | None:
    """(target, is_file) for "View logs", or None when there is nothing to show."""
    if path.exists():
        return (path, True)
    if path.parent.exists():
        return (path.parent, False)
    return None


def _dashboard_url(cloud_url: str) -> str:
    """The web app itself — where the counts, rooms and review queue live."""
    return f"{cloud_url.rstrip('/')}/dashboard"


def _setup_url(_cloud_url: str) -> str:
    """The Helper-owned setup app; cloud handoffs return here after authorization."""
    return "http://127.0.0.1:47615/setup"


def _journey_from_snapshot(snap: dict[str, Any]) -> SetupJourney:
    """Adapt a RuntimeState snapshot to the shared contract's input.

    The helper cannot see how many cameras the cloud has assigned to rooms, so it
    reports assignment as unknown-zero; the window never claims step 3 is done.
    That is deliberate -- the browser owns that fact and shows it there.
    """
    cameras = snap.get("cameras") or []
    return derive_setup_step(
        helper_installed=True,  # this code is running, so it is installed
        helper_online=True,
        helper_paired=bool(snap.get("paired")),
        cameras_discovered=len(cameras),
        cameras_assigned=0,
    )


#: Titles for the three shared setup steps. The contract carries state only, so
#: this wording is the window's own and can change without touching the web app.
_STEP_TITLES = {
    1: "Link this helper to your account",
    2: "Find your cameras",
    3: "Choose what each camera watches",
}


def _bounded_window_height(requested_height: int, screen_height: int) -> int:
    """Grow for dynamic copy without extending below the visible desktop."""
    available_height = max(560, screen_height - 80)
    return min(max(590, requested_height), available_height)


def run_status_window(
    runtime: Any,
    *,
    cloud_url: str,
    update_manager: Any | None = None,
    stop_event: threading.Event | None = None,
    open_setup: Callable[[], None] | None = None,
    request_new_pairing_code: Callable[[], bool] | None = None,
    request_scan_now: Callable[[], bool] | None = None,
    request_workspace_switch: Callable[[], bool] | None = None,
    show_window_event: threading.Event | None = None,
    workspace_switch_prompt_event: threading.Event | None = None,
    auto_open_browser: bool = True,
    start_minimized: bool = False,
    poll_ms: int = 1000,
) -> None:
    """Show the helper's status window and block until explicit shutdown.

    ``runtime`` is the shared ``RuntimeState``. Closing the window only hides it;
    Quit or an external shutdown request ends the process.
    """
    shutdown = stop_event if stop_event is not None else threading.Event()
    if shutdown.is_set():
        return

    try:
        import tkinter as tk
    except Exception as e:  # noqa: BLE001 — headless/no-Tk: keep the agent alive
        logger.warning("Tk unavailable (%s); running without a window", type(e).__name__)
        shutdown.wait()
        return

    setup_url = _setup_url(cloud_url)
    if open_setup is not None:
        do_open = open_setup
    else:

        def do_open() -> None:
            webbrowser.open(setup_url)

    _set_app_user_model_id()
    # `import tkinter` succeeds on a headless server / boot-service session (the
    # module exists), but `tk.Tk()` then raises TclError ("no display name and no
    # $DISPLAY") — which without this guard propagates out of main() and puts the
    # Background launchers could otherwise enter a crash-restart loop. Fall
    # back to the same keep-alive path as a missing Tk so the agent thread keeps
    # running windowless.
    try:
        root = tk.Tk()
    except Exception as e:  # noqa: BLE001 — headless (no display): keep the agent alive
        logger.warning("Tk display unavailable (%s); running without a window", type(e).__name__)
        shutdown.wait()
        return
    root.title("ProcureMate Camera Helper")
    root.geometry("580x590")
    root.minsize(520, 560)
    root.resizable(True, True)
    try:
        ico = resource_path("procuremate.ico")
        if os.path.exists(ico):
            root.iconbitmap(ico)  # type: ignore[no-untyped-call]  # tkinter stub is untyped here
    except Exception:  # noqa: BLE001 — icon is cosmetic
        pass

    # Tk drops a PhotoImage the moment its last Python reference goes, leaving a
    # blank widget — every loaded asset is parked here for the window's lifetime.
    images: list[Any] = []

    def load_image(rel: str) -> Any | None:
        """Load a bundled PNG, or None if it is missing/unreadable.

        A packaging miss (asset absent from a spec's `datas`) must degrade to the
        drawn fallback below, never crash the only window the helper has.
        """
        try:
            path = resource_path(rel)
            if not os.path.exists(path):
                logger.warning("brand asset missing (%s); using the drawn fallback", rel)
                return None
            photo = tk.PhotoImage(file=path)
        except Exception as error:  # noqa: BLE001 — branding is cosmetic
            logger.warning(
                "brand asset failed to load (%s: %s); using the drawn fallback",
                rel,
                type(error).__name__,
            )
            return None
        images.append(photo)
        return photo

    # Local aliases onto the shared token table (see _TOKENS at module scope).
    ink, sub, canvas_bg, border = (
        _TOKENS["ink"],
        _TOKENS["ink_2"],
        _TOKENS["bg"],
        _TOKENS["line_soft"],
    )
    aqua, aqua_hover = _TOKENS["aqua_deep"], _TOKENS["ink"]
    font_family = (
        "Helvetica Neue"
        if sys.platform == "darwin"
        else ("Segoe UI" if sys.platform == "win32" else "DejaVu Sans")
    )
    root.configure(bg=canvas_bg)

    # The real P mark, so the taskbar/dock entry is ours everywhere the platform
    # takes a PNG (Windows uses the .ico above; macOS uses the .app's .icns).
    mark_image = load_image(_BRAND_MARK)
    if mark_image is not None:
        try:
            root.iconphoto(True, mark_image)
        except Exception:  # noqa: BLE001 — window icon is cosmetic
            pass

    def request_close() -> None:
        _hide_window(shutdown, root.iconify)

    root.protocol("WM_DELETE_WINDOW", request_close)
    if start_minimized:
        # Keep login launches out of the way until the worker has loaded enough
        # state to decide whether the user needs to see this window.
        root.withdraw()

    # --- masthead ---
    # Light, matching the web app. The old navy block was most of why the helper
    # and ProcureMate read as two different products.
    header = tk.Frame(root, bg=canvas_bg, height=76)
    header.pack(fill="x")
    header.pack_propagate(False)
    brand = tk.Frame(header, bg=canvas_bg)
    brand.pack(side="left", padx=26, pady=16)
    wordmark_image = load_image(_BRAND_WORDMARK)
    if wordmark_image is None:
        # Fallback identity: the drawn mark + a text wordmark. Not as good as the
        # real artwork, but it keeps the window branded if packaging drops the PNG.
        mark = tk.Canvas(brand, width=32, height=32, bg=canvas_bg, highlightthickness=0)
        mark.pack(side="left", padx=(0, 10))
        mark.create_oval(1, 1, 31, 31, fill=_TOKENS["aqua_soft"], outline="")
        mark.create_text(16, 15, text="P", fill=aqua, font=(font_family, 15, "bold"))
    brand_copy = tk.Frame(brand, bg=canvas_bg)
    brand_copy.pack(side="left")
    if wordmark_image is not None:
        tk.Label(brand_copy, image=wordmark_image, bg=canvas_bg, borderwidth=0).pack(anchor="w")
    else:
        tk.Label(
            brand_copy,
            text="ProcureMate",
            bg=canvas_bg,
            fg=_TOKENS["navy"],
            font=(font_family, 15, "bold"),
        ).pack(anchor="w")
    tk.Label(
        brand_copy,
        text="CAMERA HELPER",
        bg=canvas_bg,
        fg=_TOKENS["ink_3"],
        font=(font_family, 8, "bold"),
    ).pack(anchor="w", pady=(2, 0))
    tk.Frame(root, bg=_TOKENS["line_soft"], height=1).pack(fill="x")

    body = tk.Frame(root, bg=canvas_bg, padx=26, pady=20)
    body.pack(fill="both", expand=True)

    card = tk.Frame(
        body,
        bg=_TOKENS["bg"],
        padx=24,
        pady=20,
        highlightbackground=border,
        highlightthickness=1,
    )
    card.pack(fill="x")

    # --- status row: compact signal + plain-language headline ---
    status_row = tk.Frame(card, bg=_TOKENS["bg"])
    status_row.pack(fill="x", anchor="w")
    dot = tk.Canvas(status_row, width=12, height=12, bg=_TOKENS["bg"], highlightthickness=0)
    dot.pack(side="left", padx=(0, 8), pady=(3, 0))
    dot_id = dot.create_oval(1, 1, 11, 11, fill=_dot_color("starting"), outline="")
    # No text label here on purpose: the eyebrow used to repeat the headline
    # verbatim ("LOOKING FOR CAMERAS" above "Connected. Looking for cameras..."),
    # so the dot alone now carries the at-a-glance signal.

    headline = tk.Label(
        card,
        text="Starting up…",
        bg=_TOKENS["bg"],
        fg=ink,
        font=(font_family, 19, "bold"),
        wraplength=470,
        justify="left",
    )
    headline.pack(fill="x", anchor="w", pady=(10, 0))

    detail = tk.Label(
        card,
        text="",
        bg=_TOKENS["bg"],
        fg=sub,
        font=(font_family, 11),
        wraplength=474,
        justify="left",
    )
    detail.pack(fill="x", anchor="w", pady=(8, 0))

    # --- pairing box (shown only while pairing): finish sign-in in the browser ---
    pairing_box = tk.Frame(card, bg=_TOKENS["aqua_soft"], padx=18, pady=12)
    pairing_actions = tk.Frame(pairing_box, bg=_TOKENS["aqua_soft"])
    pairing_actions.pack(anchor="w", pady=(6, 0))
    pairing_feedback_lbl = tk.Label(
        pairing_box,
        text="",
        bg=_TOKENS["aqua_soft"],
        fg=_TOKENS["err"],
        font=(font_family, 9),
        wraplength=450,
        justify="left",
    )

    # --- discovered cameras: which ones, not just how many ---
    camera_list = tk.Frame(card, bg=_TOKENS["bg"])
    camera_count_lbl = tk.Label(
        camera_list,
        text="",
        bg=_TOKENS["bg"],
        fg=_TOKENS["ink_3"],
        font=(font_family, 8, "bold"),
    )
    camera_count_lbl.pack(anchor="w", pady=(0, 6))
    camera_rows: list[tuple[Any, Any, Any]] = []
    for _ in range(_CAMERA_LIST_LIMIT):
        row = tk.Frame(camera_list, bg=_TOKENS["surface"], padx=10, pady=6)
        name_lbl = tk.Label(
            row,
            text="",
            bg=_TOKENS["surface"],
            fg=ink,
            font=(font_family, 10, "bold"),
            anchor="w",
        )
        name_lbl.pack(side="left")
        meta_lbl = tk.Label(
            row,
            text="",
            bg=_TOKENS["surface"],
            fg=sub,
            font=(font_family, 9),
            anchor="e",
        )
        meta_lbl.pack(side="right")
        camera_rows.append((row, name_lbl, meta_lbl))
    camera_overflow_lbl = tk.Label(
        camera_list,
        text="",
        bg=_TOKENS["bg"],
        fg=_TOKENS["ink_3"],
        font=(font_family, 9),
    )

    # --- connection journey: the three facts a non-technical user needs ---
    journey = tk.Frame(card, bg=_TOKENS["bg"], padx=0, pady=0)
    journey.pack(fill="x", pady=(16, 0))
    journey_values: list[Any] = []
    # A vertical stepper over the three shared steps, so this window and the
    # browser can never disagree about where the user is. Replaces the old
    # Helper/Cameras/Account strip, which described internals rather than progress.
    for step_id in (1, 2, 3):
        row = tk.Frame(journey, bg=_TOKENS["bg"])
        row.pack(fill="x", anchor="w", pady=(0 if step_id == 1 else 6, 0))
        bullet = tk.Label(
            row,
            text=str(step_id),
            width=2,
            bg=_TOKENS["line_soft"],
            fg=_TOKENS["ink_3"],
            font=(font_family, 9, "bold"),
        )
        bullet.pack(side="left", padx=(0, 10))
        title = tk.Label(
            row,
            text=_STEP_TITLES[step_id],
            bg=_TOKENS["bg"],
            fg=_TOKENS["ink_3"],
            font=(font_family, 10),
        )
        title.pack(side="left", anchor="w")
        journey_values.append((bullet, title))

    # Native ttk controls retain button roles, keyboard behavior, and platform
    # accessibility while a named style keeps the primary action on-brand.
    from tkinter import ttk

    style = ttk.Style(root)
    # The default Windows ("vista") theme draws TButton with a native bitmap and
    # IGNORES `background`, so a styled primary action silently renders as a plain
    # grey button -- and any light `foreground` becomes invisible on it. "clam" is
    # a drawn theme that honours both. Falling back leaves the native look, so the
    # foreground below must stay readable on a default button face either way.
    try:
        style.theme_use("clam")
    except tk.TclError:  # pragma: no cover - theme is present on all shipped platforms
        logger.warning("clam ttk theme unavailable; primary action keeps the native look")
    style.configure(
        "Primary.TButton",
        background=aqua,
        foreground=_TOKENS["bg"],
        font=(font_family, 11, "bold"),
        padding=(18, 12),
    )
    style.map("Primary.TButton", background=[("active", aqua_hover)])
    # The secondary actions are real, outlined buttons rather than links: the
    # helper previously offered exactly one thing to click, which is why it read
    # as a status readout you could not act on.
    style.configure(
        "Secondary.TButton",
        background=_TOKENS["bg"],
        foreground=ink,
        bordercolor=_TOKENS["line"],
        lightcolor=_TOKENS["bg"],
        darkcolor=_TOKENS["bg"],
        focuscolor=aqua,
        relief="solid",
        borderwidth=1,
        font=(font_family, 10),
        padding=(10, 8),
    )
    style.map(
        "Secondary.TButton",
        background=[("active", _TOKENS["aqua_soft"]), ("disabled", _TOKENS["bg"])],
        foreground=[("disabled", _TOKENS["ink_3"])],
    )
    style.configure(
        "Quiet.TButton",
        background=canvas_bg,
        foreground=_TOKENS["ink_3"],
        font=(font_family, 9, "underline"),
        padding=(8, 4),
        # A text link, not a button. Quitting is the most destructive action here
        # and was previously the most visually prominent control in the window.
        relief="flat",
        borderwidth=0,
    )
    style.configure(
        "PairingQuiet.TButton",
        background=_TOKENS["aqua_soft"],
        foreground=aqua,
        font=(font_family, 9, "underline"),
        padding=(6, 4),
        relief="flat",
        borderwidth=0,
    )

    # --- in-app update prompt (hidden until a newer release is available) ---
    update_card = tk.Frame(
        body,
        bg=_TOKENS["aqua_soft"],
        padx=18,
        pady=14,
        highlightbackground=_TOKENS["line"],
        highlightthickness=1,
    )
    update_copy = tk.Frame(update_card, bg=_TOKENS["aqua_soft"])
    update_copy.pack(side="left", fill="both", expand=True)
    update_title_lbl = tk.Label(
        update_copy,
        text="",
        bg=_TOKENS["aqua_soft"],
        fg=ink,
        font=(font_family, 11, "bold"),
        anchor="w",
    )
    update_title_lbl.pack(fill="x", anchor="w")
    update_detail_lbl = tk.Label(
        update_copy,
        text="",
        bg=_TOKENS["aqua_soft"],
        fg=sub,
        font=(font_family, 9),
        wraplength=310,
        justify="left",
        anchor="w",
    )
    update_detail_lbl.pack(fill="x", anchor="w", pady=(3, 0))
    update_actions = tk.Frame(update_card, bg=_TOKENS["aqua_soft"])
    update_actions.pack(side="right", padx=(14, 0))

    def install_update() -> None:
        if update_manager is not None:
            update_manager.install_available()

    def dismiss_update() -> None:
        if update_manager is not None:
            update_manager.dismiss_available()

    update_btn = ttk.Button(
        update_actions,
        text="Update now",
        command=install_update,
        style="Primary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    update_btn.pack(anchor="e")
    update_later_btn = ttk.Button(
        update_actions,
        text="Later",
        command=dismiss_update,
        style="PairingQuiet.TButton",
        cursor="hand2",
        takefocus=True,
    )
    update_later_btn.pack(anchor="e", pady=(4, 0))

    state = {
        "opened_browser": False,
        "pairing_shown": False,
        "cameras_shown": False,
        "update_shown": False,
        "announced_update": "",
    }
    scan_pending = {"value": False}
    workspace_switch_pending = {"value": False}
    background_start_pending = {"value": start_minimized}
    background_wait_polls = {"value": 0}

    def request_fresh_link() -> None:
        pairing_feedback_lbl.pack_forget()
        refresh_btn.config(text="Getting a fresh setup link...", state="disabled")
        try:
            requested = _pairing_refresh_action(request_new_pairing_code)
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("setup link refresh request failed (%s)", type(error).__name__)
            requested = False
        if not requested:
            pairing_feedback_lbl.config(
                text="Couldn’t get a fresh setup link. Check your connection, then try again."
            )
            pairing_feedback_lbl.pack(anchor="w", pady=(6, 0))

    # The pairing screen's one action: open the cloud claim URL in the browser
    # on this computer, where the signed-in workspace links this helper.
    pairing_url_state = {"value": ""}

    def open_pairing_link() -> None:
        url = pairing_url_state["value"]
        if not url:
            return
        try:
            webbrowser.open(url)
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("opening the setup link failed (%s)", type(error).__name__)

    open_link_btn = ttk.Button(
        pairing_actions,
        text="Finish sign-in in your browser",
        command=open_pairing_link,
        style="Primary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    open_link_btn.pack(side="left")

    refresh_btn = ttk.Button(
        pairing_actions,
        text="Get a fresh setup link",
        command=request_fresh_link,
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    if request_new_pairing_code is not None:
        refresh_btn.pack(side="left", padx=(14, 0))

    action = tk.Frame(body, bg=canvas_bg)
    action.pack(fill="x", pady=(16, 0))
    # The action leads; the next-step line follows it as a quiet footnote.
    # These used to be the other way round, which produced a direct
    # contradiction: "Keep the helper open while it finds your cameras"
    # rendered immediately above a button that navigates away.
    open_btn = ttk.Button(
        action,
        text="Open camera setup  →",
        command=do_open,
        style="Primary.TButton",
        takefocus=True,
    )
    open_btn.pack(fill="x")
    next_step = tk.Label(
        action,
        text="Keep the helper open while it starts.",
        bg=canvas_bg,
        fg=_TOKENS["ink_3"],
        font=(font_family, 9),
        wraplength=520,
        justify="left",
    )
    next_step.pack(fill="x", anchor="w", pady=(8, 0))

    def open_dashboard() -> None:
        try:
            webbrowser.open(_dashboard_url(cloud_url))
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("opening the dashboard failed (%s)", type(error).__name__)

    def scan_now() -> None:
        if request_scan_now is None:
            return
        scan_feedback_lbl.pack_forget()
        scan_pending["value"] = True
        scan_btn.config(text="Scanning…", state="disabled")
        try:
            requested = request_scan_now()
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("scan request failed (%s)", type(error).__name__)
            requested = False
        if not requested:
            scan_pending["value"] = False
            scan_feedback_lbl.config(
                text="Couldnâ€™t start a scan. Keep the helper open, then try again."
            )
            scan_feedback_lbl.pack(fill="x", anchor="w", pady=(8, 0))
            return
        # The worker may already be mid-cycle, so `scanning` can stay false for a
        # moment; clear the optimistic state on a timer rather than trusting it.
        root.after(5000, lambda: scan_pending.__setitem__("value", False))

    def view_logs() -> None:
        target = _log_reveal_target(log_file_path())
        if target is None:
            logs_btn.config(text="No log file yet")
            root.after(2200, lambda: logs_btn.config(text="View logs"))
            return
        path, is_file = target
        try:
            subprocess.Popen(  # noqa: S603 — fixed argv, our own path, no shell
                _reveal_command(sys.platform, path, is_file=is_file),
                shell=False,
            )
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("revealing the log file failed (%s)", type(error).__name__)
            logs_btn.config(text="Couldn't open logs")
            root.after(2200, lambda: logs_btn.config(text="View logs"))

    def switch_workspace() -> None:
        if request_workspace_switch is None or workspace_switch_pending["value"]:
            return
        from tkinter import messagebox

        confirmed = messagebox.askyesno(
            "Switch ProcureMate workspace?",
            "This stops monitoring until the helper is linked again. Saved camera logins, "
            "camera settings, and pending evidence stay on this computer. Continue?",
            parent=root,
        )
        if not confirmed:
            return
        workspace_switch_pending["value"] = True
        workspace_btn.config(text="Switching…", state="disabled")
        try:
            requested = _workspace_switch_action(request_workspace_switch)
        except Exception as error:  # noqa: BLE001 — UI action must not stop the helper
            logger.warning("workspace switch request failed (%s)", type(error).__name__)
            requested = False
        if requested:
            do_open()
            return
        workspace_switch_pending["value"] = False
        workspace_btn.config(text="Switch workspace", state="normal")
        workspace_feedback_lbl.config(
            text="Couldn’t switch workspace. Keep the helper open, then try again."
        )
        workspace_feedback_lbl.pack(fill="x", anchor="w", pady=(8, 0))

    secondary = tk.Frame(action, bg=canvas_bg)
    secondary.pack(fill="x", pady=(12, 0))
    dashboard_btn = ttk.Button(
        secondary,
        text="Open dashboard",
        command=open_dashboard,
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    dashboard_btn.pack(side="left")
    scan_btn = ttk.Button(
        secondary,
        text="Scan for cameras now",
        command=scan_now,
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=True,
        state="disabled",
    )
    if request_scan_now is not None:
        scan_btn.pack(side="left", padx=(8, 0))
    logs_btn = ttk.Button(
        secondary,
        text="View logs",
        command=view_logs,
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    logs_btn.pack(side="left", padx=(8, 0))
    update_check_btn = ttk.Button(
        secondary,
        text="Check for updates",
        command=(update_manager.check_now if update_manager is not None else lambda: None),
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=True,
    )
    if update_manager is not None:
        update_check_btn.pack(side="left", padx=(8, 0))
    scan_feedback_lbl = tk.Label(
        action,
        text="",
        bg=canvas_bg,
        fg=_TOKENS["err"],
        font=(font_family, 9),
        wraplength=520,
        justify="left",
    )
    workspace_feedback_lbl = tk.Label(
        action,
        text="",
        bg=canvas_bg,
        fg=_TOKENS["err"],
        font=(font_family, 9),
        wraplength=520,
        justify="left",
    )

    footer = tk.Frame(body, bg=canvas_bg)
    footer.pack(side="bottom", fill="x", pady=(16, 0))
    version = str(runtime.snapshot().get("version", ""))
    footer_lbl = tk.Label(
        footer,
        text=_footer_text({}, version),
        bg=canvas_bg,
        fg=sub,
        font=(font_family, 9),
    )
    footer_lbl.pack(side="left")
    minimize_btn = ttk.Button(
        footer,
        text="Minimize",
        command=request_close,
        style="Secondary.TButton",
        cursor="hand2",
        takefocus=1,
    )
    minimize_btn.pack(side="right")
    quit_btn = ttk.Button(
        footer,
        text="Quit helper",
        command=lambda: _request_quit(shutdown, root.destroy),
        style="Quiet.TButton",
        cursor="hand2",
        takefocus=1,
    )
    quit_btn.pack(side="right", padx=(0, 8))
    workspace_btn = ttk.Button(
        footer,
        text="Switch workspace",
        command=switch_workspace,
        style="Quiet.TButton",
        cursor="hand2",
        takefocus=1,
    )

    def render_cameras(snap: dict[str, Any]) -> None:
        rows = _camera_rows(snap)
        if rows and not state["cameras_shown"]:
            camera_list.pack(fill="x", pady=(16, 0), before=journey)
            state["cameras_shown"] = True
        elif not rows and state["cameras_shown"]:
            camera_list.pack_forget()
            state["cameras_shown"] = False
        if not rows:
            return
        camera_count_lbl.config(text=f"CAMERAS ON THIS NETWORK ({len(snap.get('cameras') or [])})")
        for index, (row, name_lbl, meta_lbl) in enumerate(camera_rows):
            if index < len(rows):
                name, meta = rows[index]
                name_lbl.config(text=name)
                meta_lbl.config(text=meta)
                row.pack(fill="x", pady=(0 if index == 0 else 4, 0))
            else:
                row.pack_forget()
        overflow = _camera_overflow_text(snap)
        if overflow:
            camera_overflow_lbl.config(text=overflow)
            camera_overflow_lbl.pack(anchor="w", pady=(6, 0))
        else:
            camera_overflow_lbl.pack_forget()

    def render_update() -> None:
        if update_manager is None:
            return
        try:
            update = update_manager.snapshot()
        except Exception:  # noqa: BLE001 — updater failures cannot kill monitoring
            update = {}
        status = str(update.get("status", "idle"))
        version = str(update.get("version", ""))
        channel = str(update.get("channel", ""))
        update_platform = str(update.get("platform", ""))
        progress = int(update.get("progress_percent", 0) or 0)
        message = str(update.get("message", ""))
        requires_link = bool(update.get("requires_link"))
        visible = status in {
            "available",
            "link_required",
            "platform_pending",
            "downloading",
            "verifying",
            "installing",
            "error",
        }
        if visible and not state["update_shown"]:
            update_card.pack(fill="x", pady=(0, 14), before=card)
            state["update_shown"] = True
        elif not visible and state["update_shown"]:
            update_card.pack_forget()
            state["update_shown"] = False

        update_check_btn.config(
            text=(
                "Checking…"
                if status == "checking"
                else "Up to date"
                if status == "up_to_date"
                else "Check for updates"
            ),
            state="disabled" if status == "checking" else "normal",
        )
        if not visible:
            return
        if status == "available" and requires_link:
            # The cloud named a newer version but the installer is only handed to a
            # linked helper. Not an error, not "up to date": one clear next step.
            update_title_lbl.config(text=f"Camera Helper v{version} is available")
            update_detail_lbl.config(
                text=(
                    "Link this helper to your account to install it from here. "
                    "Your cameras and results stay on this computer."
                )
            )
            update_btn.config(text="Open camera setup  →", state="normal", command=do_open)
            update_later_btn.config(state="normal")
        elif status == "platform_pending":
            # A newer release exists but this platform's installer is not out yet.
            # Not "up to date", not an error, nothing for the person to do here.
            platform_label = "macOS" if update_platform == "macos" else "Windows"
            update_title_lbl.config(
                text=f"Camera Helper v{version} is out — the {platform_label} installer "
                "isn't published yet"
            )
            update_detail_lbl.config(
                text=(
                    "Nothing to do on this computer. This helper will offer the update "
                    "here automatically as soon as it's available."
                )
            )
            update_btn.config(text="Check again", state="normal", command=update_manager.check_now)
            update_later_btn.config(state="normal")
        elif status == "link_required":
            update_title_lbl.config(text="Link this helper to check for updates")
            update_detail_lbl.config(
                text=message or "Updates are checked once this helper is linked to your account."
            )
            update_btn.config(text="Open camera setup  →", state="normal", command=do_open)
            update_later_btn.config(state="normal")
        elif status == "available":
            update_title_lbl.config(text=f"Camera Helper v{version} is ready")
            update_detail_lbl.config(
                text=(
                    "Unsigned local test update. Install only on this development computer."
                    if channel == "development"
                    else (
                        "Click Update now. The Helper will install securely and reopen itself. "
                        "macOS may ask for approval."
                    )
                    if update_platform == "macos"
                    else "Update here without downloading another installer from the website."
                )
            )
            update_btn.config(text="Update now", state="normal", command=install_update)
            update_later_btn.config(state="normal")
            if version and state["announced_update"] != version:
                state["announced_update"] = version
                root.deiconify()
                root.lift()
                try:
                    root.focus_force()
                except Exception:  # noqa: BLE001 — Windows may refuse focus stealing
                    pass
        elif status == "downloading":
            update_title_lbl.config(text=f"Downloading Camera Helper v{version}…")
            update_detail_lbl.config(text=f"{progress}% complete. Keep the Helper open.")
            update_btn.config(text="Downloading…", state="disabled")
            update_later_btn.config(state="disabled")
        elif status == "verifying":
            update_title_lbl.config(text="Verifying the update…")
            update_detail_lbl.config(text="Checking the download before anything is installed.")
            update_btn.config(text="Verifying…", state="disabled")
            update_later_btn.config(state="disabled")
        elif status == "installing":
            update_title_lbl.config(text="Installing the update…")
            update_detail_lbl.config(text="The Helper will close and reopen automatically.")
            update_btn.config(text="Installing…", state="disabled")
            update_later_btn.config(state="disabled")
        else:
            update_title_lbl.config(
                text="The update wasn’t installed" if version else "Couldn’t check for updates"
            )
            update_detail_lbl.config(
                text=message or "Nothing changed. Check your connection and try again."
            )
            update_btn.config(text="Try again", state="normal", command=update_manager.check_now)
            update_later_btn.config(state="normal")

    def refresh() -> None:
        if shutdown.is_set():
            _request_quit(shutdown, root.destroy)
            return
        try:
            snap = runtime.snapshot()
        except Exception:  # noqa: BLE001 — never let a poll error kill the UI
            snap = {}
        if show_window_event is not None and show_window_event.is_set():
            show_window_event.clear()
            root.deiconify()
            root.lift()
            try:
                root.focus_force()
            except Exception:  # noqa: BLE001 — focus stealing may be refused by the OS
                pass
        if workspace_switch_prompt_event is not None and workspace_switch_prompt_event.is_set():
            workspace_switch_prompt_event.clear()
            root.deiconify()
            root.lift()
            try:
                root.focus_force()
            except Exception:  # noqa: BLE001 — focus stealing may be refused by the OS
                pass
            # Run after this render finishes so the confirmation belongs to the
            # foreground native window and never blocks the bridge thread.
            root.after_idle(switch_workspace)
        kind, head, pairing_url, det = _status_text(snap)
        render_update()
        headline.config(text=head)
        detail.config(text=det)
        dot.itemconfig(dot_id, fill=_dot_color(kind))
        watching_any = any(
            _watch_state(camera) == "watching" for camera in snap.get("cameras") or []
        )
        next_step.config(text=_next_step_text(kind, watching=watching_any))
        footer_lbl.config(text=_footer_text(snap, version))
        # The shared three-step journey, same rule the web app renders.
        for row, step in zip(journey_values, _journey_from_snapshot(snap).steps, strict=True):
            bullet, title = row
            if step.state == "done":
                bullet.config(text="✓", bg=_TOKENS["aqua_soft"], fg=aqua)
                title.config(fg=ink)
            elif step.state == "active":
                bullet.config(text=str(step.id), bg=aqua, fg=_TOKENS["bg"])
                title.config(fg=ink)
            else:
                bullet.config(text=str(step.id), bg=_TOKENS["line_soft"], fg=_TOKENS["ink_3"])
                title.config(fg=_TOKENS["ink_3"])
        pairing_visible, link_visible = _pairing_panel_state(snap)
        if pairing_visible and not state["pairing_shown"]:
            pairing_box.pack(fill="x", anchor="w", pady=(16, 0), before=journey)
            state["pairing_shown"] = True
        elif not pairing_visible and state["pairing_shown"]:
            pairing_box.pack_forget()
            state["pairing_shown"] = False
        if link_visible:
            pairing_url_state["value"] = pairing_url
            if not open_link_btn.winfo_manager():
                open_link_btn.pack(side="left", before=refresh_btn)
            pairing_feedback_lbl.pack_forget()
        else:
            pairing_url_state["value"] = ""
            open_link_btn.pack_forget()
        refresh_visible, refresh_text, refresh_enabled = _pairing_refresh_button_state(snap)
        if request_new_pairing_code is not None and refresh_visible:
            refresh_btn.config(
                text=refresh_text,
                state="normal" if refresh_enabled else "disabled",
            )
        render_cameras(snap)
        if request_scan_now is not None:
            scan_text, scan_enabled = _scan_button_state(snap, pending=scan_pending["value"])
            scan_btn.config(text=scan_text, state="normal" if scan_enabled else "disabled")
        switch_visible, switch_enabled = _workspace_switch_button_state(
            snap,
            pending=workspace_switch_pending["value"],
        )
        if request_workspace_switch is not None and switch_visible:
            workspace_btn.config(
                text="Switching…" if workspace_switch_pending["value"] else "Switch workspace",
                state="normal" if switch_enabled else "disabled",
            )
            if not workspace_btn.winfo_ismapped():
                workspace_btn.pack(side="right", padx=(0, 8), before=quit_btn)
        elif workspace_btn.winfo_ismapped():
            workspace_btn.pack_forget()
        # The pairing panel, camera list and longer warning copy appear after
        # launch. Grow the window to the requested content height (within the
        # visible screen) so the primary action never gets clipped at larger
        # display/font scales.
        root.update_idletasks()
        requested_height = _bounded_window_height(root.winfo_reqheight(), root.winfo_screenheight())
        if root.winfo_height() < requested_height:
            requested_width = max(580, root.winfo_reqwidth())
            root.geometry(f"{requested_width}x{requested_height}")
        if background_start_pending["value"]:
            background_action = _background_start_action(snap)
            if background_action == "wait":
                background_wait_polls["value"] += 1
                # Never leave a failed startup permanently invisible. Ten polls
                # gives the worker time to read the local identity and pairing
                # state before falling back to a visible recovery surface.
                if background_wait_polls["value"] >= 10:
                    background_action = "show"
            if background_action == "show":
                background_start_pending["value"] = False
                root.deiconify()
                root.lift()
            elif background_action == "minimize":
                background_start_pending["value"] = False
                root.deiconify()
                root.iconify()
        # Auto-open the web setup once, shortly after the window appears, so the
        # camera board (live feeds, room assignment) is ready in the browser.
        if auto_open_browser and not state["opened_browser"]:
            state["opened_browser"] = True
            try:
                do_open()
            except Exception:  # noqa: BLE001
                pass
        root.after(poll_ms, refresh)

    # Bring the window to the front on launch so the user actually sees it.
    if not start_minimized:
        try:
            root.lift()
            root.attributes("-topmost", True)
            root.after(800, lambda: root.attributes("-topmost", False))
        except Exception:  # noqa: BLE001
            pass

    root.after(300, refresh)
    try:
        root.mainloop()
    finally:
        if not shutdown.is_set():
            shutdown.set()
