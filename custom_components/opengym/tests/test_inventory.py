"""Inventory rows and the availability rule (docs/contract.md §9.1).

Pure module: these tests use no Home Assistant fixture and no mocking, so a row
shape, a validation or the subset rule fails here first.
"""

from __future__ import annotations

import pytest

from custom_components.opengym.const import EQUIPMENT_KINDS, LOAD_SCHEMES, UNITS
from custom_components.opengym.inventory import (
    InventoryError,
    available,
    locations_by_id,
    normalize_equipment,
    normalize_locations,
)

GARAGE = {"id": "garage", "name": "Garage"}
OFFICE = {"id": "office", "name": "Office"}

# Upstream's list shape (contract §9.1): one row per exercise, `requirements` is
# the capability tags availability is matched on and is optional.
CATALOGUE = [
    {"id": "squat", "name": "Back squat", "requirements": ["barbell"]},
    {"id": "bench", "name": "Bench press", "requirements": ["barbell", "bench"]},
    {"id": "pushup", "name": "Push-up"},
    {"id": "pushdown", "name": "Cable pushdown", "requirements": ["cable"]},
]


def equipment(**overrides):
    """A complete, valid garage row; overrides name the field under test."""
    row = {
        "id": "bench",
        "location_id": "garage",
        "name": "Bench",
        "kind": "freeweight",
        "load_scheme": "plate_loaded",
        "unit": "kg",
        "increment": 2.5,
        "muscle_groups": ["chest"],
        "capabilities": ["barbell", "bench"],
    }
    row.update(overrides)
    return row


def location_ids():
    """The id → name map normalize_equipment takes, through the real path."""
    return locations_by_id(normalize_locations([GARAGE, OFFICE]))


def garage(*raw):
    """Normalized rows for the garage/office fixture locations."""
    return normalize_equipment(list(raw), location_ids())


def refused(call, *args) -> str:
    """The InventoryError message `call(*args)` raises."""
    with pytest.raises(InventoryError) as excinfo:
        call(*args)
    return str(excinfo.value)


def test_locations_keep_only_the_row_shape_and_default_the_optional_entities():
    """kills: a location row keeps coordinates/radius, duplicating the zone's geography."""
    rows = normalize_locations(
        [{"id": "garage", "name": " Garage ", "zone": "zone.garage", "latitude": 1.0, "radius": 5}]
    )
    assert rows == ({"id": "garage", "name": "Garage", "zone": "zone.garage", "tracker": None},)
    assert isinstance(rows, tuple)


@pytest.mark.parametrize("zone", ["garage", "sensor.garage", "zone."])
def test_a_zone_that_is_not_a_zone_entity_is_refused(zone):
    """kills: the zone domain is not checked, so a non-zone entity silently never matches."""
    message = refused(normalize_locations, [{**GARAGE, "zone": zone}])
    assert "zone" in message


@pytest.mark.parametrize("tracker", ["zone.garage", "person", "sensor.phone"])
def test_a_tracker_that_is_not_a_tracker_or_person_is_refused(tracker):
    """kills: any entity id accepted as a tracker, so the location never follows anyone."""
    message = refused(normalize_locations, [{**GARAGE, "tracker": tracker}])
    assert "tracker" in message


def test_a_duplicate_location_id_is_refused():
    """kills: duplicate location id check compares names instead of ids."""
    message = refused(normalize_locations, [GARAGE, {"id": "garage", "name": "Basement"}])
    assert "garage" in message


def test_a_duplicate_location_name_is_refused():
    """kills: duplicate-name check compares ids instead of names."""
    message = refused(normalize_locations, [GARAGE, {"id": "annex", "name": "Garage"}])
    assert "Garage" in message


def test_equipment_normalizes_to_the_stored_row_shape():
    """kills: values stored as typed, so 'Barbell' never matches the catalogue's 'barbell'."""
    rows = garage(
        equipment(
            kind=" FreeWeight ",
            load_scheme="PLATE_LOADED",
            unit="KG",
            capabilities=[" Bench ", "Barbell"],
        )
    )
    assert rows == (
        {
            "id": "bench",
            "location_id": "garage",
            "name": "Bench",
            "kind": "freeweight",
            "load_scheme": "plate_loaded",
            "unit": "kg",
            "increment": 2.5,
            "muscle_groups": ["chest"],
            "capabilities": ["bench", "barbell"],
        },
    )
    assert isinstance(rows, tuple)


def test_equipment_optional_lists_default_to_empty():
    """kills: a row without muscle_groups/capabilities is refused or keeps None."""
    raw = equipment()
    del raw["muscle_groups"], raw["capabilities"]
    (row,) = garage(raw)
    assert row["muscle_groups"] == []
    assert row["capabilities"] == []


def test_a_duplicate_equipment_id_is_refused_across_locations():
    """kills: duplicate equipment id checked per location instead of globally."""
    message = refused(
        normalize_equipment,
        [equipment(), equipment(location_id="office", name="Office bench")],
        location_ids(),
    )
    assert "bench" in message


def test_equipment_must_point_at_a_known_location():
    """kills: an unknown location id accepted, hiding the typo until availability finds nothing."""
    message = refused(normalize_equipment, [equipment(location_id="cellar")], location_ids())
    assert "cellar" in message


def test_a_duplicate_equipment_name_is_refused_within_one_location():
    """kills: duplicate-name check compares ids instead of names."""
    message = refused(
        normalize_equipment,
        [equipment(), equipment(id="bench-2", name="Bench")],
        location_ids(),
    )
    assert "Garage" in message
    assert "Bench" in message


def test_the_same_equipment_name_at_two_locations_is_allowed():
    """kills: duplicate equipment name checked globally instead of per location."""
    rows = garage(equipment(), equipment(id="office-bench", location_id="office"))
    assert [row["id"] for row in rows] == ["bench", "office-bench"]


@pytest.mark.parametrize(
    ("field", "value"),
    [("kind", "smith"), ("load_scheme", "hydraulic"), ("unit", "stone")],
)
def test_a_value_outside_a_closed_set_is_refused(field, value):
    """kills: closed sets not enforced, so a misspelt kind/load_scheme/unit is stored."""
    message = refused(normalize_equipment, [equipment(**{field: value})], location_ids())
    assert field in message
    assert value in message


@pytest.mark.parametrize(
    ("field", "value"),
    [
        (field, value)
        for field, values in (
            ("kind", EQUIPMENT_KINDS),
            ("load_scheme", LOAD_SCHEMES),
            ("unit", UNITS),
        )
        for value in sorted(values)
    ],
)
def test_every_declared_closed_set_value_is_accepted(field, value):
    """kills: a value in the closed set rejected because the check reads another set."""
    (row,) = garage(equipment(**{field: value}))
    assert row[field] == value


@pytest.mark.parametrize("increment", [0, -2.5, True, float("nan")])
def test_increment_must_be_a_positive_number(increment):
    """kills: increment <= 0 or a non-number accepted, storing a row that cannot progress."""
    message = refused(normalize_equipment, [equipment(increment=increment)], location_ids())
    assert "increment" in message


def test_available_keeps_an_exercise_only_when_every_requirement_is_carried():
    """kills: subset rule weakened from all() to any()."""
    kept = available(CATALOGUE, "garage", garage(equipment(capabilities=["barbell"])))
    assert [exercise["id"] for exercise in kept] == ["squat", "pushup"]


def test_available_combines_capabilities_from_several_equipment_rows():
    """kills: requirements matched against a single row instead of the location's rows."""
    rows = garage(
        equipment(capabilities=["barbell"]),
        equipment(
            id="flat-bench",
            name="Flat bench",
            kind="bodyweight",
            load_scheme="bodyweight",
            capabilities=["bench"],
        ),
    )
    kept = available(CATALOGUE, "garage", rows)
    assert [exercise["id"] for exercise in kept] == ["squat", "bench", "pushup"]


def test_an_absent_or_empty_requirement_list_is_always_available():
    """kills: an exercise with no requirements filtered out instead of kept."""
    catalogue = [{"id": "pushup"}, {"id": "stretch", "requirements": []}]
    kept = available(catalogue, "garage", ())
    assert [exercise["id"] for exercise in kept] == ["pushup", "stretch"]


def test_available_ignores_equipment_at_other_locations():
    """kills: the location filter dropped, so another room's cable satisfies the exercise."""
    rows = garage(equipment(location_id="office", capabilities=["cable"]))
    assert [exercise["id"] for exercise in available(CATALOGUE, "garage", rows)] == ["pushup"]
    assert [exercise["id"] for exercise in available(CATALOGUE, "office", rows)] == [
        "pushup",
        "pushdown",
    ]


def test_available_without_a_location_returns_the_catalogue_itself():
    """kills: None location pushed through the filter path."""
    catalogue = [dict(exercise) for exercise in CATALOGUE]
    rows = garage(equipment(capabilities=[]))
    assert available(catalogue, None, rows) is catalogue
    assert [exercise["id"] for exercise in available(catalogue, None, rows)] == [
        "squat",
        "bench",
        "pushup",
        "pushdown",
    ]


def test_available_preserves_catalogue_order_and_the_exercise_objects():
    """kills: the filter sorts or copies exercises instead of keeping library order."""
    catalogue = [dict(exercise) for exercise in CATALOGUE]
    kept = available(catalogue, "garage", garage(equipment(capabilities=["barbell"])))
    assert kept == [catalogue[0], catalogue[2]]
    assert kept[0] is catalogue[0]
    assert kept[1] is catalogue[2]
