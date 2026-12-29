"""Which reach on one camera answers for each movement a clip reader reports (PM-588).

A reach's clip runs from two seconds before it to three after it, and the
reader reports every movement anywhere in the clip, timed. Two reaches less
than a few seconds apart therefore see each other's movements, and keeping
whatever the model timed within a second of each reach counted one take twice
whenever a neighbour was that close: two takes in a row published three
results, and a take with a put-back a quarter second later published four.

Each movement belongs to the reach nearest it in time, so two neighbours split
the gap between them at its middle; a tie goes to the reach being read. A
reach's own clip is the best view of what is nearest it, so:

- A movement nearer a reach not read yet is left to that reach. If that reach is
  never read (its hand was only steadying itself, or its recorder was dropped)
  or its reading shows nothing near the movement, the reading that saw it
  publishes it after all. Leaving a movement to a neighbour never loses it.
- A movement nearer a reach already read is that reach's when its reading
  answered for anything within the slack of it, however differently the two
  clips read it. Different totals for a repeated product retain the first
  count proposal and ask staff once; equivalent quantity splits do not.
- A reach settled without a reading of its own answers for everything nearest
  it: its reading failed and staff are asked once, its hand was showing a
  product to the camera, or every movement its reading reported was broken.
- A movement nearest this reach repeats one a neighbour already published (the
  neighbour was read before this reach was reported, or the two clips timed one
  movement either side of the middle) when it is the same movement of the same
  product within the slack, and either it is about as near this reach as the
  neighbour or neither reading saw that movement again where the other saw it
  (another product moving there is not that movement). A repeat uses up the
  quantity published, so a quantity split in two by one clip is still one
  movement, and a second take seen by both clips still counts.
- Two clips can time one movement further apart than a clip frame: reads of
  one clip differ by up to about half a second (``same_movement_s``). A repeat
  the two clips timed further apart than that rests only on each clip leaving
  out the other's movement, and may be a second take: like different totals,
  it retains the first count proposal and asks staff once.

Two readings name the same product when brand, name and variant hold the same
words however each clip split them, the package is the same (a jar is a
bottle), and the sizes agree when both clips read one. The room-catalog row a
reading picked is never consulted: the reader's choice flips between lookalike
rows (Total Care against Total Care Alcohol Free) from one clip to the next.
"""

from __future__ import annotations

import math
import re
import threading
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Generic, TypeVar

from procuremate_agent.inference.clip import ClipMovement
from procuremate_agent.inference.semantic_observation import ObservedProduct, normalize_label

# (recorder key, the reach's entry instant when its recorder opened)
C = TypeVar("C")
ReachKey = tuple[int, float]
_EPSILON = 1e-6
# The cloud labels frame times to one decimal; an answer can name that rounded
# instant even though the transmitted frame's timestamp has three decimals.
_CLIP_LABEL_ROUNDING_S = 0.05


@dataclass(frozen=True)
class Sighting:
    """One movement as one clip reported it.

    ``t`` is the capture-clock instant the reader gave it, or None when it gave
    no usable time; ``movement`` is None when the movement broke the contract.
    Either way it cannot publish a count; its owner asks for review instead.
    """

    t: float | None
    movement: ClipMovement | None


@dataclass(frozen=True)
class Claim(Generic[C]):  # noqa: UP046 -- runtime also supports Python 3.10/3.11
    """What one reading publishes.

    ``own`` is published as the reach that was read, in time order; an unusable
    sighting in it becomes a review question. ``others`` are movements other
    readings left to this reach that its own reading did not show, each to be
    published as the reading that saw it. ``outside_window`` counts the timed
    sightings dropped for lying beyond the frames actually sent to the reader.
    """

    own: list[Sighting]
    others: list[tuple[C, ClipMovement]]
    outside_window: int = 0


@dataclass
class _Reach:
    entry_t: float
    # A reach still in the shelf answers for everything after its entry.
    exit_t: float = math.inf
    read: bool = False
    # Settled without a reading of its own: it answers for everything nearest it.
    settled: bool = False
    # When its own reading showed a movement nearest it, published or repeated.
    answered: list[float] = field(default_factory=list)

    def distance(self, t: float) -> float:
        return max(0.0, self.entry_t - t, t - self.exit_t)


@dataclass(frozen=True)
class _Reader(Generic[C]):  # noqa: UP046 -- runtime also supports Python 3.10/3.11
    """One reading: its reach, that reach's window, every timed sighting, its context."""

    key: ReachKey
    entry_t: float
    exit_t: float
    seen: tuple[Sighting, ...]
    context: C

    def distance(self, t: float) -> float:
        return max(0.0, self.entry_t - t, t - self.exit_t)


@dataclass
class _Published(Generic[C]):  # noqa: UP046 -- runtime also supports Python 3.10/3.11
    reader: _Reader[C]
    t: float
    movement: ClipMovement
    # How much of it each later reading has matched as a repeat, by reach.
    matched: dict[ReachKey, int] = field(default_factory=dict)
    # Readings that matched it although the two clips timed it further apart
    # than one movement can be: only each clip leaving out the other's says so.
    unconfirmed: set[ReachKey] = field(default_factory=set)
    questioned: bool = False


@dataclass(frozen=True)
class _Left(Generic[C]):  # noqa: UP046 -- runtime also supports Python 3.10/3.11
    """A movement a reading left to ``owner``, the nearer reach, until it is read."""

    reader: _Reader[C]
    owner: ReachKey
    t: float
    movement: ClipMovement


def _quantity(movement: ClipMovement) -> int:
    return movement.product.quantity if movement.product is not None else 1


def _uncertain() -> ClipMovement:
    """A review question with no invented product, direction or quantity."""
    return ClipMovement(seconds=0.0, direction="uncertain", product=None)


_WORD = re.compile(r"[0-9]+(?:[.,][0-9]+)?|[^\W\d_]+")
# One rigid container either way, as the camera unit gate folds them (#920).
_CONTAINER = {"jar": "bottle"}


def _words(*parts: str) -> frozenset[str]:
    return frozenset(_WORD.findall(normalize_label(" ".join(parts))))


def _one_product(left: ObservedProduct, right: ObservedProduct) -> bool:
    """Two clips' readings of one label, however each split it across the fields.

    Two clips of one movement name its product differently a third of the time
    (R1-V3 replies, 2026-10-11): the brand repeated in the name or not, "91%"
    as the name or the variant, a size read by one clip only, "co." or "co".
    The words of brand, name and variant must be the same set: a word one
    reading has and the other lacks ("alcohol free") is another product, never
    an unread field. A size only one clip read does not tell them apart.
    """
    if left.identity_key() == right.identity_key():
        return True
    package = _CONTAINER.get(left.package_type, left.package_type)
    if package != _CONTAINER.get(right.package_type, right.package_type):
        return False
    if left.size and right.size and _words(left.size) != _words(right.size):
        return False
    return _words(left.brand, left.name, left.variant) == _words(
        right.brand, right.name, right.variant
    )


def _same(left: ClipMovement, right: ClipMovement) -> bool:
    """Two readings of one movement: the same way, and the same product or none."""
    if left.direction != right.direction:
        return False
    if left.product is None or right.product is None:
        return left.product is right.product
    return _one_product(left.product, right.product)


class MovementAttribution(Generic[C]):  # noqa: UP046 -- runtime also supports Python 3.10/3.11
    """One camera's reaches, and what each has published, for its clip readings.

    ``C`` is how a reading publishes a movement as its own reach: the caller's.

    The frame loop reports reaches as they open, move, close, are settled or are
    set aside; the reading worker claims each clip's movements. One lock serves
    both. Whatever a call returns is for the caller to publish.
    """

    def __init__(
        self, *, slack_s: float, tolerance_s: float, same_movement_s: float, clip_context_s: float
    ) -> None:
        # How far apart two readings may time a repeated movement.
        if not math.isfinite(slack_s) or slack_s < 0:
            raise ValueError("slack_s must be finite and non-negative")
        # One clip frame: a movement about as near two reaches, or two readings
        # of one moment.
        if not math.isfinite(tolerance_s) or tolerance_s < 0:
            raise ValueError("tolerance_s must be finite and non-negative")
        # Two clips can time one movement this far apart, which is more than a
        # frame: the model's timing varies from one read to the next.
        if not math.isfinite(same_movement_s) or same_movement_s < 0:
            raise ValueError("same_movement_s must be finite and non-negative")
        if not math.isfinite(clip_context_s) or clip_context_s < 0:
            raise ValueError("clip_context_s must be finite and non-negative")
        self._slack_s = slack_s
        self._tolerance_s = tolerance_s
        self._same_movement_s = same_movement_s
        # Two clips can overlap by their lead + trail even when their hands do
        # not overlap. Keep the first reading until a delayed neighbour answers.
        self._retention_s = max(2 * slack_s, clip_context_s + slack_s + 2 * _CLIP_LABEL_ROUNDING_S)
        self._reaches: dict[ReachKey, _Reach] = {}
        self._published: list[_Published[C]] = []
        self._left: list[_Left[C]] = []
        self._lock = threading.Lock()

    def __len__(self) -> int:
        """How many reaches are remembered."""
        with self._lock:
            return len(self._reaches)

    def track(self, key: ReachKey, *, entry_t: float, exit_t: float = math.inf) -> None:
        """Where a reach that may be read is now; ``exit_t`` is infinite while it is open."""
        with self._lock:
            reach = self._reaches.get(key)
            if reach is None:
                self._reaches[key] = _Reach(entry_t, exit_t)
            elif not reach.read:
                reach.entry_t, reach.exit_t = entry_t, exit_t

    def forget(self, key: ReachKey) -> list[tuple[C, ClipMovement]]:
        """The reach will never be read: what was left to it goes back to whoever saw it."""
        with self._lock:
            reach = self._reaches.get(key)
            if reach is None or reach.read:
                return []
            del self._reaches[key]
            return self._pass_on(key)

    def settle(
        self, key: ReachKey, *, entry_t: float, exit_t: float
    ) -> list[tuple[C, ClipMovement]]:
        """The reach's action was decided without its reading: nearest it is answered for."""
        with self._lock:
            reach = self._reaches.get(key)
            if reach is not None and reach.read:
                return []
            self._reaches[key] = _Reach(entry_t, exit_t, read=True, settled=True)
            return self._pass_on(key)

    def abandon(self) -> list[tuple[C, ClipMovement]]:
        """No reach will be read from now on: hand back, unpublished, what was left to one.

        Each was read through a neighbour's clip and waited for a nearer reach
        that will now never answer for it; the caller counts it as lost.
        """
        with self._lock:
            left, self._left = self._left, []
            return [(item.reader.context, item.movement) for item in left]

    def prune(self, *, oldest_entry_t: float) -> None:
        """Forget read reaches that no reach still to be read or reported can be near.

        ``oldest_entry_t`` is the earliest entry a reach reported from now on can
        have: the start of the pose history.
        """
        with self._lock:
            near = self._retention_s
            waiting = [reach.entry_t for reach in self._reaches.values() if not reach.read]
            leaving = {left.reader.key for left in self._left}
            done = {
                key
                for key, reach in self._reaches.items()
                if reach.read
                and key not in leaving
                and reach.exit_t + near < oldest_entry_t
                and all(entry_t > reach.exit_t + near for entry_t in waiting)
            }
            self._reaches = {key: r for key, r in self._reaches.items() if key not in done}
            self._published = [p for p in self._published if p.reader.key not in done]

    def claim(
        self,
        key: ReachKey,
        *,
        entry_t: float,
        exit_t: float,
        clip_start_t: float,
        clip_end_t: float,
        sightings: Sequence[Sighting],
        context: C,
    ) -> Claim[C]:
        """What this reach's reading publishes. The reach counts as read from now on.

        The reader sees the whole clip, including its lead and trail. A product
        crossing can be later than the tracked hand, so the sent frames bound
        valid times; the hand windows only decide which reach owns a movement.
        A timed unusable sighting follows the same ownership path as a valid
        one. If its nearer owner cannot answer for it, it becomes a question
        in the context that saw it, never a guessed inventory movement.
        """
        if (
            not math.isfinite(clip_start_t)
            or not math.isfinite(clip_end_t)
            or clip_end_t < clip_start_t
        ):
            raise ValueError("clip bounds must be finite and ordered")
        earliest = clip_start_t - _CLIP_LABEL_ROUNDING_S - _EPSILON
        latest = clip_end_t + _CLIP_LABEL_ROUNDING_S + _EPSILON
        with self._lock:
            reach = self._reaches[key] = _Reach(entry_t, exit_t)
            reader = _Reader(
                key,
                entry_t,
                exit_t,
                tuple(
                    seen
                    for seen in sightings
                    if seen.t is not None and earliest <= seen.t <= latest
                ),
                context,
            )
            own: list[Sighting] = []
            outside_window = 0
            for sighting in sorted(
                sightings, key=lambda seen: -math.inf if seen.t is None else seen.t
            ):
                if sighting.t is None:
                    own.append(sighting)
                elif not earliest <= sighting.t <= latest:
                    outside_window += 1
                    continue
                elif sighting.movement is None:
                    if self._resolve(reader, sighting.t, _uncertain()):
                        own.append(sighting)
                elif self._resolve(reader, sighting.t, sighting.movement):
                    own.append(sighting)
            reach.read = True
            # A reading whose every movement broke is one question for the reach.
            reach.settled = bool(own) and all(seen.movement is None for seen in own)
            return Claim(own, self._pass_on(key) + self._questions(reader), outside_window)

    def _pass_on(self, owner: ReachKey) -> list[tuple[C, ClipMovement]]:
        """Decide again, as the reading that saw it, each movement left to ``owner``."""
        left = sorted((item for item in self._left if item.owner == owner), key=lambda i: i.t)
        self._left = [item for item in self._left if item.owner != owner]
        result = [
            (item.reader.context, item.movement)
            for item in left
            if self._resolve(item.reader, item.t, item.movement)
        ]
        # Compare after all entries in this reading: two entries of one may
        # agree with the owner's single entry of two.
        for reader in {item.reader.key: item.reader for item in left}.values():
            result.extend(self._questions(reader))
        return result

    def _resolve(self, reader: _Reader[C], t: float, movement: ClipMovement) -> bool:
        """Whether ``reader`` publishes this movement now; it may be left to a nearer reach."""
        if (
            movement.direction == "uncertain"
            and movement.product is None
            and self._has_question(reader)
        ):
            return False
        own = self._reaches.setdefault(reader.key, _Reach(reader.entry_t, reader.exit_t, read=True))
        owner = self._nearest(t, reader.key)
        if owner == reader.key:
            own.answered.append(t)
            if self._repeat(reader, t, movement):
                return False
        else:
            other = self._reaches[owner]
            if not other.read:
                self._left.append(_Left(reader, owner, t, movement))
                return False
            if (
                other.settled
                or self._repeat(reader, t, movement, owner=owner)
                or self._answered_near(other, reader, t)
            ):
                return False
        self._published.append(_Published(reader, t, movement))
        return True

    def _nearest(self, t: float, prefer: ReachKey) -> ReachKey:
        """The reach nearest ``t``; a tie goes to ``prefer``, the reach being read."""
        return min(
            self._reaches,
            key=lambda key: (
                self._reaches[key].distance(t),
                key != prefer,
                self._reaches[key].entry_t,
                key,
            ),
        )

    def _answered_near(self, other: _Reach, reader: _Reader[C], t: float) -> bool:
        """Whether a read reach, or any other reading, already answered for this moment."""
        return any(
            abs(answered - t) <= self._slack_s + _EPSILON for answered in other.answered
        ) or any(
            published.reader.key != reader.key
            and abs(published.t - t) <= self._tolerance_s + _EPSILON
            for published in self._published
        )

    def _repeat(
        self, reader: _Reader[C], t: float, movement: ClipMovement, *, owner: ReachKey | None = None
    ) -> bool:
        """Whether a neighbour already published this movement; a repeat uses up its quantity."""
        for published in sorted(self._published, key=lambda earlier: abs(earlier.t - t)):
            if (
                published.reader.key == reader.key
                or abs(published.t - t) > self._slack_s + _EPSILON
                or not _same(published.movement, movement)
                or (
                    published.reader.key != owner
                    and published.matched.get(reader.key, 0) >= _quantity(published.movement)
                )
            ):
                continue
            if (
                published.reader.key == owner
                or reader.distance(published.t)
                <= (published.reader.distance(published.t) + self._tolerance_s + _EPSILON)
                or self._one_movement(reader, t, published)
            ):
                published.matched[reader.key] = published.matched.get(reader.key, 0) + _quantity(
                    movement
                )
                if (
                    published.reader.key != owner
                    and abs(published.t - t) > self._same_movement_s + _EPSILON
                ):
                    published.unconfirmed.add(reader.key)
                return True
        return False

    def _has_question(self, reader: _Reader[C]) -> bool:
        return any(
            published.reader.key == reader.key
            and published.movement.direction == "uncertain"
            and published.movement.product is None
            for published in self._published
        )

    def _questions(self, reader: _Reader[C]) -> list[tuple[C, ClipMovement]]:
        """Ask once about a repeat in doubt; keep the first count proposal.

        In doubt: the two readings total it differently, or they timed it
        further apart than one movement can be, so that only each clip leaving
        out the other's movement makes them one. That may be a second take.
        """
        conflicts = [
            published
            for published in self._published
            if not published.questioned
            and published.movement.direction != "uncertain"
            and reader.key in published.matched
            and (
                published.matched[reader.key] != _quantity(published.movement)
                or reader.key in published.unconfirmed
            )
        ]
        if not conflicts:
            return []
        for published in conflicts:
            published.questioned = True
        if self._has_question(reader):
            return []
        question = _uncertain()
        self._published.append(_Published(reader, conflicts[0].t, question))
        return [(reader.context, question)]

    def _one_movement(self, reader: _Reader[C], t: float, published: _Published[C]) -> bool:
        """Neither reading saw this movement again where the other saw it.

        Only a sighting that could be another reading of it counts: the same way
        and product, or a broken one that cannot be told apart. Another product
        moving nearby says nothing about whether the two readings are one.
        """

        def elsewhere(seen: tuple[Sighting, ...], at: float, itself: float) -> bool:
            near = sum(
                abs(other.t - at) <= self._same_movement_s + _EPSILON
                for other in seen
                if other.t is not None
                and (other.movement is None or _same(other.movement, published.movement))
            )
            return near > (1 if abs(itself - at) <= self._same_movement_s + _EPSILON else 0)

        return not elsewhere(reader.seen, published.t, t) and not elsewhere(
            published.reader.seen, t, published.t
        )
