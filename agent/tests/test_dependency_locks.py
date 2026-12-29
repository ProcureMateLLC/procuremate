from __future__ import annotations

from pathlib import Path

import pytest
from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name
from packaging.version import Version

tomllib = pytest.importorskip("tomllib")
_AGENT = Path(__file__).resolve().parents[1]
_REGENERATE = (
    "Regenerate the locks with the Agent Lock workflow and carry them into the "
    "batched Desktop-release PR together with its Desktop and Helper version bumps."
)
# Each lock is resolved on, and installed by, one release machine.
_DEFAULT_MACHINE = {"linux": "x86_64", "win32": "AMD64", "darwin": "arm64"}
# opencv-python-headless ships its macOS x86_64 wheels without FFmpeg from
# 4.13.0.90 on, and the Helper opens every camera through CAP_FFMPEG. 4.12.0.88
# is the last Intel wheel with FFmpeg and needs numpy<2.3, so Intel Macs get
# their own lock. Lift this only for an Intel wheel that reports FFMPEG: YES.
_INTEL_OPENCV = "4.12.0.88"
_INTEL_OPENCV_WHEEL_SHA256 = "365bb2e486b50feffc2d07a405b953a8f3e8eaa63865bc650034e5c71e7a5154"
_INTEL_ONLY_DIFFERENCES = {"opencv-python-headless", "numpy"}


def _environment(platform: str, machine: str | None = None) -> dict[str, str]:
    environment = default_environment()
    environment["sys_platform"] = platform
    environment["platform_system"] = {"linux": "Linux", "win32": "Windows", "darwin": "Darwin"}[
        platform
    ]
    environment["os_name"] = "nt" if platform == "win32" else "posix"
    environment["platform_machine"] = machine or _DEFAULT_MACHINE[platform]
    return environment


def _parse_lock(text: str) -> list[Requirement]:
    requirements = []
    for line in text.splitlines():
        line = line.strip().removesuffix("\\").strip()
        if line and not line.startswith(("#", "--hash=")):
            requirements.append(Requirement(line))
    return requirements


def _pins(lock_text: str, environment: dict[str, str]) -> dict[str, list[str]]:
    pins: dict[str, list[str]] = {}
    for requirement in _parse_lock(lock_text):
        if requirement.marker is not None and not requirement.marker.evaluate(environment):
            continue
        specifiers = list(requirement.specifier)
        if len(specifiers) != 1:
            continue
        pin = specifiers[0]
        if pin.operator == "==" and "*" not in pin.version:
            pins.setdefault(canonicalize_name(requirement.name), []).append(pin.version)
    return pins


def _assert_lock_matches(
    dependencies: list[str],
    lock_text: str,
    platform: str,
    filename: str,
    machine: str | None = None,
) -> None:
    environment = _environment(platform, machine)
    pins = _pins(lock_text, environment)
    for text in dependencies:
        requirement = Requirement(text)
        if requirement.marker is not None and not requirement.marker.evaluate(environment):
            continue
        versions = pins.get(canonicalize_name(requirement.name), [])
        if not any(requirement.specifier.contains(version) for version in versions):
            raise AssertionError(
                f"{filename} does not pin {requirement.name} inside {requirement.specifier}. "
                f"{_REGENERATE}"
            )


def test_parser_keeps_exact_pins_and_markers_without_hashes_or_comments() -> None:
    requirements = _parse_lock(
        "# generated lock\n"
        "Example_Package==1.2.3 ; sys_platform == 'darwin' \\\n"
        "    --hash=sha256:synthetic \\\n"
        "    --hash=sha256:another\n"
        "    # via a dependency\n\n"
        "keyring==25.0.0\n"
    )
    assert [canonicalize_name(requirement.name) for requirement in requirements] == [
        "example-package",
        "keyring",
    ]
    assert str(requirements[0].specifier) == "==1.2.3"
    assert requirements[0].marker is not None
    assert requirements[0].marker.evaluate({"sys_platform": "darwin"})
    assert not requirements[0].marker.evaluate({"sys_platform": "win32"})


@pytest.mark.parametrize(
    "lock_text",
    [
        "unrelated==1.0\n",
        "keyring==23.0\n",
        "keyring==25.0 ; sys_platform == 'win32'\n",
        "keyring>=24\n",
        "keyring==25.*\n",
    ],
)
def test_missing_out_of_range_inapplicable_or_unpinned_requirement_fails(lock_text: str) -> None:
    with pytest.raises(AssertionError) as error:
        _assert_lock_matches(["keyring>=24"], lock_text, "darwin", "requirements-macos.lock")
    assert (
        str(error.value)
        == f"requirements-macos.lock does not pin keyring inside >=24. {_REGENERATE}"
    )


def test_requirement_marker_is_evaluated_for_target_platform() -> None:
    _assert_lock_matches(
        ["mac-only>=2; sys_platform == 'darwin'"], "", "win32", "requirements-windows.lock"
    )
    with pytest.raises(AssertionError, match="does not pin mac-only inside >=2"):
        _assert_lock_matches(
            ["mac-only>=2; sys_platform == 'darwin'"], "", "darwin", "requirements-macos.lock"
        )


def test_requirement_marker_preserves_running_python_patch_version() -> None:
    version = default_environment()["python_full_version"]
    requirement = f"keyring>=24; python_full_version == '{version}'"
    with pytest.raises(AssertionError, match="does not pin keyring inside >=24"):
        _assert_lock_matches([requirement], "", "darwin", "requirements-macos.lock")


def test_lock_marker_preserves_running_python_patch_version() -> None:
    version = default_environment()["python_full_version"]
    lock_text = f"keyring==25; python_full_version == '{version}'"
    _assert_lock_matches(["keyring>=24"], lock_text, "darwin", "requirements-macos.lock")


def test_matching_pin_is_selected_by_platform_and_normalized_name() -> None:
    locks = (
        "Example_Package==1 ; sys_platform == 'win32'\n"
        "example-package==2 ; sys_platform == 'darwin'\n"
    )
    _assert_lock_matches(["example.package>=2"], locks, "darwin", "requirements-macos.lock")
    _assert_lock_matches(["example.package==1"], locks, "win32", "requirements-windows.lock")


def test_requirement_marker_is_evaluated_for_target_machine() -> None:
    intel_only = ["intel-only==1; sys_platform == 'darwin' and platform_machine == 'x86_64'"]
    _assert_lock_matches(intel_only, "", "darwin", "requirements-macos.lock", "arm64")
    with pytest.raises(AssertionError, match="does not pin intel-only inside ==1"):
        _assert_lock_matches(intel_only, "", "darwin", "requirements-macos-x64.lock", "x86_64")


@pytest.mark.parametrize(
    "filename,platform,machine",
    [
        ("requirements-linux.lock", "linux", "x86_64"),
        ("requirements-windows.lock", "win32", "AMD64"),
        ("requirements-macos.lock", "darwin", "arm64"),
        ("requirements-macos-x64.lock", "darwin", "x86_64"),
    ],
)
def test_release_lock_pins_all_runtime_and_build_dependencies(
    filename: str, platform: str, machine: str
) -> None:
    project = tomllib.loads((_AGENT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    requirements = [*project["dependencies"], *project["optional-dependencies"]["build"]]
    _assert_lock_matches(
        requirements, (_AGENT / filename).read_text(encoding="utf-8"), platform, filename, machine
    )


def test_only_intel_macs_take_the_last_ffmpeg_enabled_opencv() -> None:
    project = tomllib.loads((_AGENT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    exact = [
        requirement
        for requirement in map(Requirement, project["dependencies"])
        if canonicalize_name(requirement.name) == "opencv-python-headless"
        and str(requirement.specifier) == f"=={_INTEL_OPENCV}"
    ]
    assert len(exact) == 1 and exact[0].marker is not None
    for platform, machine, applies in [
        ("darwin", "x86_64", True),
        ("darwin", "arm64", False),
        ("win32", "AMD64", False),
        ("linux", "x86_64", False),
    ]:
        assert exact[0].marker.evaluate(_environment(platform, machine)) is applies, platform


def test_intel_mac_lock_differs_from_apple_silicon_only_by_the_opencv_exception() -> None:
    intel_text = (_AGENT / "requirements-macos-x64.lock").read_text(encoding="utf-8")
    intel = _pins(intel_text, _environment("darwin", "x86_64"))
    apple = _pins(
        (_AGENT / "requirements-macos.lock").read_text(encoding="utf-8"),
        _environment("darwin", "arm64"),
    )

    assert intel["opencv-python-headless"] == [_INTEL_OPENCV]
    assert f"--hash=sha256:{_INTEL_OPENCV_WHEEL_SHA256}" in intel_text
    assert [Version(version) < Version("2.3") for version in intel["numpy"]] == [True]
    # Apple Silicon wheels still bundle FFmpeg, so that lock keeps current OpenCV.
    assert [Version(version) >= Version("4.13") for version in apple["opencv-python-headless"]] == [
        True
    ]
    differing = {name for name in intel.keys() | apple.keys() if intel.get(name) != apple.get(name)}
    assert differing <= _INTEL_ONLY_DIFFERENCES, sorted(differing - _INTEL_ONLY_DIFFERENCES)
