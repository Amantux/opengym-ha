"""opengym.list_exercises: the catalogue, on demand, filtered by the location.

Every test names in its docstring the mutation that turns it red ("kills:"), so
a regression says which invariant it broke. The point of the service is the
difference the prior implementation hid: "no exercises at this location" and
"no catalogue known" are never the same answer, and only the first is a list.
"""

from __future__ import annotations

import logging

import pytest
from homeassistant.config_entries import ConfigEntryState
from homeassistant.exceptions import ServiceValidationError

from custom_components.opengym.const import (
    CONF_COACH_CONTEXT,
    CONF_EQUIPMENT,
    CONF_LOCATIONS,
    DOMAIN,
)
from custom_components.opengym.tests.common import BASE, TOKEN, calls, setup_entry

EXERCISES_URL = f"{BASE}/ha/v1/exercises"

HOME = {"id": "home00000000001", "name": "Home", "zone": "zone.home", "radius": None}
STUDIO = {"id": "studio000000002", "name": "Studio", "zone": None, "radius": None}
GARAGE = {"id": "garage000000003", "name": "Garage", "zone": None, "radius": None}


def equipment(location, name, *capabilities, equipment_id):
    """One stored equipment row, in the shape set_inventory writes."""
    return {
        "id": equipment_id,
        "location_id": location["id"],
        "name": name,
        "kind": "machine",
        "load_scheme": "selectorized",
        "unit": "kg",
        "increment": None,
        "muscle_groups": [],
        "capabilities": list(capabilities),
    }


BENCH = equipment(HOME, "Bench", "bench", "barbell", equipment_id="bench0000000001")
CABLE = equipment(STUDIO, "Cable tower", "cable", equipment_id="cable0000000002")
BARBELL = equipment(GARAGE, "Barbell", "barbell", equipment_id="barbell0000003")

# Library order is neither sorted by id nor by name: the service must keep it.
CATALOGUE = [
    {"id": "0300", "name": "Treadmill run", "requirements": ["treadmill"], "sets": []},
    {"id": "0025", "name": "Barbell bench press", "requirements": ["bench", "barbell"]},
    {"id": "0100", "name": "Cable fly", "requirements": ["cable"]},
    {"id": "0200", "name": "Push-up"},
]


async def _entry_with(hass, aioclient_mock, catalogue=None, **options):
    """An entry whose options hold the inventory, with `catalogue` served on demand."""
    body = {"exercises": CATALOGUE if catalogue is None else catalogue}
    aioclient_mock.get(EXERCISES_URL, json=body)
    entry = await setup_entry(hass, aioclient_mock)
    hass.config_entries.async_update_entry(entry, options=options)
    return entry


async def _list(hass, **data):
    return await hass.services.async_call(
        DOMAIN, "list_exercises", data, blocking=True, return_response=True
    )


def _ids(response) -> list[str]:
    return [exercise["id"] for exercise in response["exercises"]]


# --- the availability rule, through the service -----------------------------


async def test_a_location_lists_only_exercises_whose_every_tag_its_equipment_carries(
    hass, aioclient_mock
):
    """kills: matching any tag instead of all (Garage would keep the press), or no location filter."""
    await _entry_with(
        hass,
        aioclient_mock,
        locations=[HOME, STUDIO, GARAGE],
        equipment=[BENCH, CABLE, BARBELL],
    )

    home = await _list(hass, location="Home")
    assert _ids(home) == ["0025", "0200"]
    assert home["location"] == "Home"
    assert home["count"] == 2

    studio = await _list(hass, location="Studio")
    assert _ids(studio) == ["0100", "0200"]

    # The barbell alone cannot do the bench press: one missing tag hides it.
    garage = await _list(hass, location="Garage")
    assert _ids(garage) == ["0200"]


async def test_removing_the_equipment_hides_its_exercises_and_the_write_touched_nothing_else(
    hass, aioclient_mock
):
    """kills: a cached or polled catalogue, or an inventory write that drops other options.

    The history half of this criterion is the library's to keep: task 5 records
    it in contract §11.
    """
    entry = await _entry_with(
        hass,
        aioclient_mock,
        locations=[HOME, STUDIO],
        equipment=[BENCH, CABLE],
        **{CONF_COACH_CONTEXT: {"keep": "me"}},
    )
    assert _ids(await _list(hass, location="Home")) == ["0025", "0200"]

    await hass.services.async_call(
        DOMAIN,
        "set_inventory",
        {CONF_LOCATIONS: [HOME, STUDIO], CONF_EQUIPMENT: [CABLE]},
        blocking=True,
        return_response=True,
    )

    assert entry.options == {
        CONF_COACH_CONTEXT: {"keep": "me"},
        CONF_LOCATIONS: [HOME, STUDIO],
        CONF_EQUIPMENT: [CABLE],
    }
    assert _ids(await _list(hass, location="Home")) == ["0200"]


async def test_no_location_returns_the_whole_catalogue_in_library_order(hass, aioclient_mock):
    """kills: sorting the catalogue by name or id, or filtering when no location is chosen."""
    await _entry_with(
        hass,
        aioclient_mock,
        locations=[HOME, STUDIO, GARAGE],
        equipment=[BENCH, CABLE, BARBELL],
    )

    response = await _list(hass)

    assert _ids(response) == ["0300", "0025", "0100", "0200"]
    assert response["count"] == 4
    assert response["location"] is None
    # The catalogue's own fields come through: the caller is not handed a stub.
    assert response["exercises"][0] == CATALOGUE[0]


# --- the location argument --------------------------------------------------


async def test_the_location_resolves_by_id_and_by_name(hass, aioclient_mock):
    """kills: accepting only ids (a name is what a human writes), or only names."""
    await _entry_with(
        hass, aioclient_mock, locations=[HOME, STUDIO], equipment=[BENCH, CABLE]
    )

    by_id = await _list(hass, location=HOME["id"])
    by_name = await _list(hass, location="  hOmE ")

    assert by_id == by_name
    assert by_id["location"] == "Home"


async def test_an_unknown_location_errors_naming_it_and_lists_the_locations(hass, aioclient_mock):
    """kills: treating an unknown location as no location (the whole catalogue returned)."""
    await _entry_with(
        hass, aioclient_mock, locations=[HOME, STUDIO], equipment=[BENCH, CABLE]
    )

    with pytest.raises(ServiceValidationError) as err:
        await _list(hass, location="Cellar")

    assert err.value.translation_key == "unknown_location"
    message = str(err.value)
    assert "Cellar" in message
    assert "Home" in message and "Studio" in message


# --- honesty on the wire ----------------------------------------------------


async def test_a_gateway_without_the_route_raises_the_deferral_not_an_empty_list(
    hass, aioclient_mock
):
    """kills: returning an empty success when GET /ha/v1/exercises 404s (the prior bug).

    The real HTTP path, as the pinned 1.4.7 api answers it. The entry stays
    healthy: a service that cannot serve a catalogue is not a broken entry.
    """
    aioclient_mock.get(EXERCISES_URL, status=404, json={"error": "not found"})
    entry = await setup_entry(hass, aioclient_mock)

    with pytest.raises(ServiceValidationError) as err:
        await _list(hass)

    assert err.value.translation_key == "exercises_unavailable"
    message = str(err.value)
    assert "no exercise catalogue yet" in message
    assert "GET /ha/v1/exercises is deferred" in message
    assert "section 7" in message
    [(_, url, _, headers)] = calls(aioclient_mock, "get", "/ha/v1/exercises")
    assert url.raw_path == "/ha/v1/exercises"
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert entry.state is ConfigEntryState.LOADED
    assert entry.runtime_data.last_update_success is True


async def test_a_malformed_catalogue_raises_loudly_instead_of_listing_nothing(
    hass, aioclient_mock, caplog
):
    """kills: the fail-open that read malformed requirements as none, or an empty success."""
    await _entry_with(
        hass,
        aioclient_mock,
        catalogue=[{"id": "0025", "name": "Press", "requirements": "bench"}],
    )

    with caplog.at_level(logging.WARNING, logger="custom_components.opengym.services"):
        with pytest.raises(ServiceValidationError) as err:
            await _list(hass)

    assert err.value.translation_key == "catalogue_malformed"
    message = str(err.value)
    assert "malformed" in message
    assert "requirements must be a list of strings" in message
    assert "malformed exercise catalogue" in caplog.text
