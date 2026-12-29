"""A camera that drops nearly every reach as shown to the lens sends them, within a cap."""

from __future__ import annotations

import itertools

import pytest

from procuremate_agent.inference.lens_fallback import (
    HOUR_S,
    LensFallback,
    LensFallbackConfig,
)


def decide_all(fallback: LensFallback, answers: list[bool], *, every_s: float = 60.0) -> list[str]:
    """The decision on each judged reach, one every ``every_s`` seconds."""
    return [fallback.decide(held, t=i * every_s) for i, held in enumerate(answers)]


def test_the_shipped_settings_are_the_measured_ones() -> None:
    # 2026-10-12, the 101 labelled clips: no mount held more than 5 of 20
    # consecutive judged reaches; every held reach packed into one window is 13.
    assert LensFallbackConfig() == LensFallbackConfig(
        window=20, engage_held=15, release_held=10, hourly_reads=20
    )
    assert HOUR_S == 3600.0


def test_a_partial_window_never_engages() -> None:
    fallback = LensFallback()
    assert decide_all(fallback, [True] * 19) == ["held"] * 19
    assert not fallback.engaged
    # The twentieth fills the window, 20 of 20 held: it is sent, not dropped.
    assert fallback.decide(True, t=19 * 60.0) == "sent"
    assert fallback.engaged


def test_fifteen_of_twenty_engages_and_fourteen_does_not() -> None:
    fourteen = LensFallback()
    assert "sent" not in decide_all(fourteen, [False] * 6 + [True] * 14)
    assert not fourteen.engaged
    fifteen = LensFallback()
    assert decide_all(fifteen, [False] * 5 + [True] * 15)[-1] == "sent"
    assert fifteen.engaged


def test_a_reach_the_rule_keeps_is_read_and_never_spends_the_cap() -> None:
    fallback = LensFallback(LensFallbackConfig(hourly_reads=1))
    decide_all(fallback, [True] * 20)
    assert fallback.engaged
    assert decide_all(fallback, [False] * 3) == ["read"] * 3
    assert fallback.summary()["sent"] == 1


def test_it_resumes_dropping_once_ten_or_fewer_of_twenty_would_be_held() -> None:
    fallback = LensFallback(LensFallbackConfig(hourly_reads=1000))
    decide_all(fallback, [True] * 20)
    # 19 down to 11 held of the last 20: between the two thresholds it stays engaged.
    for _ in range(9):
        fallback.decide(False, t=0.0)
        assert fallback.engaged
    # 10 of 20: the rule applies again, and a reach shown to the lens is dropped.
    fallback.decide(False, t=0.0)
    assert not fallback.engaged
    assert fallback.decide(True, t=0.0) == "held"


def test_the_window_counts_the_rules_answer_for_reaches_the_fallback_sent() -> None:
    # Sent reaches still count as would-hold: the window measures the scene, not the
    # fallback, so it cannot talk itself out of engaging.
    fallback = LensFallback(LensFallbackConfig(hourly_reads=1000))
    decisions = decide_all(fallback, [True] * 100)
    assert decisions == ["held"] * 19 + ["sent"] * 81
    assert fallback.summary() == {
        "judged": 100,
        "would_hold": 100,
        "peak_window_held": 20,
        "held": 19,
        "sent": 81,
        "capped": 0,
    }


def test_fallback_reads_are_capped_over_a_rolling_hour() -> None:
    fallback = LensFallback(LensFallbackConfig(hourly_reads=3))
    decide_all(fallback, [True] * 19, every_s=0.0)
    assert [fallback.decide(True, t=t) for t in (0.0, 10.0, 20.0, 30.0, 40.0)] == [
        "sent",
        "sent",
        "sent",
        "capped",
        "capped",
    ]
    # The first read leaves the hour exactly an hour after it was sent.
    assert fallback.decide(True, t=HOUR_S - 0.001) == "capped"
    assert fallback.decide(True, t=HOUR_S) == "sent"
    assert fallback.decide(True, t=HOUR_S + 5.0) == "capped"
    assert fallback.decide(True, t=HOUR_S + 10.0) == "sent"
    assert fallback.summary()["capped"] == 4


def test_a_cap_of_zero_counts_every_would_be_read_as_capped() -> None:
    fallback = LensFallback(LensFallbackConfig(hourly_reads=0))
    assert decide_all(fallback, [True] * 22) == ["held"] * 19 + ["capped"] * 3


def test_a_camera_holding_96_percent_of_its_reaches_engages_and_keeps_to_the_cap() -> None:
    # Production camera b9666370 (2026-10-12): 314 reaches dropped as shown to the
    # lens against about 13 sent in five hours, about 62 judged reaches an hour.
    every_s = 58.0
    answers = [i % 25 != 24 for i in range(62 * 5)]
    fallback = LensFallback()
    decisions = decide_all(fallback, answers, every_s=every_s)
    # It engages on the twentieth judged reach, about 19 minutes in.
    assert decisions[:19] == ["held"] * 19
    assert decisions[19] == "sent"
    assert "held" not in decisions[19:]
    # Every reach the rule keeps is read, engaged or not.
    assert all(d == "read" for d, held in zip(decisions, answers, strict=True) if not held)
    sent_at = [i * every_s for i, d in enumerate(decisions) if d == "sent"]
    # No hour, wherever it starts, holds more than 20 fallback reads, and the hour
    # after it engaged holds all 20.
    assert max(sum(start <= t < start + HOUR_S for t in sent_at) for start in sent_at) == 20
    assert sum(t < sent_at[0] + HOUR_S for t in sent_at) == 20
    summary = fallback.summary()
    assert summary["held"] == 19
    # About four and a half hours engaged: at most 20 reads in each.
    assert summary["sent"] == len(sent_at)
    assert 80 < summary["sent"] <= 100
    assert summary["capped"] == sum(answers) - 19 - summary["sent"] > 150
    assert summary["held"] + summary["sent"] + summary["capped"] == summary["would_hold"]


@pytest.mark.parametrize(
    "held",
    [
        5,  # the most any labelled mount held of 20 consecutive judged reaches (fridge)
        7,  # all 101 labelled clips replayed as one camera
        13,  # every held reach in the labelled footage packed into one window
        14,  # one short of the threshold
    ],
)
def test_the_labelled_footages_worst_windows_never_engage(held: int) -> None:
    for start in range(0, 41, 4):
        answers = [False] * 60
        answers[start : start + held] = [True] * held
        fallback = LensFallback()
        assert set(decide_all(fallback, answers)) <= {"read", "held"}
        assert fallback.summary()["peak_window_held"] == held


def test_a_shuffled_fourteen_of_twenty_never_engages() -> None:
    for order in itertools.islice(itertools.permutations([True] * 3 + [False] * 3), 20):
        answers = [True] * 11 + list(order) + [False] * 3
        fallback = LensFallback()
        assert "sent" not in decide_all(fallback, answers * 4)


@pytest.mark.parametrize(
    "settings",
    [
        {"window": 0},
        {"engage_held": 21},
        {"engage_held": 0},
        {"release_held": 15},
        {"release_held": -1},
        {"hourly_reads": -1},
    ],
)
def test_impossible_settings_are_refused(settings: dict[str, int]) -> None:
    with pytest.raises(ValueError):
        LensFallbackConfig(**settings)


def test_an_unusable_time_is_refused() -> None:
    with pytest.raises(ValueError):
        LensFallback().decide(True, t=float("nan"))
