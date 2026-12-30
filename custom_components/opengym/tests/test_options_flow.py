"""The options flow's "Locations & equipment" section (inventory.py, contract §9).

The section collects rows in the flow's own state and writes both options lists
once, when the owner saves. Every test here names the mutation it kills, because
each one is a bug this section exists to stop: a half-applied inventory written
step by step, a refused row that still reached the entry, equipment orphaned by
a removed location, or rows that live only in the flow and so survive no restart.
"""

from __future__ import annotations

import pytest
from homeassistant.data_entry_flow import FlowResultType

from custom_components.opengym.const import CONF_EQUIPMENT, CONF_LOCATIONS
from custom_components.opengym.tests.common import setup_entry

LOCATION = {"id": "garage000000001", "name": "Garage", "zone": None, "radius": None}
BENCH = {
    "id": "bench0000000001",
    "location_id": LOCATION["id"],
    "name": "Bench",
    "kind": "freeweight",
    "load_scheme": "plate_loaded",
    "unit": "kg",
    "increment": None,
    "muscle_groups": [],
    "capabilities": [],
}


@pytest.fixture
async def entry(hass, aioclient_mock):
    return await setup_entry(hass, aioclient_mock)


async def _open(hass, entry) -> dict:
    """The section's menu, reached from the integration's options menu."""
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.MENU
    assert "inventory" in result["menu_options"]
    result = await hass.config_entries.options.async_configure(
        result["flow_id"], {"next_step_id": "inventory"}
    )
    assert result["type"] is FlowResultType.MENU
    return result


async def _step(hass, result: dict, step: str) -> dict:
    """The form of one step of the section."""
    result = await hass.config_entries.options.async_configure(
        result["flow_id"], {"next_step_id": step}
    )
    assert result["type"] is FlowResultType.FORM, result
    return result


async def _submit(hass, result: dict, data: dict) -> dict:
    return await hass.config_entries.options.async_configure(result["flow_id"], data)


def _options(result: dict, field: str) -> list:
    """The selector's choices on a step's form, as {value, label} dicts."""
    schema = result["data_schema"].schema
    [selector] = [value for key, value in schema.items() if str(key) == field]
    return selector.config["options"]


def _equipment(**overrides) -> dict:
    """A complete equipment form submission."""
    return {
        "name": "Bench",
        "kind": "freeweight",
        "load_scheme": "plate_loaded",
        "unit": "kg",
        "increment": 2.5,
        "muscle_groups": "chest, triceps",
        "capabilities": "Barbell, Rack",
    } | overrides


async def test_a_location_and_equipment_are_written_together_only_when_saved(hass, entry):
    """Kills: writing entry.options on each step instead of once at the end."""
    hass.config_entries.async_update_entry(entry, options={"keep": "me"})
    result = await _open(hass, entry)
    result = await _step(hass, result, "inventory_add_location")
    result = await _submit(hass, result, {"name": " Garage ", "zone": "zone.garage"})
    assert result["type"] is FlowResultType.MENU
    assert entry.options == {"keep": "me"}  # nothing written yet

    result = await _step(hass, result, "inventory_add_equipment")
    [location] = _options(result, "location_id")
    result = await _submit(hass, result, _equipment(location_id=location["value"]))
    assert result["type"] is FlowResultType.MENU
    assert entry.options == {"keep": "me"}

    result = await _submit(hass, result, {"next_step_id": "inventory_done"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    [stored] = entry.options[CONF_LOCATIONS]
    assert stored["name"] == "Garage"  # stripped
    assert stored["zone"] == "zone.garage"
    assert stored["radius"] is None
    assert len(stored["id"]) == 32  # minted, not taken from the name
    [item] = entry.options[CONF_EQUIPMENT]
    assert item == {
        "id": item["id"],
        "location_id": stored["id"],
        "name": "Bench",
        "kind": "freeweight",
        "load_scheme": "plate_loaded",
        "unit": "kg",
        "increment": 2.5,
        "muscle_groups": ["chest", "triceps"],
        "capabilities": ["barbell", "rack"],  # the model lower-cases tags
    }
    assert entry.options["keep"] == "me"  # unrelated options survive


async def test_a_duplicate_equipment_name_is_refused_naming_the_location_and_name(hass, entry):
    """Kills: accepting a repeated name in one location, or saving a refused section."""
    hass.config_entries.async_update_entry(entry, options={"keep": "me"})
    result = await _open(hass, entry)
    result = await _step(hass, result, "inventory_add_location")
    result = await _submit(hass, result, {"name": "Garage"})
    result = await _step(hass, result, "inventory_add_equipment")
    [location] = _options(result, "location_id")
    data = _equipment(location_id=location["value"])
    result = await _submit(hass, result, data)
    assert result["type"] is FlowResultType.MENU

    result = await _step(hass, result, "inventory_add_equipment")
    result = await _submit(hass, result, data)

    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "inventory_invalid"}
    assert result["description_placeholders"]["message"] == (
        "location 'Garage' already has equipment named 'Bench'; "
        "names must be unique within one location"
    )
    assert entry.options == {"keep": "me"}  # the refusal saved nothing


async def test_removing_a_location_that_holds_equipment_is_refused_and_names_it(hass, entry):
    """Kills: dropping the location row and leaving its equipment behind."""
    hass.config_entries.async_update_entry(
        entry, options={CONF_LOCATIONS: [LOCATION], CONF_EQUIPMENT: [BENCH]}
    )
    result = await _open(hass, entry)
    result = await _step(hass, result, "inventory_remove")

    refused = await _submit(hass, result, {"remove_locations": [LOCATION["id"]]})
    assert refused["type"] is FlowResultType.FORM
    assert refused["errors"] == {"base": "location_holds_equipment"}
    assert refused["description_placeholders"]["holding"] == "Garage"
    assert entry.options[CONF_LOCATIONS] == [LOCATION]
    assert entry.options[CONF_EQUIPMENT] == [BENCH]

    # Equipment alone may go; the location follows once it is empty.
    result = await _submit(hass, refused, {"remove_equipment": [BENCH["id"]]})
    assert result["type"] is FlowResultType.MENU
    assert entry.options[CONF_EQUIPMENT] == [BENCH]  # still only in the flow
    result = await _step(hass, result, "inventory_remove")
    result = await _submit(hass, result, {"remove_locations": [LOCATION["id"]]})
    assert result["type"] is FlowResultType.MENU

    result = await _submit(hass, result, {"next_step_id": "inventory_done"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_LOCATIONS] == []
    assert entry.options[CONF_EQUIPMENT] == []


async def test_a_refused_save_writes_nothing_and_repeats_the_model_message(hass, entry):
    """Kills: writing the lists before normalize_* has accepted them."""
    options = {
        CONF_LOCATIONS: [LOCATION],
        # Saved by hand: its location is not in the list, so the model refuses it.
        CONF_EQUIPMENT: [{**BENCH, "location_id": "gone"}],
    }
    hass.config_entries.async_update_entry(entry, options=options)
    result = await _open(hass, entry)

    result = await _submit(hass, result, {"next_step_id": "inventory_done"})

    assert result["type"] is FlowResultType.MENU
    assert result["description_placeholders"]["message"] == (
        "equipment 'Bench' refers to an unknown location 'gone'"
    )
    assert entry.options[CONF_LOCATIONS] == [LOCATION]
    assert entry.options[CONF_EQUIPMENT] == [{**BENCH, "location_id": "gone"}]


async def test_the_inventory_round_trips_through_a_restart(hass, entry):
    """Kills: holding the rows in the flow or in an instance instead of entry.options."""
    result = await _open(hass, entry)
    result = await _step(hass, result, "inventory_add_location")
    result = await _submit(hass, result, {"name": "Garage", "radius": 30})
    result = await _step(hass, result, "inventory_add_equipment")
    [location] = _options(result, "location_id")
    result = await _submit(hass, result, _equipment(location_id=location["value"]))
    result = await _submit(hass, result, {"next_step_id": "inventory_done"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    stored = (list(entry.options[CONF_LOCATIONS]), list(entry.options[CONF_EQUIPMENT]))

    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()

    assert (entry.options[CONF_LOCATIONS], entry.options[CONF_EQUIPMENT]) == stored
    result = await _open(hass, entry)
    assert result["description_placeholders"]["locations"] == "Garage"
    assert result["description_placeholders"]["equipment"] == "Bench (Garage)"
