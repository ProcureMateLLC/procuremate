"""Cooperative cancellation for blocking third-party/network call seams."""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import TypeVar

_T = TypeVar("_T")
_CANCELLATION_POLL_S = 0.05


class OperationCancelled(RuntimeError):
    """The caller stopped waiting because application shutdown was requested."""


def raise_if_cancelled(stop_event: threading.Event | None) -> None:
    if stop_event is not None and stop_event.is_set():
        raise OperationCancelled("application shutdown requested")


def wait_or_cancel(
    delay_s: float,
    *,
    stop_event: threading.Event | None,
    sleep: Callable[[float], None],
) -> None:
    """Wait for retry backoff while allowing shutdown to interrupt it."""
    if stop_event is None:
        sleep(delay_s)
        return
    if stop_event.wait(delay_s):
        raise OperationCancelled("application shutdown requested")


def run_cancellable(  # noqa: UP047 — the helper still supports Python 3.10
    operation: Callable[[], _T],
    *,
    stop_event: threading.Event | None,
) -> _T:
    """Run a potentially blocking call without making shutdown wait for it.

    Python cannot portably interrupt a thread blocked inside urllib or an injected
    camera/cloud backend. When cancellation is configured, the call therefore runs
    on a daemon thread while its owner waits on both completion and ``stop_event``.
    A cancelled owner never consumes the late result. Durable callers retain their
    idempotent queue row, so an uncertain remote success is safe to replay.
    """
    raise_if_cancelled(stop_event)
    if stop_event is None:
        return operation()

    completed = threading.Event()
    results: list[_T] = []
    errors: list[Exception] = []

    def invoke() -> None:
        try:
            results.append(operation())
        except Exception as error:  # noqa: BLE001 — preserve the backend exception type
            errors.append(error)
        finally:
            completed.set()

    threading.Thread(
        target=invoke,
        name="cancellable-io",
        daemon=True,
    ).start()

    while not completed.wait(_CANCELLATION_POLL_S):
        raise_if_cancelled(stop_event)
    # Prefer the durable cancellation outcome if completion and shutdown raced.
    raise_if_cancelled(stop_event)
    if errors:
        raise errors[0]
    if not results:
        raise RuntimeError("blocking operation ended without a result")
    return results[0]
