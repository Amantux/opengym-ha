"""The inventory model: normalization, validation and the availability subset rule.

Pure — no Home Assistant import — so the rule that decides which exercises a
location offers is proven here, in an environment without the harness too (the
root conftest.py). Every test names in its docstring the mutation that turns it
red ("kills:"), so a regression says which invariant it broke.
"""

from __future__ import annotations

import re

import pytest

from custom_components.opengym import inventory
from custom_components.opengym.inventory import InventoryError


def _locations(*rows):
    return inventory.normalize_locations(list(rows))


def _equipment(locations, *rows):
    return inventory.normalize_equipment(list(rows), locations)


def _item(location_id, name, *capabilities):
    """A minimal equipment row; only the fields availability reads matter here."""
    return {"location_id": location_id, "name": name, "capabilities": list(capabilities)}


def _kind(**overrides):
    """The required equipment fields a test does not care about."""
    row = {
        "location_id": "home",
        "name": "Rack",
        "kind": "machine",
        "load_scheme": "selectorized",
        "unit": "kg",
    }
    row.update(overrides)
    return row


def test_locations_normalize_happy_path():
    """Happy path; kills: dropping zone/radius, or keeping the raw row's extra keys."""
    rows = inventory.normalize_locations(
        [
            {"id": "home", "name": " Home ", "zone": "zone.home", "radius": 5.5, "note": "x"},
            {"name": "Gym"},
        ]
    )

    assert rows[0] == {"id": "home", "name": "Home", "zone": "zone.home", "radius": 5.5}
    assert rows[1]["name"] == "Gym"
    assert rows[1]["zone"] is None
    assert rows[1]["radius"] is None


def test_equipment_normalize_happy_path():
    """Happy path; kills: unfolded capabilities, dropped defaults, or a rejected second 'Rack'.

    The same name at a different location is legal — uniqueness is within a location.
    """
    locations = _locations({"id": "home", "name": "Home"}, {"id": "gym", "name": "Gym"})
    rows = _equipment(
        locations,
        {
            "id": "rack",
            "location_id": "home",
            "name": "Rack",
            "kind": "machine",
            "load_scheme": "selectorized",
            "unit": "kg",
            "increment": 2.5,
            "muscle_groups": ["Chest", " Triceps "],
            "capabilities": [" Bench Press ", "CABLE"],
        },
        {
            "location_id": "gym",
            "name": "Rack",
            "kind": "cable",
            "load_scheme": "plate_loaded",
            "unit": "lb",
        },
    )

    assert rows[0] == {
        "id": "rack",
        "location_id": "home",
        "name": "Rack",
        "kind": "machine",
        "load_scheme": "selectorized",
        "unit": "kg",
        "increment": 2.5,
        "muscle_groups": ["Chest", "Triceps"],
        "capabilities": ["bench press", "cable"],
    }
    assert rows[1]["name"] == "Rack"
    assert rows[1]["increment"] is None
    assert rows[1]["muscle_groups"] == []
    assert rows[1]["capabilities"] == []


def test_equipment_duplicate_name_in_one_location_is_rejected():
    """kills: keying the duplicate check by name alone, or not checking at all."""
    locations = _locations({"id": "home", "name": "Home"})

    with pytest.raises(InventoryError) as caught:
        _equipment(
            locations,
            _kind(name="Bench"),
            _kind(name="Bench"),
        )

    message = str(caught.value)
    assert "Home" in message
    assert "Bench" in message


def test_equipment_referencing_an_unknown_location_is_rejected():
    """kills: skipping the reference check, which would store a dangling location_id."""
    locations = _locations({"id": "home", "name": "Home"})

    with pytest.raises(InventoryError) as caught:
        _equipment(locations, _kind(location_id="garage", name="Treadmill"))

    message = str(caught.value)
    assert "Treadmill" in message
    assert "garage" in message


def test_location_names_are_unique_and_never_the_sentinel():
    """kills: accepting 'No location' (any case), or listing two locations of one name."""
    for rows, named in (
        ([{"name": "No location"}], "No location"),
        ([{"name": "no LOCATION"}], "No location"),
        ([{"name": "Home"}, {"name": "Home"}], "Home"),
    ):
        with pytest.raises(InventoryError) as caught:
            inventory.normalize_locations(rows)
        assert named in str(caught.value)


def test_ids_are_minted_once_and_never_derived_from_names():
    """kills: slugging an id from the name, or re-minting an id that is present."""
    first = inventory.normalize_locations([{"name": "Home"}])[0]["id"]
    second = inventory.normalize_locations([{"name": "Home"}])[0]["id"]

    assert re.fullmatch(r"[0-9a-f]{32}", first)
    assert first != second
    assert "home" not in first
    assert inventory.normalize_locations([{"id": "keep", "name": "Home"}])[0]["id"] == "keep"


def test_duplicate_ids_are_rejected():
    """kills: letting two rows share an id, which would key two names to one location."""
    with pytest.raises(InventoryError):
        inventory.normalize_locations([{"id": "x", "name": "Home"}, {"id": "x", "name": "Gym"}])
    with pytest.raises(InventoryError):
        _equipment(
            _locations({"id": "home", "name": "Home"}),
            _kind(id="x", name="Bench"),
            _kind(id="x", name="Rack"),
        )


def test_radius_and_increment_are_numbers():
    """kills: accepting a zero/negative radius, a string, or a bool as a number."""
    for bad in (0, -1, "5", True):
        with pytest.raises(InventoryError):
            inventory.normalize_locations([{"name": "Home", "radius": bad}])
    locations = _locations({"id": "home", "name": "Home"})
    for bad in (-1, "2.5", True):
        with pytest.raises(InventoryError):
            _equipment(locations, _kind(increment=bad))
    assert _equipment(locations, _kind(increment=0))[0]["increment"] == 0


def test_equipment_fields_are_from_their_sets():
    """kills: accepting a kind or unit outside the model's sets ('lbs', 'smith machine')."""
    locations = _locations({"id": "home", "name": "Home"})
    for field, bad in (("kind", "smith machine"), ("load_scheme", "hydraulic"), ("unit", "lbs")):
        with pytest.raises(InventoryError) as caught:
            _equipment(locations, _kind(**{field: bad}))
        assert field in str(caught.value)


def test_exercises_normalize_the_catalogue_shape():
    """kills: dropping catalogue keys, leaving requirements absent, or folding only one side."""
    rows = inventory.normalize_exercises(
        [
            {
                "id": "0025",
                "name": " Bench Press ",
                "requirements": [" Bench Press ", "BARBELL"],
                "sets": [3],
            },
            {"id": "0030", "name": "Push-up"},
        ]
    )

    assert rows[0] == {
        "id": "0025",
        "name": "Bench Press",
        "requirements": ["bench press", "barbell"],
        "sets": [3],
    }
    assert rows[1]["requirements"] == []


def test_a_malformed_catalogue_raises_instead_of_listing_everywhere():
    """kills: the old fail-open — requirements that are not a list of strings read as none."""
    for requirements in ("bench press", {"bench press"}, [1], ["bench", None], None):
        with pytest.raises(InventoryError) as caught:
            inventory.normalize_exercises(
                [{"id": "1", "name": "Press", "requirements": requirements}]
            )
        assert "requirements" in str(caught.value)


def test_one_missing_tag_hides_the_exercise():
    """kills: matching any tag instead of all of them (an OR would still list it)."""
    exercises = inventory.normalize_exercises(
        [
            {"id": "press", "name": "Bench press", "requirements": ["bench press", "barbell"]},
            {"id": "fly", "name": "Cable fly", "requirements": ["cable"]},
        ]
    )
    equipment = {
        "home": [_item("home", "Rack", "bench press", "barbell"), _item("home", "Cable", "cable")],
        "gym": [_item("gym", "Rack", "bench press")],
    }

    assert [e["id"] for e in inventory.available(exercises, "home", equipment)] == ["press", "fly"]
    assert [e["id"] for e in inventory.available(exercises, "gym", equipment)] == []


def test_an_exercise_without_requirements_is_listed_everywhere():
    """kills: reading an empty requirements list as 'nothing matches'."""
    exercises = inventory.normalize_exercises([{"id": "walk", "name": "Walk"}])

    assert inventory.available(exercises, "home", {"home": []}) == exercises
    assert inventory.available(exercises, "nowhere", {"nowhere": [_item("nowhere", "Mat")]}) == (
        exercises
    )


def test_no_location_returns_the_whole_catalogue_in_library_order():
    """kills: sorting the result, or filtering when no location is chosen."""
    exercises = inventory.normalize_exercises(
        [
            {"id": "c", "name": "Third", "requirements": ["barbell"]},
            {"id": "a", "name": "First"},
            {"id": "b", "name": "Second", "requirements": ["cable"]},
        ]
    )

    result = inventory.available(exercises, None, {})

    assert [e["id"] for e in result] == ["c", "a", "b"]
    assert result == exercises


def test_an_unknown_location_raises():
    """kills: treating a missing location as an empty room (requirement-free exercises listed)."""
    with pytest.raises(InventoryError) as caught:
        inventory.available([], "garage", {"home": []})

    assert "garage" in str(caught.value)


def test_both_sides_of_the_tag_match_are_folded_by_their_normalizers():
    """kills: folding only the equipment side, as the prior implementation did."""
    locations = _locations({"id": "home", "name": "Home"})
    equipment = _equipment(locations, _kind(capabilities=["Bench Press"]))
    exercises = inventory.normalize_exercises(
        [{"id": "press", "name": "Bench press", "requirements": ["BENCH PRESS"]}]
    )

    assert [e["id"] for e in inventory.available(exercises, "home", {"home": equipment})] == [
        "press"
    ]
