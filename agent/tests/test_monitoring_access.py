"""The monitoring grant expires closed when its deadline is malformed."""

from datetime import UTC, datetime, timedelta, timezone

import pytest

from procuremate_agent.cloud.monitoring_access import monitoring_deadline

NOW = datetime(2026, 10, 19, 22, 40, tzinfo=UTC)


def test_absent_deadline_means_unlimited_access() -> None:
    assert monitoring_deadline(None, now=NOW) is None


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2026-10-20T00:00:00Z", datetime(2026, 10, 20, tzinfo=UTC)),
        ("2026-10-19T22:40:00+00:00", NOW),
        ("2026-10-18T22:40:00+00:00", NOW - timedelta(days=1)),
        (
            "2026-10-20T01:00:00.123456+02:00",
            datetime(2026, 10, 20, 1, 0, 0, 123456, tzinfo=timezone(timedelta(hours=2))),
        ),
    ],
)
def test_timezone_aware_deadlines_keep_their_instant(value: str, expected: datetime) -> None:
    assert monitoring_deadline(value, now=NOW) == expected


@pytest.mark.parametrize(
    "value",
    [
        "",
        " ",
        "invalid",
        "2026-10-20",
        "2026-10-20T00:00:00",
        "2026-13-20T00:00:00Z",
        "2026-10-20T00:00:00+25:00",
        0,
        1792456800,
        False,
        [],
        {},
        NOW,
    ],
)
def test_invalid_deadlines_expire_now(value: object) -> None:
    assert monitoring_deadline(value, now=NOW) == NOW
