"""Options flow and opengym.set_inventory: locations and equipment (§9.1).

Both paths write the same two option lists through the same inventory functions,
so the guards that matter are shared and tested here:
  * the inventory lives in the config entry store — a reload reads the same rows
    back, and no module-level dict can disagree with it;
  * a duplicate equipment name is refused with a message naming its location and
    the equipment, and the stored row is left alone (it is never replaced);
  * a refused set_inventory leaves entry.options byte-identical: both lists are
    validated in full before anything is written.
"""

from __future__ import annotations

import copy
import json

import pytest
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import ServiceValidationError

from custom_components.opengym.const import CONF_EQUIPMENT, CONF_LOCATIONS, DOMAIN
from custom_components.opengym.tests.common import setup_entry

# What a user fills in; the flow turns this into the stored row shape.
LOCATION = {"name": "Garage", "zone": "zone.garage", "tracker": "person.alex"}
LOCATION_ROW = {
    "id": "garage",
    "name": "Garage",
    "zone": "zone.garage",
    "tracker": "person.alex",
}
EQUIPMENT = {
    "location": "garage",
    "name": "Bench",
    "kind": "freeweight",
    "load_scheme": "plate_loaded",
    "unit": "kg",
    "increment": 2.5,
    "muscle_groups": "chest, triceps",
    "capabilities": "barbell, bench",
}
EQUIPMENT_ROW = {
    "id": "bench",
    "location_id": "garage",
    "name": "Bench",
    "kind": "freeweight",
    "load_scheme": "plate_loaded",
    "unit": "kg",
    "increment": 2.5,
    "muscle_groups": ["chest", "triceps"],
    "capabilities": ["barbell", "bench"],
}


async def _options_flow(hass, entry):
    return await hass.config_entries.options.async_init(entry.entry_id)


async def _choose(hass, result, step: str):
    """Pick a menu entry from an options flow result."""
    return await hass.config_entries.options.async_configure(
        result["flow_id"], user_input={"next_step_id": step}
    )


async def _submit(hass, result, data: dict):
    return await hass.config_entries.options.async_configure(
        result["flow_id"], user_input=data
    )


async def _add_location(hass, entry, **data):
    result = await _choose(hass, await _options_flow(hass, entry), "add_location")
    return await _submit(hass, result, data)


async def _add_equipment(hass, result, **data):
    result = await _choose(hass, result, "add_equipment")
    return await _submit(hass, result, data)


async def _finish(hass, result):
    return await _choose(hass, result, "done")


async def _garage_with_bench(hass, aioclient_mock):
    """A set-up entry whose options hold the fixture location and equipment."""
    return await setup_entry(
        hass,
        aioclient_mock,
        options={
            CONF_LOCATIONS: [copy.deepcopy(LOCATION_ROW)],
            CONF_EQUIPMENT: [copy.deepcopy(EQUIPMENT_ROW)],
        },
    )


# --- the options flow -------------------------------------------------------


async def test_inventory_is_stored_in_entry_options_and_survives_a_reload(
    hass, aioclient_mock
):
    """kills: inventory kept in a module-level dict instead of entry.options.

    The row is written to the config entry store as it is added, so a reload —
    and therefore a restart — reads the same values back from entry.options. A
    module-level dict would either be lost or disagree with what is stored.
    """
    entry = await setup_entry(hass, aioclient_mock)
    result = await _add_location(hass, entry, **LOCATION)

    assert result["type"] is FlowResultType.MENU
    assert result["menu_options"] == [
        "coach_context",
        "coach_backup",
        "shared_devices",
        "add_location",
        "add_equipment",
        "remove_location",
        "done",
    ]
    # Written before "done": the store, not the flow, holds the inventory.
    assert entry.options[CONF_LOCATIONS] == [LOCATION_ROW]

    result = await _finish(hass, result)
    assert result["type"] is FlowResultType.CREATE_ENTRY

    assert await hass.config_entries.async_reload(entry.entry_id)
    assert entry.options[CONF_LOCATIONS] == [LOCATION_ROW]


async def test_added_equipment_is_normalized_and_stored_under_its_location(
    hass, aioclient_mock
):
    entry = await setup_entry(hass, aioclient_mock)
    result = await _add_location(hass, entry, name="Garage")
    result = await _add_equipment(hass, result, **EQUIPMENT)

    assert result["type"] is FlowResultType.MENU
    assert entry.options[CONF_EQUIPMENT] == [EQUIPMENT_ROW]
    assert result["menu_options"] == [
        "coach_context",
        "coach_backup",
        "shared_devices",
        "add_location",
        "add_equipment",
        "remove_location",
        "remove_equipment",
        "done",
    ]

    assert await hass.config_entries.async_reload(entry.entry_id)
    assert entry.options[CONF_EQUIPMENT] == [EQUIPMENT_ROW]


async def test_a_duplicate_equipment_name_is_refused_and_the_first_row_kept(
    hass, aioclient_mock
):
    """kills: duplicate equipment name silently replaced.

    The second Bench is refused with the location and the equipment named, and
    the stored row still carries the first increment.
    """
    entry = await setup_entry(hass, aioclient_mock)
    result = await _add_location(hass, entry, name="Garage")
    result = await _add_equipment(hass, result, **EQUIPMENT)
    stored = copy.deepcopy(entry.options[CONF_EQUIPMENT])

    result = await _add_equipment(hass, result, **{**EQUIPMENT, "increment": 5.0})

    assert result["type"] is FlowResultType.FORM
    assert "Garage" in result["errors"]["base"]
    assert "Bench" in result["errors"]["base"]
    assert entry.options[CONF_EQUIPMENT] == stored
    assert entry.options[CONF_EQUIPMENT][0]["increment"] == 2.5


async def test_a_generated_location_id_already_taken_is_refused(hass, aioclient_mock):
    """The id is the name lowercased with underscores, and it is never reused."""
    entry = await setup_entry(hass, aioclient_mock)
    await _add_location(hass, entry, name="Home Gym")

    result = await _add_location(hass, entry, name="Home  Gym")

    assert result["type"] is FlowResultType.FORM
    assert "home_gym" in result["errors"]["base"]
    assert [row["id"] for row in entry.options[CONF_LOCATIONS]] == ["home_gym"]


async def test_removing_a_location_that_still_has_equipment_is_refused(
    hass, aioclient_mock
):
    """Removing a location never deletes equipment with it."""
    entry = await _garage_with_bench(hass, aioclient_mock)
    result = await _choose(hass, await _options_flow(hass, entry), "remove_location")
    result = await _submit(hass, result, {"location": "Garage"})

    assert result["type"] is FlowResultType.FORM
    assert "garage" in result["errors"]["base"]
    assert "Bench" in result["errors"]["base"]
    assert entry.options[CONF_LOCATIONS] == [LOCATION_ROW]
    assert entry.options[CONF_EQUIPMENT] == [EQUIPMENT_ROW]


async def test_equipment_is_removed_by_id_then_the_location(hass, aioclient_mock):
    entry = await _garage_with_bench(hass, aioclient_mock)
    result = await _choose(hass, await _options_flow(hass, entry), "remove_equipment")
    result = await _submit(hass, result, {"equipment": "bench"})

    assert result["type"] is FlowResultType.MENU
    assert entry.options[CONF_EQUIPMENT] == []
    assert result["menu_options"] == [
        "coach_context",
        "coach_backup",
        "shared_devices",
        "add_location",
        "add_equipment",
        "remove_location",
        "done",
    ]

    result = await _choose(hass, result, "remove_location")
    result = await _submit(hass, result, {"location": "Garage"})

    assert result["type"] is FlowResultType.MENU
    assert entry.options[CONF_LOCATIONS] == []
    assert result["menu_options"] == [
        "coach_context",
        "coach_backup",
        "shared_devices",
        "add_location",
        "done",
    ]


async def test_the_same_equipment_name_at_two_locations_gets_distinct_ids(
    hass, aioclient_mock
):
    """Equipment is keyed by id, and only a name within one location is unique."""
    entry = await setup_entry(hass, aioclient_mock)
    result = await _add_location(hass, entry, name="Garage")
    result = await _add_location(hass, entry, name="Office")
    result = await _add_equipment(hass, result, **EQUIPMENT)
    result = await _add_equipment(
        hass, result, **{**EQUIPMENT, "location": "office"}
    )

    assert result["type"] is FlowResultType.MENU
    assert [(row["location_id"], row["id"]) for row in entry.options[CONF_EQUIPMENT]] == [
        ("garage", "bench"),
        ("office", "bench_2"),
    ]


# --- opengym.set_inventory --------------------------------------------------


async def _set_inventory(hass, **data):
    return await hass.services.async_call(
        DOMAIN, "set_inventory", data, blocking=True, return_response=True
    )


async def test_set_inventory_replaces_both_lists_and_returns_the_stored_rows(
    hass, aioclient_mock
):
    entry = await _garage_with_bench(hass, aioclient_mock)

    result = await _set_inventory(
        hass,
        **{
            CONF_LOCATIONS: [{"id": "office", "name": " Office "}],
            CONF_EQUIPMENT: [],
        },
    )

    stored = [{"id": "office", "name": "Office", "zone": None, "tracker": None}]
    assert result == {"locations": stored, "equipment": []}
    assert entry.options[CONF_LOCATIONS] == stored
    assert entry.options[CONF_EQUIPMENT] == []


async def test_set_inventory_without_return_response_still_stores(
    hass, aioclient_mock
):
    entry = await _garage_with_bench(hass, aioclient_mock)

    await hass.services.async_call(
        DOMAIN,
        "set_inventory",
        {
            CONF_LOCATIONS: [{**LOCATION_ROW, "name": "  Garage  "}],
            CONF_EQUIPMENT: [{**EQUIPMENT_ROW, "kind": " FreeWeight "}],
        },
        blocking=True,
    )

    assert entry.options[CONF_LOCATIONS] == [LOCATION_ROW]
    assert entry.options[CONF_EQUIPMENT] == [EQUIPMENT_ROW]


async def test_a_refused_set_inventory_writes_nothing(hass, aioclient_mock):
    """kills: set_inventory writes before validating.

    After the duplicate name is refused, entry.options is byte-identical: a
    handler that stored the rows and then validated would have replaced the good
    inventory with the bad one before raising.
    """
    entry = await _garage_with_bench(hass, aioclient_mock)
    before = json.dumps(dict(entry.options), sort_keys=True)

    with pytest.raises(ServiceValidationError) as err:
        await _set_inventory(
            hass,
            **{
                CONF_LOCATIONS: [LOCATION_ROW, {"id": "office", "name": "Office"}],
                CONF_EQUIPMENT: [EQUIPMENT_ROW, {**EQUIPMENT_ROW, "id": "bench-2"}],
            },
        )

    assert "Garage" in str(err.value)
    assert "Bench" in str(err.value)
    assert json.dumps(dict(entry.options), sort_keys=True) == before


async def test_set_inventory_refuses_equipment_at_an_unknown_location(
    hass, aioclient_mock
):
    entry = await _garage_with_bench(hass, aioclient_mock)
    before = json.dumps(dict(entry.options), sort_keys=True)

    with pytest.raises(ServiceValidationError) as err:
        await _set_inventory(
            hass,
            **{
                CONF_LOCATIONS: [LOCATION_ROW],
                CONF_EQUIPMENT: [{**EQUIPMENT_ROW, "location_id": "cellar"}],
            },
        )

    assert "cellar" in str(err.value)
    assert json.dumps(dict(entry.options), sort_keys=True) == before


async def test_set_inventory_resolves_config_entry_id_like_the_other_services(
    hass, aioclient_mock
):
    await setup_entry(hass, aioclient_mock)

    with pytest.raises(ServiceValidationError) as err:
        await _set_inventory(
            hass,
            **{
                CONF_LOCATIONS: [],
                CONF_EQUIPMENT: [],
                "config_entry_id": "nope",
            },
        )

    assert err.value.translation_key == "entry_not_found"
