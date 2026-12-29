"""HEAD's replies must work in each published Helper's isolated interpreter."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from procuremate_agent.version import __version__
from scripts import check_published_helper_contract as contract

ROOT = Path(__file__).resolve().parents[2]
COUNTED = "apps/web/lib/vision/__fixtures__/clip-recognition-reply-counted.json"
MANIFEST = "fixtures/contracts/agent-models-manifest.json"


def test_current_helper_accepts_the_real_server_fixtures(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert contract.main(["--repo", str(ROOT)]) == 0
    output = capsys.readouterr().out
    assert f"PUBLISHED HELPER {__version__} ACCEPTS:" in output
    assert COUNTED in output
    assert MANIFEST in output


@pytest.mark.parametrize("mutation", ["envelope", "movement", "manifest"])
def test_incompatible_replies_explain_which_installed_helper_would_refuse_them(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], mutation: str
) -> None:
    for name in contract.FIXTURES:
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)
    name = MANIFEST if mutation == "manifest" else COUNTED
    target = tmp_path / name
    payload = json.loads(target.read_text(encoding="utf-8"))
    changed = (
        payload["data"]
        if mutation == "manifest"
        else payload["movements"][0]["catalog_selection"]
        if mutation == "movement"
        else payload
    )
    changed["extra_field"] = True
    target.write_text(json.dumps(payload), encoding="utf-8")

    assert contract.main(["--repo", str(tmp_path)]) == 1
    output = capsys.readouterr().out
    assert f"PUBLISHED HELPER {__version__} REJECTS {name}:" in output
    assert "Installed Helpers would refuse this reply" in output
    assert "Camera minimum-version preflight" in output
    if mutation == "movement":
        assert "movement 0:" in output
        assert "catalog_selection.extra_field" in output
        assert "Extra inputs are not permitted" in output
    elif mutation == "manifest":
        assert "unexpected fields" in output
    else:
        assert "extra_field" in output
