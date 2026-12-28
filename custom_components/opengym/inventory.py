"""Locations, equipment and the availability rule (docs/contract.md §9.1).

Pure: no Home Assistant imports, so validation and the subset rule are the same
in the options flow, the services and the tests. A location row and an
equipment row are the plain mappings stored in the config entry options — one
shape everywhere, no second representation to keep in sync.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from .const import EQUIPMENT_KINDS, LOAD_SCHEMES, UNITS

Row = dict[str, Any]


class InventoryError(ValueError):
    """A location or equipment row that cannot be stored as given."""


def locations_by_id(locations: Iterable[Mapping[str, Any]]) -> dict[str, str]:
    """The id → name map `normalize_equipment` needs to name a location."""
    return {location["id"]: location["name"] for location in locations}


def normalize_locations(raw: Iterable[Mapping[str, Any]] | None) -> tuple[Row, ...]:
    """Validated location rows, or `InventoryError` naming the fault.

    The zone entity owns the geography, so a row keeps only its id, name, zone
    and tracker: coordinates and a radius are never copied here.
    """
    rows: list[Row] = []
    ids: set[str] = set()
    names: set[str] = set()
    for index, row in enumerate(raw or (), start=1):
        if not isinstance(row, Mapping):
            raise InventoryError(f"location {index} is not a row")
        location_id = _text(row.get("id"), f"location {index} id")
        name = _text(row.get("name"), f"location {index} name")
        if location_id in ids:
            raise InventoryError(f"duplicate location id {location_id!r}")
        if name in names:
            raise InventoryError(f"duplicate location name {name!r}")
        ids.add(location_id)
        names.add(name)
        rows.append(
            {
                "id": location_id,
                "name": name,
                "zone": _entity_id(row.get("zone"), ("zone",), f"location {name!r}", "zone"),
                "tracker": _entity_id(
                    row.get("tracker"),
                    ("device_tracker", "person"),
                    f"location {name!r}",
                    "tracker",
                ),
            }
        )
    return tuple(rows)


def normalize_equipment(
    raw: Iterable[Mapping[str, Any]] | None,
    location_ids: Mapping[str, str],
) -> tuple[Row, ...]:
    """Validated equipment rows, or `InventoryError` naming the fault.

    `location_ids` maps every known location id to its name (see
    `locations_by_id`), so a duplicate equipment name can name its location.
    """
    rows: list[Row] = []
    ids: set[str] = set()
    names: set[tuple[str, str]] = set()
    for index, row in enumerate(raw or (), start=1):
        if not isinstance(row, Mapping):
            raise InventoryError(f"equipment {index} is not a row")
        equipment_id = _text(row.get("id"), f"equipment {index} id")
        name = _text(row.get("name"), f"equipment {index} name")
        if equipment_id in ids:
            raise InventoryError(f"duplicate equipment id {equipment_id!r}")
        location_id = _text(row.get("location_id"), f"equipment {name!r} location_id")
        if location_id not in location_ids:
            raise InventoryError(f"equipment {name!r} points at unknown location {location_id!r}")
        if (location_id, name) in names:
            raise InventoryError(
                f"duplicate equipment name {name!r} at location {location_ids[location_id]!r}"
            )
        ids.add(equipment_id)
        names.add((location_id, name))
        rows.append(
            {
                "id": equipment_id,
                "location_id": location_id,
                "name": name,
                "kind": _choice(row.get("kind"), EQUIPMENT_KINDS, "kind", name),
                "load_scheme": _choice(
                    row.get("load_scheme"), LOAD_SCHEMES, "load_scheme", name
                ),
                "unit": _choice(row.get("unit"), UNITS, "unit", name),
                "increment": _increment(row.get("increment"), name),
                "muscle_groups": _tags(row.get("muscle_groups"), "muscle_groups", name),
                "capabilities": _tags(row.get("capabilities"), "capabilities", name, fold=True),
            }
        )
    return tuple(rows)


def equipment_at(
    equipment: Iterable[Mapping[str, Any]], location_id: str
) -> list[Mapping[str, Any]]:
    """The equipment rows at one location, in stored order."""
    return [row for row in equipment if row.get("location_id") == location_id]


def available(
    catalogue: Sequence[Mapping[str, Any]],
    location_id: str | None,
    equipment: Iterable[Mapping[str, Any]],
) -> Sequence[Mapping[str, Any]]:
    """The exercises the equipment at a location can support (contract §9.1).

    An exercise is kept when every tag in its ``requirements`` list is carried
    by some equipment row at that location (the tags may come from different
    rows); an exercise without requirements is always kept. With no location
    set the catalogue object itself is returned — no filtering, no copy — and
    catalogue objects and order are preserved everywhere.
    """
    if location_id is None:
        return catalogue
    carried = {
        capability
        for row in equipment_at(equipment, location_id)
        for capability in row.get("capabilities") or ()
    }
    return [
        exercise for exercise in catalogue if all(tag in carried for tag in _requirements(exercise))
    ]


def _requirements(exercise: object) -> Iterable[str]:
    """The capability tags an exercise requires; a non-row is always available."""
    if not isinstance(exercise, Mapping):
        return ()
    return exercise.get("requirements") or ()


def _text(value: object, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InventoryError(f"{what} must be a non-empty string")
    return value.strip()


def _entity_id(value: object, domains: tuple[str, ...], owner: str, field: str) -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, str):
        entity_id = value.strip()
        domain, _, object_id = entity_id.partition(".")
        if object_id and domain in domains:
            return entity_id
    raise InventoryError(
        f"{owner} {field} {value!r} is not a {' or '.join(domains)} entity id"
    )


def _choice(value: object, allowed: frozenset[str], field: str, equipment_name: str) -> str:
    if isinstance(value, str) and value.strip().lower() in allowed:
        return value.strip().lower()
    raise InventoryError(
        f"equipment {equipment_name!r} {field} {value!r} is not one of "
        f"{', '.join(sorted(allowed))}"
    )


def _increment(value: object, equipment_name: str) -> float | int:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or value <= 0
    ):
        raise InventoryError(
            f"equipment {equipment_name!r} increment must be a number greater than 0"
        )
    return value


def _tags(value: object, field: str, equipment_name: str, *, fold: bool = False) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str) or not isinstance(value, Iterable):
        raise InventoryError(f"equipment {equipment_name!r} {field} must be a list of strings")
    tags: list[str] = []
    for tag in value:
        if not isinstance(tag, str) or not tag.strip():
            raise InventoryError(
                f"equipment {equipment_name!r} {field} must be a list of non-empty strings"
            )
        tags.append(tag.strip().lower() if fold else tag.strip())
    return tags
