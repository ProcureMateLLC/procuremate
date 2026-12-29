"""V-JEPA on removed vs added, the pure half (camera inventory reading).

The camera's main job is to notice an item leaving or joining a shelf. Gemini
reads each reach's clip and names the product and its direction; V-JEPA cannot
read a label, so it is judged on direction alone: removed, added or nothing.
This holds what can be judged without the model: a training clip's class, the
answer a probability becomes in the route's own reading contract, and the
leave-one-day-out folds. ``evaluate_vjepa_direction.py`` runs the pipeline.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from datetime import date

from scripts.event_labels import LabelledEvent

CLASSES = ("removed", "added", "nothing")
KIND_CLASS = {
    "take": "removed",
    "putback": "added",
    "touch_no_change": "nothing",
    "rearrange": "nothing",
}
#: Below this top probability the clip becomes a question for a person, as an
#: uncertain Gemini direction does. Fixed in advance, never tuned on a test day.
ANSWER_FLOOR = 0.5
#: The scorer's label slack (``evaluate_event_detection.LABEL_SLACK_S``).
SLACK_S = 0.5
#: Stands in for a product so the shipped pipeline publishes a change and the
#: scorer grades its direction: V-JEPA names no product, and the receipt says
#: the product-name row does not apply.
PLACEHOLDER_PRODUCT: dict[str, object] = {
    "name": "vjepa",
    "brand": "",
    "variant": "",
    "size": "",
    "package_type": "each",
    "visible_text": "vjepa",
    "identity_readable": True,
    "quantity": 1,
}


def clip_class(
    reach: tuple[float, float], events: Sequence[LabelledEvent], slack_s: float = SLACK_S
) -> str | None:
    """A training clip's class, from the labelled event its reach overlaps most.

    A take is removed, a put-back added, a touch or a rearrangement nothing; a
    reach over no event is nothing too (a trigger the reader must learn to
    ignore). ``None`` when the event it overlaps most is unclear: that clip is
    left out of training. Ties go to the event whose contact is nearest the
    reach's middle.
    """
    middle = (reach[0] + reach[1]) / 2
    best: LabelledEvent | None = None
    best_key: tuple[float, float] | None = None
    for event in events:
        overlap = min(reach[1], event.end_s + slack_s) - max(reach[0], event.start_s - slack_s)
        if overlap <= 0:
            continue
        key = (overlap, -abs(event.contact_s - middle))
        if best_key is None or key > best_key:
            best, best_key = event, key
    if best is None:
        return "nothing"
    if best.kind == "unclear":
        return None
    return KIND_CLASS[best.kind]


def answer(
    probabilities: Mapping[str, float], reach: tuple[float, float]
) -> list[dict[str, object]]:
    """One clip's movements in the route's reading contract.

    ``reach`` is the clip-relative entry and exit; a movement sits at its middle.
    Removed or added is a change with the stand-in product, nothing is no
    movement, and a top probability below ``ANSWER_FLOOR`` is a question.
    """
    seconds = round((reach[0] + reach[1]) / 2, 3)
    top = max(probabilities, key=lambda name: (probabilities[name], name))
    if probabilities[top] < ANSWER_FLOOR:
        return [{"seconds": seconds, "direction": "uncertain", "product": None}]
    if top == "nothing":
        return []
    return [{"seconds": seconds, "direction": top, "product": dict(PLACEHOLDER_PRODUCT)}]


def day_of(clip: str) -> str:
    """The day a recording was made, from its name."""
    try:
        return date.fromisoformat(clip[:10]).isoformat()
    except ValueError as error:
        raise ValueError(f"{clip}: a recording's name starts with its day, YYYY-MM-DD") from error


def folds(days: Iterable[str]) -> list[tuple[str, tuple[str, ...]]]:
    """Each day with every other day: scored by a classifier trained on the others."""
    ordered = sorted(set(days))
    if len(ordered) < 2:
        raise ValueError("leave-one-day-out needs recordings from at least two days")
    return [(day, tuple(other for other in ordered if other != day)) for day in ordered]
