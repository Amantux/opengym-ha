"""The current location: one value in entry.options, a select and an equipment count.

Every test names in its docstring the mutation that turns it red ("kills:"), so a
regression says which invariant it broke. The point of the card is that there is
one home for the value — a reload must read back what the writer stored — and
that both the action and the select go through that one writer.
"""

from __future__ import annotations

import logging

import pytest
from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import ATTR_ENTITY_ID
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.restore_state import RestoreEntity
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.opengym import inventory, location
from custom_components.opengym.const import (
    CONF_CURRENT_LOCATION,
    CONF_EQUIPMENT,
    CONF_LOCATIONS,
    DOMAIN,
)
from custom_components.opengym.tests.common import ALEX, make_entry, summary

HOME = {"id": "home00000000001", "name": "Home", "zone": "zone.home", "radius": None}
STUDIO = {"id": "studio000000002", "name": "Studio", "zone": None, "radius": None}


def _equipment(location_row, name, equipment_id):
    """One stored equipment row, in the shape set_inventory writes."""
    return {
        "id": equipment_id,
        "location_id": location_row["id"],
        "name": name,
        "kind": "machine",
        "load_scheme": "selectorized",
        "unit": "kg",
        "increment": None,
        "muscle_groups": [],
        "capabilities": [],
    }


BENCH = _equipment(HOME, "Bench", "bench0000000001")
RACK = _equipment(HOME, "Rack", "rack00000000002")
CABLE = _equipment(STUDIO, "Cable tower", "cable0000000003")


async def _entry(
    hass,
    aioclient_mock,
    *,
    locations=(HOME, STUDIO),
    equipment=(BENCH, RACK, CABLE),
    current=None,
    extra=None,
):
    """An entry whose options hold the inventory (and optionally a current location)."""
    aioclient_mock.get("http://local-opengym:8099/ha/v1/summary", json=summary(ALEX))
    entry: MockConfigEntry = make_entry(hass)
    options = {
        CONF_LOCATIONS: list(locations),
        CONF_EQUIPMENT: list(equipment),
        **(extra or {}),
    }
    if current is not None:
        options[CONF_CURRENT_LOCATION] = current
    hass.config_entries.async_update_entry(entry, options=options)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _select_id(hass, entry) -> str:
    found = er.async_get(hass).async_get_entity_id(
        "select", DOMAIN, f"{entry.entry_id}-location"
    )
    assert found is not None
    return found


def _count_id(hass, entry) -> str:
    found = er.async_get(hass).async_get_entity_id(
        "sensor", DOMAIN, f"{entry.entry_id}-equipment_count"
    )
    assert found is not None
    return found


async def _set(hass, **data):
    return await hass.services.async_call(
        DOMAIN, "set_location", data, blocking=True, return_response=True
    )


# --- one home, one writer ---------------------------------------------------


async def test_set_location_writes_options_and_the_value_survives_a_reload(hass, aioclient_mock):
    """kills: a coordinator-RAM or restore-state copy the reload loses or that diverges."""
    entry = await _entry(hass, aioclient_mock, extra={"keep": "me"})
    assert hass.states.get(_select_id(hass, entry)).state == inventory.RESERVED_LOCATION_NAME
    coordinator = entry.runtime_data

    await _set(hass, location="Home")

    assert entry.options == {
        "keep": "me",
        CONF_LOCATIONS: [HOME, STUDIO],
        CONF_EQUIPMENT: [BENCH, RACK, CABLE],
        CONF_CURRENT_LOCATION: HOME["id"],
    }
    assert hass.states.get(_select_id(hass, entry)).state == "Home"
    assert hass.states.get(_count_id(hass, entry)).state == "2"
    # No reload: writing options does not reload this integration, so the writer
    # told the entities directly and the coordinator is the same object.
    assert entry.runtime_data is coordinator
    assert entry.state is ConfigEntryState.LOADED

    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()

    assert entry.options[CONF_CURRENT_LOCATION] == HOME["id"]
    assert hass.states.get(_select_id(hass, entry)).state == "Home"
    assert hass.states.get(_count_id(hass, entry)).state == "2"


@pytest.mark.parametrize(
    "data",
    [
        {"location": "No location"},
        {"location": "no LOCATION"},
        {"location": ""},
        {"location": None},
        {},
    ],
)
async def test_clearing_leaves_no_current_location(hass, aioclient_mock, data):
    """kills: clearing only for one spelling (or only for the action's absence) and leaving a stale id."""
    entry = await _entry(hass, aioclient_mock, current=HOME["id"])

    await _set(hass, **data)

    assert entry.options[CONF_CURRENT_LOCATION] is None
    assert hass.states.get(_select_id(hass, entry)).state == inventory.RESERVED_LOCATION_NAME
    assert hass.states.get(_count_id(hass, entry)).state == "0"


@pytest.mark.parametrize("ident", ["Cellar", "gone0000000000"])
async def test_an_unknown_location_errors_naming_it_and_writes_nothing(hass, aioclient_mock, ident):
    """kills: treating an unknown location as a clear, or writing before the check."""
    entry = await _entry(hass, aioclient_mock, current=HOME["id"])

    with pytest.raises(ServiceValidationError) as err:
        await _set(hass, location=ident)

    assert ident in str(err.value)
    assert entry.options[CONF_CURRENT_LOCATION] == HOME["id"]


async def test_a_dangling_current_location_reads_as_no_location_with_a_warning(
    hass, aioclient_mock, caplog
):
    """kills: raising on a removed location, or keeping its id as the current one."""
    with caplog.at_level(logging.WARNING, logger="custom_components.opengym.location"):
        entry = await _entry(hass, aioclient_mock, current="removed00000001")

    assert entry.state is ConfigEntryState.LOADED
    assert "no longer in the inventory" in caplog.text
    assert hass.states.get(_select_id(hass, entry)).state == inventory.RESERVED_LOCATION_NAME
    count = hass.states.get(_count_id(hass, entry))
    assert count.state == "0"
    assert count.attributes["location"] is None


# --- the select ------------------------------------------------------------


async def test_select_lists_names_in_inventory_order_and_writes_through_the_one_writer(
    hass, aioclient_mock, monkeypatch
):
    """kills: sorting the names, moving the sentinel, or a second write path beside location.async_set."""
    entry = await _entry(hass, aioclient_mock, locations=[STUDIO, HOME])
    entity = hass.data["select"].get_entity(_select_id(hass, entry))

    assert entity.options == ["Studio", "Home", inventory.RESERVED_LOCATION_NAME]
    assert entity.current_option == inventory.RESERVED_LOCATION_NAME
    # The options are the one home; a restore copy could only disagree with them.
    assert not isinstance(entity, RestoreEntity)

    written = []
    original = location.async_set

    def spy(hass_, entry_, value):
        written.append(value)
        original(hass_, entry_, value)

    monkeypatch.setattr(location, "async_set", spy)

    await hass.services.async_call(
        "select",
        "select_option",
        {ATTR_ENTITY_ID: _select_id(hass, entry), "option": "Studio"},
        blocking=True,
    )

    assert written == [STUDIO["id"]]
    assert entry.options[CONF_CURRENT_LOCATION] == STUDIO["id"]
    assert hass.states.get(_select_id(hass, entry)).state == "Studio"

    written.clear()
    await hass.services.async_call(
        "select",
        "select_option",
        {ATTR_ENTITY_ID: _select_id(hass, entry), "option": inventory.RESERVED_LOCATION_NAME},
        blocking=True,
    )

    assert written == [None]
    assert entry.options[CONF_CURRENT_LOCATION] is None


# --- the equipment count ---------------------------------------------------


async def test_the_count_follows_the_current_location_and_its_equipment(hass, aioclient_mock):
    """kills: counting every row, counting another location's rows, or caching the count."""
    entry = await _entry(hass, aioclient_mock, current=HOME["id"])

    count = hass.states.get(_count_id(hass, entry))
    assert count.state == "2"
    assert count.attributes["location"] == "Home"

    await hass.services.async_call(
        DOMAIN,
        "set_inventory",
        {CONF_LOCATIONS: [HOME, STUDIO], CONF_EQUIPMENT: [BENCH, CABLE]},
        blocking=True,
    )
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()

    count = hass.states.get(_count_id(hass, entry))
    assert count.state == "1"
    assert count.attributes["location"] == "Home"

    await _set(hass)

    count = hass.states.get(_count_id(hass, entry))
    assert count.state == "0"
    assert count.attributes["location"] is None
