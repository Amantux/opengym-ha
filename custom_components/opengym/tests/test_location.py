"""The current location: opengym.set_location, the select and the sensor (contract §9.2).

The location is entry runtime state: one writer, read back by both entities and
restored after a restart by id. Nothing here is stored in the options or sent to
openGym, so these tests pin the writer, the resolution refusal, the per-location
count and the restore discard.
"""

from __future__ import annotations

import pytest
from homeassistant.const import STATE_UNKNOWN
from homeassistant.core import State
from homeassistant.exceptions import ServiceValidationError
from pytest_homeassistant_custom_component.common import mock_restore_cache_with_extra_data

from custom_components.opengym.const import CONF_EQUIPMENT, CONF_LOCATIONS, DOMAIN
from custom_components.opengym.inventory import (
    InventoryError,
    locations_by_id,
    normalize_equipment,
    normalize_locations,
)
from custom_components.opengym.location import async_set_current_location
from custom_components.opengym.tests.common import (
    entry_entity_id,
    setup_entry,
)

GARAGE = {"id": "garage", "name": "Garage"}
OFFICE = {"id": "office", "name": "Office"}
RACK = {
    "id": "rack",
    "location_id": "garage",
    "name": "Rack",
    "kind": "machine",
    "load_scheme": "selectorized",
    "unit": "kg",
    "increment": 5,
    "muscle_groups": ["back"],
    "capabilities": ["barbell"],
}
BENCH = {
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
CABLE = {
    "id": "cable",
    "location_id": "office",
    "name": "Cable tower",
    "kind": "cable",
    "load_scheme": "selectorized",
    "unit": "kg",
    "increment": 5,
    "muscle_groups": ["triceps"],
    "capabilities": ["cable"],
}

# The select entity's id, needed before setup by the restore-cache tests; the
# tests that use it fail if the entity is registered under another id.
SELECT_ID = "select.opengym_current_location"


def _options(*equipment, locations=(GARAGE, OFFICE)):
    """Entry options holding `locations` and the given equipment rows."""
    rows = normalize_locations(locations)
    return {
        CONF_LOCATIONS: list(rows),
        CONF_EQUIPMENT: list(normalize_equipment(list(equipment), locations_by_id(rows))),
    }


async def _setup(hass, aioclient_mock, *equipment, locations=(GARAGE, OFFICE)):
    return await setup_entry(
        hass,
        aioclient_mock,
        options=_options(*equipment, locations=locations),
    )


async def _set(hass, **data):
    return await hass.services.async_call(
        DOMAIN, "set_location", data, blocking=True, return_response=True
    )


# --- one writer, read by both entities --------------------------------------


async def test_the_service_and_the_select_read_one_current_location(hass, aioclient_mock):
    """kills: select and service write different stores."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)
    coordinator = entry.runtime_data
    select_id = entry_entity_id(hass, entry, "select", "current_location")
    sensor_id = entry_entity_id(hass, entry, "sensor", "current_location_equipment")

    result = await _set(hass, location="  gArAgE ")
    await hass.async_block_till_done()

    assert result == {"location_id": "garage", "location_name": "Garage", "is_set": True}
    assert coordinator.current_location_id == "garage"
    assert hass.states.get(select_id).state == "Garage"
    assert hass.states.get(sensor_id).state == "2"

    # The reverse direction goes through the same writer: the entity's option
    # is the coordinator's value, not a second store.
    await hass.services.async_call(
        "select",
        "select_option",
        {"entity_id": select_id, "option": "Office"},
        blocking=True,
    )
    await hass.async_block_till_done()

    assert coordinator.current_location_id == "office"
    assert hass.states.get(select_id).state == "Office"
    assert hass.states.get(sensor_id).state == "1"


async def test_clearing_the_location_clears_the_select_and_the_count(hass, aioclient_mock):
    """kills: null location leaves the previous selection and count in place."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)
    select_id = entry_entity_id(hass, entry, "select", "current_location")
    sensor_id = entry_entity_id(hass, entry, "sensor", "current_location_equipment")
    await _set(hass, location="garage")

    result = await _set(hass, location=None)
    await hass.async_block_till_done()

    assert result == {"location_id": None, "location_name": None, "is_set": False}
    assert entry.runtime_data.current_location_id is None
    assert hass.states.get(select_id).state == "No location"
    sensor = hass.states.get(sensor_id)
    assert sensor.state == STATE_UNKNOWN
    assert sensor.attributes["location_id"] is None
    assert sensor.attributes["location_name"] is None
    assert sensor.attributes["equipment"] == []


# --- refusals --------------------------------------------------------------


async def test_an_unknown_location_leaves_the_current_one_untouched(hass, aioclient_mock):
    """kills: unknown location set anyway."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)
    coordinator = entry.runtime_data
    select_id = entry_entity_id(hass, entry, "select", "current_location")
    sensor_id = entry_entity_id(hass, entry, "sensor", "current_location_equipment")
    await _set(hass, location="garage")

    with pytest.raises(ServiceValidationError) as err:
        await _set(hass, location="cellar")

    assert err.value.translation_key == "unknown_location"
    assert coordinator.current_location_id == "garage"
    assert hass.states.get(select_id).state == "Garage"
    assert hass.states.get(sensor_id).state == "2"


async def test_the_writer_refuses_an_id_that_is_not_a_stored_location(hass, aioclient_mock):
    """kills: writer stores an id that is not in the locations option."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)
    coordinator = entry.runtime_data
    await async_set_current_location(coordinator, "garage")

    with pytest.raises(InventoryError):
        await async_set_current_location(coordinator, "cellar")

    assert coordinator.current_location_id == "garage"


# --- the equipment count ---------------------------------------------------


async def test_the_sensor_counts_only_the_current_locations_equipment(hass, aioclient_mock):
    """kills: sensor counts every location's equipment."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)
    sensor_id = entry_entity_id(hass, entry, "sensor", "current_location_equipment")

    await _set(hass, location="garage")
    await hass.async_block_till_done()

    sensor = hass.states.get(sensor_id)
    assert sensor.state == "2"
    assert sensor.attributes["location_id"] == "garage"
    assert sensor.attributes["location_name"] == "Garage"
    assert sensor.attributes["equipment"] == ["Rack", "Bench"]


# --- restore ---------------------------------------------------------------


async def test_restore_keeps_the_stored_id(hass, aioclient_mock):
    """kills: restore ignores the stored id and the select comes up cleared."""
    mock_restore_cache_with_extra_data(
        hass, [(State(SELECT_ID, "Garage"), {"location_id": "garage"})]
    )

    entry = await _setup(hass, aioclient_mock, RACK, BENCH, CABLE)

    assert entry.runtime_data.current_location_id == "garage"
    assert hass.states.get(SELECT_ID).state == "Garage"
    assert hass.states.get(SELECT_ID).attributes["options"] == [
        "Garage",
        "Office",
        "No location",
    ]


async def test_restore_discards_a_location_that_is_no_longer_stored(hass, aioclient_mock):
    """kills: restore keeps a deleted location."""
    mock_restore_cache_with_extra_data(
        hass, [(State(SELECT_ID, "Office"), {"location_id": "office"})]
    )

    entry = await _setup(hass, aioclient_mock, RACK, locations=(GARAGE,))

    assert entry.runtime_data.current_location_id is None
    assert hass.states.get(SELECT_ID).state == "No location"
    assert hass.states.get(SELECT_ID).attributes["options"] == ["Garage", "No location"]
