from __future__ import annotations

import pytest
from pydantic import ValidationError

from procuremate_agent.inference.semantic_observation import ObservedProduct


def product(**changes: object) -> dict[str, object]:
    return {
        "name": "Oats",
        "brand": "Acme",
        "variant": "Original",
        "size": "500 g",
        "package_type": "bag",
        "visible_text": "Acme Oats Original 500 g",
        "identity_readable": True,
        "quantity": 2,
        **changes,
    }


@pytest.mark.parametrize("field", ["name", "brand", "variant", "size"])
def test_every_readable_descriptor_must_be_grounded_in_visible_text(field: str) -> None:
    with pytest.raises(ValidationError, match="supported by the transcribed label"):
        ObservedProduct.model_validate(product(**{field: "Invented"}))


@pytest.mark.parametrize("quantity", [0, -1, True, "2", 1.5, 10001])
def test_quantity_is_an_explicit_bounded_integer(quantity: object) -> None:
    with pytest.raises(ValidationError):
        ObservedProduct.model_validate(product(quantity=quantity))


def test_images_and_extra_fields_are_rejected() -> None:
    with pytest.raises(ValidationError):
        ObservedProduct.model_validate(product(image="never accepted"))


@pytest.mark.parametrize(
    "placeholder", ["unknown", "Uncertain", "N/A", "unreadable", " not visible "]
)
def test_placeholder_in_an_unread_field_is_empty(placeholder: str) -> None:
    observed = ObservedProduct.model_validate(
        product(brand=placeholder, variant=placeholder, size=placeholder, visible_text="Oats")
    )
    assert (observed.brand, observed.variant, observed.size) == ("", "", "")


def test_a_placeholder_is_never_a_readable_product_name() -> None:
    with pytest.raises(ValidationError, match="placeholder"):
        ObservedProduct.model_validate(
            product(name="unknown", brand="", variant="", size="", visible_text="unknown")
        )


def test_a_long_label_transcription_is_kept_within_its_limit() -> None:
    label = "Acme Oats Original 500 g " + "INGREDIENTS: OATS. " * 60
    assert len(label) > 1000
    assert ObservedProduct.model_validate(product(visible_text=label)).visible_text == label.strip()
    with pytest.raises(ValidationError):
        ObservedProduct.model_validate(product(visible_text=label + "x" * 1200))


def test_identity_normalizes_case_and_spacing_but_preserves_package_size_and_variant() -> None:
    original = ObservedProduct.model_validate(product())
    same = ObservedProduct.model_validate(
        product(name=" OATS ", brand="ACME", visible_text="ACME   OATS ORIGINAL 500 G")
    )
    other_size = ObservedProduct.model_validate(
        product(size="1 kg", visible_text="Acme Oats Original 1 kg")
    )
    other_variant = ObservedProduct.model_validate(
        product(variant="Quick", visible_text="Acme Oats Quick 500 g")
    )
    assert original.identity_key() == same.identity_key()
    assert original.identity_key() != other_size.identity_key()
    assert original.identity_key() != other_variant.identity_key()
