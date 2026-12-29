"""Private evaluation outputs never land inside a git checkout."""

from __future__ import annotations

from pathlib import Path

import pytest

from scripts.private_paths import git_checkout_of, public_receipt_path, refuse_inside_git

AGENT = Path(__file__).resolve().parents[1]


def test_a_path_outside_any_checkout_is_returned_resolved(tmp_path: Path) -> None:
    target = tmp_path / "runs" / "R1" / "replies"
    assert git_checkout_of(target) is None
    assert refuse_inside_git(target) == target.resolve()
    assert not target.exists()  # checking creates nothing


@pytest.mark.parametrize("marker", ["directory", "file"])
def test_a_path_below_a_git_marker_is_refused_even_before_it_exists(
    tmp_path: Path, marker: str
) -> None:
    # A worktree's .git is a file; a main checkout's is a directory.
    if marker == "directory":
        (tmp_path / ".git").mkdir()
    else:
        (tmp_path / ".git").write_text("gitdir: elsewhere\n", encoding="utf-8")
    target = tmp_path / "docs" / "replies" / "book.json"
    assert git_checkout_of(target) == tmp_path.resolve()
    with pytest.raises(ValueError, match="inside the git checkout"):
        refuse_inside_git(target)
    assert not (tmp_path / "docs").exists()


def test_the_checkout_itself_is_refused(tmp_path: Path) -> None:
    (tmp_path / ".git").mkdir()
    with pytest.raises(ValueError, match="private"):
        refuse_inside_git(tmp_path)


def test_a_relative_path_resolves_against_the_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".git").mkdir()
    monkeypatch.chdir(tmp_path)
    with pytest.raises(ValueError, match="inside the git checkout"):
        refuse_inside_git(Path("receipt.txt"))


def test_this_repository_is_a_checkout() -> None:
    # The evaluator's own folder: every private writer must refuse it.
    assert git_checkout_of(AGENT / "replies") is not None
    with pytest.raises(ValueError):
        refuse_inside_git(AGENT / "replies")


def checkout(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    return repo


def test_a_public_receipt_goes_in_the_checkouts_receipts_folder(tmp_path: Path) -> None:
    # The one path inside a checkout a writer may use: aggregates only.
    target = checkout(tmp_path) / "fixtures" / "camera" / "receipts" / "trigger.json"
    assert public_receipt_path(target) == target.resolve()
    assert not target.parent.exists()  # checking creates nothing


@pytest.mark.parametrize(
    "where",
    [
        "receipts-outside-any-checkout",
        "checkout-root",
        "beside-the-receipts-folder",
        "below-the-receipts-folder",
        "not-json",
        "already-written",
    ],
)
def test_a_public_receipt_anywhere_else_is_refused(tmp_path: Path, where: str) -> None:
    repo = checkout(tmp_path)
    receipts = repo / "fixtures" / "camera" / "receipts"
    elsewhere = tmp_path / "fixtures" / "camera" / "receipts"
    target = {
        "receipts-outside-any-checkout": elsewhere / "r.json",
        "checkout-root": repo / "r.json",
        "beside-the-receipts-folder": receipts.parent / "r.json",
        "below-the-receipts-folder": receipts / "private" / "r.json",
        "not-json": receipts / "r.txt",
        "already-written": receipts / "r.json",
    }[where]
    if where == "already-written":
        receipts.mkdir(parents=True)
        target.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="public receipt"):
        public_receipt_path(target)
