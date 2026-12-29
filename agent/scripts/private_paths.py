"""Private evaluation outputs belong in the private data root, never in a git checkout.

Reply books, spend ledgers, receipts and model outputs carry footage-derived
text, timings and costs. A path inside a checkout is one ``git add`` away from
being published, so every private writer refuses one before it writes anything.
The check only reads the file system: it walks from the path (or, when the path
does not exist yet, from where it would be) up through every parent directory,
looking for a ``.git`` directory (a checkout) or ``.git`` file (a worktree).

The one exception is a public receipt: aggregate numbers only, written as a new
JSON file straight into a checkout's ``fixtures/camera/receipts/`` folder.
"""

from __future__ import annotations

from pathlib import Path

#: The only folder of a checkout a receipt may be written to.
PUBLIC_RECEIPTS = Path("fixtures", "camera", "receipts")


def git_checkout_of(path: Path) -> Path | None:
    """The checkout ``path`` is or would be inside, or ``None``."""
    resolved = path.resolve()
    for folder in (resolved, *resolved.parents):
        if (folder / ".git").exists():
            return folder
    return None


def refuse_inside_git(path: Path) -> Path:
    """``path`` resolved, or ``ValueError`` when it is inside a git checkout."""
    checkout = git_checkout_of(path)
    if checkout is not None:
        raise ValueError(
            f"{path} is inside the git checkout at {checkout}; private outputs belong in "
            "the private data root, outside every repository"
        )
    return path.resolve()


def public_receipt_path(path: Path) -> Path:
    """``path`` resolved, or ``ValueError`` unless it is a new public receipt's place.

    That is a ``.json`` file not yet written, directly inside the
    ``fixtures/camera/receipts/`` folder of the checkout it is in.
    """
    resolved = path.resolve()
    checkout = git_checkout_of(resolved)
    if checkout is None or resolved.parent != checkout / PUBLIC_RECEIPTS:
        raise ValueError(
            f"{path}: a public receipt goes directly in a checkout's "
            f"{PUBLIC_RECEIPTS.as_posix()}/ folder"
        )
    if resolved.suffix != ".json":
        raise ValueError(f"{path}: a public receipt is a .json file")
    if resolved.exists():
        raise ValueError(f"{path}: a public receipt is never overwritten; use a new name")
    return resolved
