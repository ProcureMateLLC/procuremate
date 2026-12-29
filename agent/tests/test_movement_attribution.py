"""Each movement a clip reader reports is answered for by exactly one reach (PM-588)."""

from __future__ import annotations

import math

import pytest

from procuremate_agent.inference.clip import ClipMovement
from procuremate_agent.inference.movement_attribution import MovementAttribution, Sighting

SLACK_S = 1.0
TOLERANCE_S = 0.25
SAME_MOVEMENT_S = 0.5


def _movement(
    direction: str = "removed", name: str = "Rubbing Alcohol", quantity: int = 1
) -> ClipMovement:
    return ClipMovement.model_validate(
        {
            "seconds": 0.0,
            "direction": direction,
            "product": {
                "name": name,
                "brand": "Leader",
                "variant": "",
                "size": "",
                "package_type": "bottle",
                "visible_text": f"LEADER {name}",
                "identity_readable": True,
                "quantity": quantity,
            },
        }
    )


def take(t: float, name: str = "Rubbing Alcohol", quantity: int = 1) -> Sighting:
    return Sighting(t, _movement("removed", name, quantity))


def put_back(t: float, name: str = "Rubbing Alcohol") -> Sighting:
    return Sighting(t, _movement("added", name))


def unsure(t: float) -> Sighting:
    return Sighting(t, _movement("uncertain"))


def key(name: str, entry_t: float) -> tuple[int, float]:
    return ord(name), entry_t


class Camera:
    """One camera's reaches, each read with whatever its clip reported."""

    def __init__(self) -> None:
        self.attribution: MovementAttribution[str] = MovementAttribution(
            slack_s=SLACK_S,
            tolerance_s=TOLERANCE_S,
            same_movement_s=SAME_MOVEMENT_S,
            clip_context_s=5.0,
        )
        # (the reach that published it, the movement), in publication order.
        self.published: list[tuple[str, ClipMovement | None]] = []

    def opened(self, name: str, entry_t: float) -> None:
        self.attribution.track(key(name, entry_t), entry_t=entry_t)

    def closed(self, name: str, entry_t: float, exit_t: float) -> None:
        self.attribution.track(key(name, entry_t), entry_t=entry_t, exit_t=exit_t)

    def read(self, name: str, entry_t: float, exit_t: float, *seen: Sighting) -> list[Sighting]:
        claim = self.attribution.claim(
            key(name, entry_t),
            entry_t=entry_t,
            exit_t=exit_t,
            clip_start_t=entry_t - 2.0,
            clip_end_t=exit_t + 3.0,
            sightings=list(seen),
            context=name,
        )
        self.published.extend((name, sighting.movement) for sighting in claim.own)
        self.published.extend(claim.others)
        return claim.own

    def forget(self, name: str, entry_t: float) -> None:
        self.published.extend(self.attribution.forget(key(name, entry_t)))

    def settle(self, name: str, entry_t: float, exit_t: float) -> None:
        self.published.extend(
            self.attribution.settle(key(name, entry_t), entry_t=entry_t, exit_t=exit_t)
        )

    def publishers(self) -> list[str]:
        return [name for name, _movement in self.published]


def test_a_movement_timed_beyond_the_sent_clip_is_counted_as_outside_the_window() -> None:
    camera = Camera()
    claim = camera.attribution.claim(
        key("A", 10.0),
        entry_t=10.0,
        exit_t=11.0,
        clip_start_t=8.0,
        clip_end_t=14.0,
        sightings=[
            take(10.5),
            take(14.5),
            Sighting(7.5, None),
            Sighting(None, None),
        ],
        context="A",
    )
    # A timed movement beyond the actual footage is dropped; an untimed one stays a question.
    assert claim.outside_window == 2
    assert [sighting.t for sighting in claim.own] == [None, 10.5]


def test_a_reading_with_nothing_outside_its_window_reports_none() -> None:
    claim = Camera().attribution.claim(
        key("A", 10.0),
        entry_t=10.0,
        exit_t=11.0,
        clip_start_t=8.0,
        clip_end_t=14.0,
        sightings=[take(11.0 + SLACK_S)],
        context="A",
    )
    assert claim.outside_window == 0
    assert len(claim.own) == 1


@pytest.mark.parametrize("gap_s", [0.6, 1.0, 2.0])
@pytest.mark.parametrize("share", [0.0, 0.25, 0.5, 0.75, 1.0])
@pytest.mark.parametrize("neighbour_closed", [True, False])
def test_two_reaches_that_both_see_one_movement_publish_it_once(
    gap_s: float, share: float, neighbour_closed: bool
) -> None:
    # The movement lies anywhere from the end of A to the start of B, and both
    # clips report it at the same instant.
    camera = Camera()
    a_exit, b_entry = 11.0, 11.0 + gap_s
    moment = a_exit + share * gap_s
    camera.closed("A", 10.0, a_exit)
    if neighbour_closed:
        camera.closed("B", b_entry, b_entry + 1.0)
    else:
        camera.opened("B", b_entry)  # still in the shelf when A is read
    camera.read("A", 10.0, a_exit, take(moment))
    camera.read("B", b_entry, b_entry + 1.0, take(moment))
    assert camera.publishers() == ["A" if moment - a_exit <= b_entry - moment else "B"]


def test_the_reach_read_first_may_not_know_its_neighbour_yet() -> None:
    # B was reported only after A was read, so A answered for a movement that is
    # nearer B. B's reading of the same movement is a repeat.
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    assert camera.read("A", 10.0, 11.0, take(11.7)) == [take(11.7)]
    camera.closed("B", 11.8, 12.5)
    assert camera.read("B", 11.8, 12.5, take(11.75)) == []


def test_two_takes_of_one_product_by_two_reaches_both_count() -> None:
    camera = Camera()
    camera.closed("A", 9.5, 10.2)
    camera.closed("B", 10.6, 11.4)
    seen = (take(10.0), take(10.9))  # 0.9 s apart, each clip shows both
    assert camera.read("A", 9.5, 10.2, *seen) == [take(10.0)]
    assert camera.read("B", 10.6, 11.4, *seen) == [take(10.9)]
    assert camera.publishers() == ["A", "B"]


def test_two_takes_of_one_product_count_twice_when_the_second_reach_came_late() -> None:
    camera = Camera()
    camera.closed("A", 9.5, 10.2)
    seen = (take(10.0), take(10.9))
    assert camera.read("A", 9.5, 10.2, *seen) == list(seen)
    camera.closed("B", 10.6, 11.4)
    assert camera.read("B", 10.6, 11.4, *seen) == []
    assert len(camera.published) == 2


def test_a_take_and_a_put_back_a_quarter_second_apart_by_two_reaches_both_count() -> None:
    camera = Camera()
    camera.closed("A", 9.6, 10.05)
    camera.closed("B", 10.2, 10.7)
    seen = (take(10.0), put_back(10.25))
    assert camera.read("A", 9.6, 10.05, *seen) == [take(10.0)]
    assert camera.read("B", 10.2, 10.7, *seen) == [put_back(10.25)]
    assert camera.publishers() == ["A", "B"]


def test_a_take_and_put_back_of_one_product_in_one_reach_both_count() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 12.0)
    seen = (take(10.5), put_back(11.5))
    assert camera.read("A", 10.0, 12.0, *seen) == list(seen)


def test_two_takes_of_one_product_in_one_reach_both_count() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 12.0)
    assert camera.read("A", 10.0, 12.0, take(10.5), take(10.8)) == [take(10.5), take(10.8)]


@pytest.mark.parametrize(("a_sees", "b_sees"), [(10.2, 10.3), (10.3, 10.2)])
def test_readings_that_time_one_movement_a_frame_apart_still_count_it_once(
    a_sees: float, b_sees: float
) -> None:
    # Midway between A and B is 10.225. The two clips put the one movement on
    # opposite sides of it, either way round.
    camera = Camera()
    camera.closed("A", 9.6, 10.1)
    camera.closed("B", 10.35, 10.8)
    camera.read("A", 9.6, 10.1, put_back(a_sees))
    camera.read("B", 10.35, 10.8, put_back(b_sees))
    assert len(camera.published) == 1


def test_readings_that_time_one_movement_either_side_of_the_middle_count_it_once() -> None:
    # Half a second apart, each clip timing it inside its own reach. Neither clip
    # shows a second movement where the other put this one, so it is one.
    camera = Camera()
    camera.closed("A", 0.0, 1.0)
    camera.closed("B", 1.5, 2.5)
    camera.read("A", 0.0, 1.0, take(1.0))
    camera.read("B", 1.5, 2.5, take(1.5))
    assert camera.publishers() == ["A"]


def test_a_repeat_is_dropped_once_per_reach() -> None:
    # A answered for one take; B's clip shows that take and a second one.
    camera = Camera()
    camera.closed("A", 9.5, 10.5)
    camera.read("A", 9.5, 10.5, take(10.4))
    camera.closed("B", 10.6, 11.6)
    assert camera.read("B", 10.6, 11.6, take(10.65), take(10.9)) == [take(10.9)]


def test_a_repeat_uses_up_the_quantity_published_not_one_entry() -> None:
    # A published two bottles; B's clip split them into two entries of one,
    # timed on its own side of the middle.
    camera = Camera()
    camera.closed("A", 9.5, 10.5)
    camera.read("A", 9.5, 10.5, take(10.4, quantity=2))
    camera.closed("B", 10.6, 11.6)
    assert camera.read("B", 10.6, 11.6, take(10.6), take(10.65)) == []
    assert len(camera.published) == 1


@pytest.mark.parametrize(("first_quantity", "second_quantity"), [(1, 2), (2, 1)])
@pytest.mark.parametrize("second_t", [10.4, 10.6])
def test_a_quantity_conflict_keeps_the_first_count_and_asks_once(
    first_quantity: int, second_quantity: int, second_t: float
) -> None:
    camera = Camera()
    camera.closed("A", 9.5, 10.5)
    camera.read("A", 9.5, 10.5, take(10.4, quantity=first_quantity))
    camera.closed("B", 10.6, 11.6)
    camera.read("B", 10.6, 11.6, take(second_t, quantity=second_quantity))

    assert camera.published[0] == ("A", _movement(quantity=first_quantity))
    assert len(camera.published) == 2
    publisher, question = camera.published[1]
    assert publisher == "B"
    assert question is not None and question.direction == "uncertain"
    assert question.product is None

    # More clips disagreeing about the same proposal do not add more deltas
    # or repeated questions. Staff already have one unresolved question.
    camera.closed("C", 10.7, 11.7)
    camera.read("C", 10.7, 11.7, take(10.65, quantity=second_quantity))
    assert len(camera.published) == 2


def test_matching_split_quantities_from_a_known_owner_do_not_need_review() -> None:
    camera = Camera()
    camera.closed("A", 0.2, 0.5)
    camera.read("A", 0.2, 0.5, take(0.4, quantity=2))
    camera.closed("B", 1.2, 1.5)
    camera.read("B", 1.2, 1.5, take(0.35), take(0.45))
    assert camera.published == [("A", _movement(quantity=2))]


def test_a_different_product_or_direction_is_not_a_repeat() -> None:
    camera = Camera()
    camera.closed("A", 9.5, 10.5)
    camera.read("A", 9.5, 10.5, take(10.8))
    camera.closed("B", 10.9, 11.6)
    seen = (take(10.95, name="Mouthwash"), put_back(11.0))
    assert camera.read("B", 10.9, 11.6, *seen) == list(seen)


def test_another_product_moving_nearby_does_not_make_a_repeat_a_second_movement() -> None:
    # A puts a bottle back and B takes mouthwash. The clips time the put-back
    # 0.3 s apart and the take 0.2 s apart. The mouthwash A's clip saw near
    # B's put-back is not another reading of the put-back.
    camera = Camera()
    camera.closed("A", 1.0, 2.0)
    camera.closed("B", 3.0, 4.0)
    camera.read("A", 1.0, 2.0, put_back(2.3), take(2.75, name="Mouthwash"))
    camera.read("B", 3.0, 4.0, put_back(2.6), take(2.95, name="Mouthwash"))
    assert camera.published == [("A", _movement("added")), ("B", _movement(name="Mouthwash"))]


@pytest.mark.parametrize(
    ("a_saw", "b_saw"),
    [
        pytest.param((2.0, 3.25), (1.7, 2.95), id="each-clip-sees-both"),
        pytest.param((2.2,), (1.85, 3.1), id="first-take-timed-early"),
    ],
)
def test_two_takes_of_one_product_count_twice_however_far_apart_the_clips_time_them(
    a_saw: tuple[float, ...], b_saw: tuple[float, ...]
) -> None:
    # Reads of one clip timed one movement up to 0.6 s apart: B's clip times
    # the first take 0.3-0.35 s away from A's, beyond a clip frame.
    camera = Camera()
    camera.closed("A", 1.0, 2.0)
    camera.closed("B", 3.2, 4.0)
    camera.read("A", 1.0, 2.0, *(take(t) for t in a_saw))
    camera.read("B", 3.2, 4.0, *(take(t) for t in b_saw))
    assert camera.publishers() == ["A", "B"]


@pytest.mark.parametrize(("b_saw", "asked"), [(2.7, False), (3.1, True)])
def test_a_repeat_that_rests_only_on_each_clip_leaving_out_the_other_asks_staff(
    b_saw: float, asked: bool
) -> None:
    # A's clip shows one take at 2.2 s and B's one take, and neither shows the
    # other's. Two clips time one movement at most about half a second apart:
    # beyond that B's may be a second take, so A's count stands and staff are
    # asked once.
    camera = Camera()
    camera.closed("A", 1.0, 2.0)
    camera.closed("B", 3.4, 4.4)
    camera.read("A", 1.0, 2.0, take(2.2))
    assert camera.read("B", 3.4, 4.4, take(b_saw)) == []
    assert camera.publishers() == (["A", "B"] if asked else ["A"])
    if asked:
        question = camera.published[1][1]
        assert question is not None and question.direction == "uncertain"
        assert question.product is None


def test_a_broken_sighting_where_the_neighbour_saw_the_movement_may_be_that_movement() -> None:
    # B's clip broke the movement it timed where A saw a take; it may be its
    # reading of that take, so B's own take is a second one.
    camera = Camera()
    camera.closed("A", 1.0, 2.0)
    camera.closed("B", 3.4, 4.4)
    camera.read("A", 1.0, 2.0, take(2.2))
    assert camera.read("B", 3.4, 4.4, Sighting(2.2, None), take(3.1)) == [take(3.1)]
    assert camera.publishers() == ["A", "B"]


@pytest.mark.parametrize(
    "neighbour_saw",
    [
        pytest.param((unsure(0.4),), id="uncertain"),
        pytest.param((take(0.4, name="Isopropyl Alcohol"),), id="renamed"),
        pytest.param((take(0.35), take(0.45)), id="split"),
        pytest.param((put_back(0.6),), id="other direction"),
    ],
)
def test_what_a_reach_read_first_answered_for_is_its_however_a_neighbour_reads_it(
    neighbour_saw: tuple[Sighting, ...],
) -> None:
    camera = Camera()
    camera.closed("A", 0.2, 0.5)
    camera.read("A", 0.2, 0.5, take(0.4, quantity=2))
    camera.closed("B", 1.2, 1.5)
    assert camera.read("B", 1.2, 1.5, *neighbour_saw) == []
    assert camera.publishers() == ["A"]


def test_movements_in_the_clips_lead_and_trail_are_kept() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    assert camera.read("A", 10.0, 11.0, put_back(8.9), take(12.1)) == [put_back(8.9), take(12.1)]


def test_a_reach_still_to_be_read_answers_for_what_is_nearer_it() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.opened("B", 11.5)
    assert camera.read("A", 10.0, 11.0, take(11.3)) == []
    assert camera.read("B", 11.5, 12.0, take(11.35)) == [take(11.35)]
    assert camera.publishers() == ["B"]


def test_a_tie_goes_to_the_reach_being_read() -> None:
    # A is still in the shelf (a hand steadying itself) when B, inside A's
    # reach, is read. A is later set aside and never read: the take is B's.
    camera = Camera()
    camera.opened("A", 0.0)
    camera.closed("B", 1.0, 2.0)
    assert camera.read("B", 1.0, 2.0, take(1.5)) == [take(1.5)]
    camera.forget("A", 0.0)
    camera.closed("R", 3.0, 4.0)
    assert camera.read("R", 3.0, 4.0, take(1.5), take(3.5, name="Mouthwash")) == [
        take(3.5, name="Mouthwash")
    ]
    assert camera.publishers() == ["B", "R"]


def test_a_movement_left_to_a_reach_that_is_never_read_goes_back_to_the_reading() -> None:
    camera = Camera()
    camera.closed("A", 0.2, 0.9)
    camera.closed("B", 1.1, 1.5)
    assert camera.read("B", 1.1, 1.5, take(0.8)) == []
    camera.forget("A", 0.2)
    assert camera.publishers() == ["B"]


def test_a_movement_the_nearer_reach_did_not_see_is_published_by_the_reading_that_did() -> None:
    camera = Camera()
    camera.closed("B", 0.0, 0.5)
    camera.opened("A", 1.0)  # still in the shelf when B is read
    assert camera.read("B", 0.0, 0.5, take(1.2)) == []
    assert camera.read("A", 1.0, 1.05, put_back(2.5, name="Mouthwash")) == [
        put_back(2.5, name="Mouthwash")
    ]
    assert camera.published == [("A", _movement("added", "Mouthwash")), ("B", _movement())]


def test_what_was_left_to_a_reach_is_its_own_when_its_reading_shows_it() -> None:
    camera = Camera()
    camera.closed("B", 0.0, 0.5)
    camera.closed("A", 1.0, 1.5)
    camera.read("B", 0.0, 0.5, take(1.2))
    assert camera.read("A", 1.0, 1.5, unsure(1.3)) == [unsure(1.3)]
    assert camera.publishers() == ["A"]


def test_a_reach_whose_window_is_known_is_judged_by_it() -> None:
    camera = Camera()
    camera.opened("A", 0.0)
    camera.closed("A", 0.0, 0.5)  # the segmenter saw the hand stay out
    camera.closed("B", 2.0, 3.0)
    assert camera.read("B", 2.0, 3.0, take(1.4)) == [take(1.4)]


@pytest.mark.parametrize("settled_first", [True, False])
def test_a_reach_settled_without_its_reading_answers_for_its_moment(settled_first: bool) -> None:
    # A's clip could not be read and staff are asked; B's clip shows A's take.
    # One action stays one question, never a question and a change.
    camera = Camera()
    camera.closed("A", 0.2, 0.5)
    camera.closed("B", 1.2, 1.5)
    if settled_first:
        camera.settle("A", 0.2, 0.5)
        camera.read("B", 1.2, 1.5, take(0.4))
    else:
        camera.read("B", 1.2, 1.5, take(0.4))
        camera.settle("A", 0.2, 0.5)
    assert camera.published == []


def test_a_reading_whose_every_movement_broke_answers_for_its_moment() -> None:
    camera = Camera()
    camera.closed("A", 0.2, 0.5)
    assert camera.read("A", 0.2, 0.5, Sighting(0.4, None)) == [Sighting(0.4, None)]
    camera.closed("B", 1.2, 1.5)
    assert camera.read("B", 1.2, 1.5, take(0.4)) == []


def test_abandoning_hands_back_what_was_left_to_a_reach_not_read_yet() -> None:
    # The camera resets while B is still in the shelf: A's reading of the take
    # nearer B is handed back once for the caller to count, and never published.
    camera = Camera()
    camera.closed("A", 1.0, 2.0)
    camera.opened("B", 3.0)
    assert camera.read("A", 1.0, 2.0, take(2.9)) == []
    assert camera.attribution.abandon() == [("A", _movement())]
    assert camera.attribution.abandon() == []
    camera.forget("B", 3.0)
    assert camera.published == []


def test_a_reach_that_will_never_be_read_answers_for_nothing() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.opened("B", 11.5)
    camera.forget("B", 11.5)
    assert camera.read("A", 10.0, 11.0, take(11.3)) == [take(11.3)]


def test_unusable_sightings_come_back_only_to_the_reach_they_could_be() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.closed("B", 11.5, 12.0)
    broken = [Sighting(10.5, None), Sighting(11.8, None), Sighting(None, None)]
    assert camera.read("A", 10.0, 11.0, *broken) == [Sighting(None, None), Sighting(10.5, None)]
    assert camera.read("B", 11.5, 12.0) == []
    assert len(camera.published) == 2


@pytest.mark.parametrize("owner_read_first", [False, True])
def test_an_invalid_neighbor_sighting_becomes_review_when_the_owner_sees_nothing(
    owner_read_first: bool,
) -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.closed("B", 11.5, 12.0)
    if owner_read_first:
        camera.read("B", 11.5, 12.0)
    camera.read("A", 10.0, 11.0, Sighting(11.8, None), Sighting(11.8, None))
    if not owner_read_first:
        assert camera.published == []
        camera.read("B", 11.5, 12.0)
    assert camera.publishers() == ["A"]
    question = camera.published[0][1]
    # A direct malformed result is represented by None; the deferred path
    # returns the equivalent uncertain movement through Claim.others.
    assert question is None or (question.direction == "uncertain" and question.product is None)


@pytest.mark.parametrize("owner_result", [take(11.8), Sighting(11.8, None)])
def test_an_invalid_neighbor_sighting_does_not_duplicate_the_owners_answer(
    owner_result: Sighting,
) -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.closed("B", 11.5, 12.0)
    camera.read("A", 10.0, 11.0, Sighting(11.8, None))
    camera.read("B", 11.5, 12.0, owner_result)
    assert camera.publishers() == ["B"]


def test_an_invalid_neighbor_sighting_survives_forgetting_its_owner() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.opened("B", 11.5)
    camera.read("A", 10.0, 11.0, Sighting(11.8, None))
    camera.attribution.prune(oldest_entry_t=100.0)
    camera.forget("B", 11.5)
    assert camera.publishers() == ["A"]
    question = camera.published[0][1]
    assert question is not None and question.direction == "uncertain"
    assert question.product is None
    camera.forget("B", 11.5)
    assert len(camera.published) == 1


def test_settling_an_invalid_sightings_owner_does_not_add_a_second_question() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.opened("B", 11.5)
    camera.read("A", 10.0, 11.0, Sighting(11.8, None))
    # settle means the caller already asked staff or decided this was no action.
    camera.settle("B", 11.5, 12.0)
    assert camera.published == []


def test_reaches_are_forgotten_once_nothing_still_to_come_can_be_near_them() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.read("A", 10.0, 11.0, take(10.5))
    camera.closed("B", 12.5, 13.0)  # still to be read
    camera.attribution.prune(oldest_entry_t=100.0)
    assert len(camera.attribution) == 2
    assert camera.read("B", 12.5, 13.0, take(10.5 + SLACK_S)) == []  # A's take, repeated
    camera.attribution.prune(oldest_entry_t=100.0)
    assert len(camera.attribution) == 0


def test_a_reach_is_not_forgotten_while_a_later_one_could_still_start_near_it() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    camera.read("A", 10.0, 11.0)
    camera.attribution.prune(oldest_entry_t=16.5)
    assert len(camera.attribution) == 1
    camera.attribution.prune(oldest_entry_t=17.5)
    assert len(camera.attribution) == 0


def test_an_overlapping_clip_keeps_its_first_reading_while_a_late_neighbour_waits() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    assert camera.read("A", 10.0, 11.0, take(13.5)) == [take(13.5)]
    camera.closed("B", 15.0, 16.0)
    camera.attribution.prune(oldest_entry_t=100.0)
    assert len(camera.attribution) == 2
    assert camera.read("B", 15.0, 16.0, take(13.5)) == []
    assert camera.publishers() == ["A"]
    camera.attribution.prune(oldest_entry_t=100.0)
    assert len(camera.attribution) == 0


def test_a_reading_is_not_forgotten_while_a_movement_it_left_is_undecided() -> None:
    camera = Camera()
    camera.closed("B", 0.0, 0.5)
    camera.opened("A", 1.0)
    camera.read("B", 0.0, 0.5, take(1.2))
    camera.attribution.prune(oldest_entry_t=100.0)
    camera.forget("A", 1.0)
    assert camera.publishers() == ["B"]


def test_clip_label_rounding_cannot_expire_a_neighbours_first_count_proposal() -> None:
    camera = Camera()
    camera.closed("A", 10.0, 11.0)
    assert camera.read("A", 10.0, 11.0, take(14.04)) == [take(14.04)]
    camera.closed("B", 17.02, 18.0)
    camera.attribution.prune(oldest_entry_t=100.0)
    camera.read("B", 17.02, 18.0, take(15.02))
    # The timing disagreement may ask for review, but must not add another take.
    assert [movement.direction for _, movement in camera.published if movement is not None] == [
        "removed",
        "uncertain",
    ]


def test_a_reach_already_read_is_not_moved_settled_or_forgotten() -> None:
    camera = Camera()
    camera.closed("A", 0.0, 1.0)
    camera.read("A", 0.0, 1.0, take(0.5))
    camera.closed("A", 0.0, math.inf)
    camera.forget("A", 0.0)
    camera.settle("A", 0.0, 1.0)
    # A keeps the window it was read with, so a take at 1.15 is nearer B.
    camera.closed("B", 1.2, 2.0)
    assert camera.read("B", 1.2, 2.0, take(1.15, name="Mouthwash")) == [
        take(1.15, name="Mouthwash")
    ]


def test_the_slack_and_tolerances_are_validated() -> None:
    with pytest.raises(ValueError):
        MovementAttribution(slack_s=-1.0, tolerance_s=0.25, same_movement_s=0.5, clip_context_s=5.0)
    with pytest.raises(ValueError):
        MovementAttribution(
            slack_s=1.0, tolerance_s=float("nan"), same_movement_s=0.5, clip_context_s=5.0
        )
    with pytest.raises(ValueError):
        MovementAttribution(slack_s=1.0, tolerance_s=0.25, same_movement_s=-0.5, clip_context_s=5.0)
    with pytest.raises(ValueError):
        MovementAttribution(
            slack_s=1.0, tolerance_s=0.25, same_movement_s=0.5, clip_context_s=float("nan")
        )


@pytest.mark.parametrize("bounds", [(float("nan"), 14.0), (8.0, float("inf")), (14.0, 8.0)])
def test_invalid_clip_bounds_are_refused(bounds: tuple[float, float]) -> None:
    with pytest.raises(ValueError, match="clip bounds"):
        Camera().attribution.claim(
            key("A", 10.0),
            entry_t=10.0,
            exit_t=11.0,
            clip_start_t=bounds[0],
            clip_end_t=bounds[1],
            sightings=[take(10.5)],
            context="A",
        )


@pytest.mark.parametrize("seconds, kept", [(6.0, True), (6.01, False)])
def test_clip_bounds_allow_only_the_clouds_frame_label_rounding(seconds: float, kept: bool) -> None:
    claim = Camera().attribution.claim(
        key("A", 2.0),
        entry_t=2.0,
        exit_t=3.0,
        clip_start_t=0.0,
        clip_end_t=5.951,
        sightings=[take(seconds)],
        context="A",
    )
    assert claim.own == ([take(seconds)] if kept else [])
    assert claim.outside_window == (0 if kept else 1)


def _read_as(
    direction: str,
    name: str,
    brand: str,
    variant: str = "",
    size: str = "",
    package_type: str = "bottle",
) -> ClipMovement:
    label = " ".join(part for part in (brand, name, variant, size) if part)
    return ClipMovement.model_validate(
        {
            "seconds": 0.0,
            "direction": direction,
            "product": {
                "name": name,
                "brand": brand,
                "variant": variant,
                "size": size,
                "package_type": package_type,
                "visible_text": label,
                "identity_readable": True,
                "quantity": 1,
            },
        }
    )


@pytest.mark.parametrize(
    ("a_read", "b_read"),
    [
        # Each pair is one product as two clips of one run named it (R1-V3 replies).
        pytest.param(
            ("listerine total care", "listerine", "alcohol free"),
            ("total care", "listerine", "alcohol free"),
            id="brand-in-the-name",
        ),
        pytest.param(
            ("rubbing alcohol", "leader", "91%", ""),
            ("rubbing alcohol", "leader", "91%", "16 fl oz (1 pt) 473 ml"),
            id="size-read-by-one-clip",
        ),
        pytest.param(
            ("rubbing alcohol 91%", "leader", "", ""),
            ("rubbing alcohol", "leader", "91%", ""),
            id="variant-in-the-name",
        ),
        pytest.param(
            ("listerine", "listerine", "total care"),
            ("listerine total care", "listerine", "total care"),
            id="name-in-the-variant",
        ),
        pytest.param(
            ("toothpaste tablets", "the humble co", "", "", "jar"),
            ("toothpaste tablets", "the humble co.", "", "", "bottle"),
            id="punctuation-and-container",
        ),
    ],
)
def test_one_movement_two_clips_name_differently_is_counted_once(
    a_read: tuple[str, ...], b_read: tuple[str, ...]
) -> None:
    # Each clip timed the take inside its own reach, either side of the middle.
    camera = Camera()
    camera.closed("A", 0.0, 1.0)
    camera.closed("B", 1.5, 2.5)
    camera.read("A", 0.0, 1.0, Sighting(1.0, _read_as("removed", *a_read)))
    camera.read("B", 1.5, 2.5, Sighting(1.5, _read_as("removed", *b_read)))
    assert camera.publishers() == ["A"]


@pytest.mark.parametrize(
    ("a_read", "b_read"),
    [
        # The room stocks both; "alcohol free" is the difference, not an unread field.
        pytest.param(
            ("total care", "listerine", ""),
            ("total care", "listerine", "alcohol free"),
            id="total-care-vs-alcohol-free",
        ),
        pytest.param(
            ("anticavity oral rinse", "therabreath", "", "16 fl oz"),
            ("anticavity oral rinse", "therabreath", "", "33.8 fl oz"),
            id="two-sizes-both-read",
        ),
        pytest.param(
            ("rubbing alcohol", "leader", "91%"),
            ("isopropyl alcohol", "equate", "70%"),
            id="different-product",
        ),
    ],
)
def test_lookalike_products_in_neighbouring_reaches_both_count(
    a_read: tuple[str, ...], b_read: tuple[str, ...]
) -> None:
    camera = Camera()
    camera.closed("A", 0.0, 1.0)
    camera.closed("B", 1.5, 2.5)
    camera.read("A", 0.0, 1.0, Sighting(1.0, _read_as("removed", *a_read)))
    camera.read("B", 1.5, 2.5, Sighting(1.5, _read_as("removed", *b_read)))
    assert camera.publishers() == ["A", "B"]


def test_a_second_take_after_a_drifted_repeat_still_counts() -> None:
    # B's clip saw A's take again under another name, then its own take of the
    # same product. The drifted repeat uses up A's take, so B's take is new: read
    # as another movement, it was taken for A's take and lost (or asked about).
    camera = Camera()
    camera.closed("A", 0.0, 1.0)
    camera.closed("B", 1.5, 2.5)
    exact = ("rubbing alcohol", "leader", "91%")
    camera.read("A", 0.0, 1.0, Sighting(1.0, _read_as("removed", *exact)))
    camera.read(
        "B",
        1.5,
        2.5,
        Sighting(1.0, _read_as("removed", "rubbing alcohol 91%", "leader", "")),
        Sighting(2.0, _read_as("removed", *exact)),
    )
    published = [
        (name, movement.direction, movement.product.name if movement.product else None)
        for name, movement in camera.published
        if movement is not None
    ]
    assert published == [
        ("A", "removed", "rubbing alcohol"),
        ("B", "removed", "rubbing alcohol"),
    ]
