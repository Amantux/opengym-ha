"""Locations, equipment and the exercise-availability rule (docs/contract.md §9).

Pure on purpose: no Home Assistant import anywhere here, so the rule that decides
which exercises a location offers is unit-testable and lives in exactly one place
in this repository. Rows are plain dicts; ids are opaque strings, minted once here
when a row has none and never derived from a name — a removed location's history
stays keyed to the id it had.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from .const import UNIT_KG, UNIT_LB

# The select entity's sentinel; a location may not take this name.
RESERVED_LOCATION_NAME = "No location"

EQUIPMENT_KINDS = frozenset({"machine", "cable", "freeweight", "bodyweight", "cardio"})
LOAD_SCHEMES = frozenset({"selectorized", "plate_loaded", "freeweight", "bodyweight"})
UNITS = frozenset({UNIT_KG, UNIT_LB})


class InventoryError(ValueError):
    """A row the model refuses. The message is user-facing: show it as it stands."""


def normalize_locations(rows: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """The location rows of ``entry.options[CONF_LOCATIONS]``, in order, with every field set.

    Each row: ``id`` optional (minted), ``name`` required and unique, ``zone`` an
    optional entity reference (the zone entity supplies the centre — no coordinates
    are stored), ``radius`` an optional positive number (kept per spec rev 7; nothing
    reads it in this release). Unknown keys are dropped so a re-write keeps one shape.
    """
    locations: list[dict[str, Any]] = []
    names: set[str] = set()
    ids: set[str] = set()
    for index, row in enumerate(_rows(rows, "location")):
        name = _name(row, f"location {index + 1}")
        if name.casefold() == RESERVED_LOCATION_NAME.casefold():
            raise InventoryError(
                f"a location cannot be named '{RESERVED_LOCATION_NAME}': "
                "that name means 'no location' in the location list"
            )
        if name in names:
            raise InventoryError(f"two locations are named '{name}'; names must be unique")
        names.add(name)
        location_id = _id(row, f"location '{name}'")
        if location_id in ids:
            raise InventoryError(f"two locations have the id '{location_id}'")
        ids.add(location_id)
        zone = row.get("zone")
        if zone is not None:
            zone = _entity_id(zone, f"location '{name}'")
        radius = row.get("radius")
        if radius is not None:
            radius = _number(radius, f"location '{name}'", positive=True)
        locations.append({"id": location_id, "name": name, "zone": zone, "radius": radius})
    return locations


def normalize_equipment(
    rows: Iterable[Mapping[str, Any]], locations: Iterable[Mapping[str, Any]]
) -> list[dict[str, Any]]:
    """The equipment rows of ``entry.options[CONF_EQUIPMENT]``, in order.

    ``locations`` is the normalized location list the rows must belong to. Each row:
    ``id`` optional (minted), ``location_id`` naming a location, ``name`` required and
    unique within that location, ``kind``/``load_scheme``/``unit`` from their sets,
    ``increment`` an optional number >= 0, ``muscle_groups`` and ``capabilities``
    lists of strings (default empty). ``capabilities`` are the tags availability
    matches on and are stripped and lower-cased here — the single normalization
    point for the equipment side.
    """
    location_names = {location["id"]: location["name"] for location in locations}
    equipment: list[dict[str, Any]] = []
    ids: set[str] = set()
    names: dict[str, set[str]] = {}
    for index, row in enumerate(_rows(rows, "equipment")):
        name = _name(row, f"equipment {index + 1}")
        location_id = row.get("location_id")
        if not isinstance(location_id, str) or not location_id.strip():
            raise InventoryError(f"equipment '{name}' needs a location_id")
        if location_id not in location_names:
            raise InventoryError(
                f"equipment '{name}' refers to an unknown location '{location_id}'"
            )
        location_name = location_names[location_id]
        in_location = names.setdefault(location_id, set())
        if name in in_location:
            raise InventoryError(
                f"location '{location_name}' already has equipment named '{name}'; "
                "names must be unique within one location"
            )
        in_location.add(name)
        equipment_id = _id(row, f"equipment '{name}'")
        if equipment_id in ids:
            raise InventoryError(f"two items of equipment have the id '{equipment_id}'")
        ids.add(equipment_id)
        increment = row.get("increment")
        if increment is not None:
            increment = _number(increment, f"equipment '{name}'", positive=False)
        equipment.append(
            {
                "id": equipment_id,
                "location_id": location_id,
                "name": name,
                "kind": _one_of(row.get("kind"), EQUIPMENT_KINDS, f"equipment '{name}' kind"),
                "load_scheme": _one_of(
                    row.get("load_scheme"), LOAD_SCHEMES, f"equipment '{name}' load_scheme"
                ),
                "unit": _one_of(row.get("unit"), UNITS, f"equipment '{name}' unit"),
                "increment": increment,
                "muscle_groups": _texts(row.get("muscle_groups"), f"equipment '{name}' muscle_groups"),
                "capabilities": _tags(row.get("capabilities"), f"equipment '{name}' capabilities"),
            }
        )
    return equipment


def normalize_exercises(rows: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """The catalogue shape availability filters on: ``{id, name, requirements}``.

    ``id`` and ``name`` are required. ``requirements`` is optional; absent or empty
    means "no requirements", which lists the exercise everywhere. Anything else there
    — a string, a null, a list holding a non-string — raises rather than listing the
    exercise everywhere: a malformed catalogue fails loudly, never fail-open. Unknown
    keys (sets, media, whatever else the catalogue carries) pass through unchanged.
    Requirement tags are stripped and lower-cased here — the single normalization
    point for the exercise side, so both sides of the match are folded in one place.
    """
    exercises: list[dict[str, Any]] = []
    ids: set[str] = set()
    for index, row in enumerate(_rows(rows, "exercise")):
        name = _name(row, f"exercise {index + 1}")
        exercise_id = row.get("id")
        if not isinstance(exercise_id, str) or not exercise_id.strip():
            raise InventoryError(f"exercise '{name}' needs an id")
        if exercise_id in ids:
            raise InventoryError(f"two exercises have the id '{exercise_id}'")
        ids.add(exercise_id)
        requirements = row.get("requirements", ())
        if requirements is None or isinstance(requirements, (str, bytes)) or not isinstance(
            requirements, Sequence
        ):
            raise InventoryError(
                f"exercise '{name}': requirements must be a list of strings, "
                f"got {requirements!r}"
            )
        tags = []
        for tag in requirements:
            if not isinstance(tag, str) or not tag.strip():
                raise InventoryError(
                    f"exercise '{name}': requirements must be a list of strings, got {tag!r}"
                )
            tags.append(tag.strip().lower())
        exercises.append({**row, "id": exercise_id, "name": name, "requirements": tags})
    return exercises


def available(
    exercises: Iterable[Mapping[str, Any]],
    location_id: str | None,
    equipment: Mapping[str, Iterable[Mapping[str, Any]]],
) -> list[Mapping[str, Any]]:
    """The exercises listed at a location, in library order.

    ``location_id`` None means no location is chosen: the whole catalogue, unfiltered.
    ``equipment`` maps every location id to that location's rows (an empty list for a
    location with no equipment) — the ids it holds are the ones a location may name,
    so an id that is not a key raises. An exercise is listed when every one of its
    requirement tags is carried by the union of that location's equipment
    capabilities; one with no requirements is listed everywhere.
    """
    exercises = list(exercises)
    if location_id is None:
        return exercises
    if not isinstance(equipment, Mapping):
        raise InventoryError(
            "equipment must map each location id to that location's equipment rows"
        )
    if location_id not in equipment:
        raise InventoryError(f"unknown location '{location_id}'")
    carried: set[str] = set()
    for item in equipment[location_id]:
        carried.update(item.get("capabilities") or ())
    return [
        exercise
        for exercise in exercises
        if all(tag in carried for tag in exercise.get("requirements") or ())
    ]


def _rows(rows: Iterable[Mapping[str, Any]], what: str) -> list[Mapping[str, Any]]:
    if isinstance(rows, (str, bytes, Mapping)):
        raise InventoryError(f"the {what} list must be a list of rows")
    try:
        listed = list(rows)
    except TypeError:
        raise InventoryError(f"the {what} list must be a list of rows") from None
    for index, row in enumerate(listed):
        if not isinstance(row, Mapping):
            raise InventoryError(f"{what} {index + 1} must be a row of fields")
    return listed


def _id(row: Mapping[str, Any], what: str) -> str:
    value = row.get("id")
    if value is None:
        return uuid.uuid4().hex
    if not isinstance(value, str) or not value.strip():
        raise InventoryError(f"{what} has an empty id")
    return value


def _name(row: Mapping[str, Any], what: str) -> str:
    value = row.get("name")
    if not isinstance(value, str) or not value.strip():
        raise InventoryError(f"{what} needs a name")
    return value.strip()


def _entity_id(value: Any, what: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InventoryError(f"{what} zone must be an entity id")
    return value.strip()


def _number(value: Any, what: str, *, positive: bool) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        kind = "a number greater than zero" if positive else "a number, zero or more"
        raise InventoryError(f"{what}: must be {kind}")
    if positive and not value > 0:
        raise InventoryError(f"{what}: must be a number greater than zero")
    if not positive and value < 0:
        raise InventoryError(f"{what}: must be a number, zero or more")
    return value


def _one_of(value: Any, allowed: frozenset[str], what: str) -> str:
    if not isinstance(value, str) or value not in allowed:
        raise InventoryError(f"{what} must be one of {', '.join(sorted(allowed))}")
    return value


def _texts(value: Any, what: str) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        raise InventoryError(f"{what} must be a list of strings")
    texts = []
    for text in value:
        if not isinstance(text, str):
            raise InventoryError(f"{what} must be a list of strings")
        if text.strip():
            texts.append(text.strip())
    return texts


def _tags(value: Any, what: str) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        raise InventoryError(f"{what} must be a list of strings")
    tags = []
    for tag in value:
        if not isinstance(tag, str):
            raise InventoryError(f"{what} must be a list of strings")
        if tag.strip():
            tags.append(tag.strip().lower())
    return tags
