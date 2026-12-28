"""opengym.list_exercises over the gateway catalogue (docs/contract.md §9.1).

The catalogue is fetched by the coordinator on every refresh and the filtered
list is computed on every call from the entry's options — nothing here is a
second store. These tests pin that, plus the refusal to guess a location.
"""

from __future__ import annotations

import copy

import pytest
from homeassistant.exceptions import ServiceValidationError

from custom_components.opengym.const import CONF_EQUIPMENT, CONF_LOCATIONS, DOMAIN
from custom_components.opengym.coordinator import OpenGymConnectionError
from custom_components.opengym.inventory import (
    locations_by_id,
    normalize_equipment,
    normalize_locations,
)
from custom_components.opengym.tests.common import (
    ALEX,
    EXERCISES_URL,
    SUMMARY_URL,
    make_entry,
    setup_entry,
    summary,
)

GARAGE = {"id": "garage", "name": "Garage"}
OFFICE = {"id": "office", "name": "Office"}

# Upstream's list shape (contract §9.1): one row per exercise in library order,
# `requirements` the capability tags availability matches on and optional.
CATALOGUE = [
    {"id": "squat", "name": "Back squat", "requirements": ["barbell"]},
    {"id": "bench-press", "name": "Bench press", "requirements": ["barbell", "bench"]},
    {"id": "pushup", "name": "Push-up"},
    {"id": "pushdown", "name": "Cable pushdown", "requirements": ["cable"]},
]

# Equipment rows as the entry options hold them (canonical inventory shape).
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


def options(*equipment):
    """Entry options holding the Garage/Office locations and `equipment` rows."""
    locations = normalize_locations([GARAGE, OFFICE])
    rows = normalize_equipment(list(equipment), locations_by_id(locations))
    return {CONF_LOCATIONS: list(locations), CONF_EQUIPMENT: list(rows)}


async def _setup(hass, aioclient_mock, *equipment):
    """A loaded entry whose inventory is `equipment` and whose gateway serves the catalogue."""
    return await setup_entry(
        hass,
        aioclient_mock,
        options=options(*equipment),
        exercises=copy.deepcopy(CATALOGUE),
    )


async def _list(hass, **data):
    return await hass.services.async_call(
        DOMAIN, "list_exercises", data, blocking=True, return_response=True
    )


def _ids(exercises):
    return [exercise["id"] for exercise in exercises]


# --- the subset rule -------------------------------------------------------


async def test_the_catalogue_is_filtered_to_the_location_equipment(hass, aioclient_mock):
    """kills: subset rule weakened from all() to any()."""
    await _setup(hass, aioclient_mock, RACK)

    result = await _list(hass, location="  gArAgE ")

    # The rack carries "barbell" but not "bench", so the bench press is out;
    # an any() rule would keep it.
    assert result == {
        "location_id": "garage",
        "location_name": "Garage",
        "exercises": [CATALOGUE[0], CATALOGUE[2]],
    }


async def test_equipment_at_another_location_does_not_satisfy_an_exercise(hass, aioclient_mock):
    """kills: the location filter dropped, so another room's cable satisfies pushdown."""
    await _setup(hass, aioclient_mock, RACK, CABLE)

    result = await _list(hass, location="garage")

    assert _ids(result["exercises"]) == ["squat", "pushup"]


# --- resolving the location ------------------------------------------------


async def test_an_unknown_location_refuses_and_lists_the_known_locations(hass, aioclient_mock):
    """kills: unknown location returns the whole catalogue instead of refusing."""
    await _setup(hass, aioclient_mock, RACK)

    with pytest.raises(ServiceValidationError) as err:
        await _list(hass, location="cellar")

    assert err.value.translation_key == "unknown_location"
    assert "Garage (garage)" in str(err.value)
    assert "Office (office)" in str(err.value)


async def test_an_ambiguous_location_refuses_and_lists_the_candidates(hass, aioclient_mock):
    """kills: an ambiguous location picks the first match instead of refusing."""
    locations = normalize_locations(
        [{"id": "shed-a", "name": "Shed"}, {"id": "shed-b", "name": "SHED"}]
    )
    await setup_entry(
        hass,
        aioclient_mock,
        options={CONF_LOCATIONS: list(locations), CONF_EQUIPMENT: []},
        exercises=copy.deepcopy(CATALOGUE),
    )

    with pytest.raises(ServiceValidationError) as err:
        await _list(hass, location="shed")

    assert err.value.translation_key == "ambiguous_location"
    assert "Shed (shed-a)" in str(err.value)
    assert "SHED (shed-b)" in str(err.value)


# --- no location -----------------------------------------------------------


async def test_without_a_location_returns_the_whole_catalogue_in_library_order(
    hass, aioclient_mock
):
    """kills: no location gets the filtered list instead of the catalogue object."""
    entry = await _setup(hass, aioclient_mock, RACK)

    for result in (await _list(hass), await _list(hass, location=None)):
        assert result == {
            "location_id": None,
            "location_name": None,
            "exercises": CATALOGUE,
        }
        assert _ids(result["exercises"]) == ["squat", "bench-press", "pushup", "pushdown"]

    assert (await _list(hass))["exercises"] == entry.runtime_data.exercises


# --- recomputed, never cached ----------------------------------------------


async def test_filtering_reads_the_stored_options_on_every_call(hass, aioclient_mock):
    """kills: filtered result cached in a second store."""
    entry = await _setup(hass, aioclient_mock, RACK, BENCH)
    before = copy.deepcopy(dict(entry.options))
    first = await _list(hass, location="garage")
    assert _ids(first["exercises"]) == ["squat", "bench-press", "pushup"]

    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            CONF_EQUIPMENT: [
                row for row in entry.options[CONF_EQUIPMENT] if row["id"] != "bench"
            ],
        },
    )
    await hass.async_block_till_done()

    changed = sorted(
        key
        for key in before.keys() | entry.options.keys()
        if before.get(key) != entry.options.get(key)
    )
    assert changed == [CONF_EQUIPMENT]
    assert entry.options[CONF_LOCATIONS] == before[CONF_LOCATIONS]
    # The catalogue itself did not change; only the options did.
    assert entry.runtime_data.exercises == CATALOGUE

    second = await _list(hass, location="garage")
    assert _ids(second["exercises"]) == ["squat", "pushup"]


# --- the catalogue is optional context, not the health signal -------------


async def test_a_catalogue_failure_keeps_the_previous_list_and_the_summary_health(
    hass, aioclient_mock
):
    """kills: a catalogue error fails the whole update and blanks every sensor."""
    entry = await _setup(hass, aioclient_mock, RACK)
    coordinator = entry.runtime_data
    assert coordinator.exercises == CATALOGUE

    aioclient_mock.clear_requests()
    aioclient_mock.get(SUMMARY_URL, json=summary(ALEX))
    aioclient_mock.get(EXERCISES_URL, status=500, json={"error": "upstream detail"})
    await coordinator.async_refresh()
    await hass.async_block_till_done()

    assert coordinator.last_update_success is True
    assert coordinator.exercises == CATALOGUE
    result = await _list(hass, location="garage")
    assert _ids(result["exercises"]) == ["squat", "pushup"]


async def test_a_missing_catalogue_does_not_fail_setup(hass, aioclient_mock):
    """kills: an absent route (the deferred gateway) stops the integration loading."""
    # The route the pinned gateway does not serve yet answers 404.
    aioclient_mock.get(SUMMARY_URL, json=summary(ALEX))
    aioclient_mock.get(EXERCISES_URL, status=404, json={"error": "not found"})
    entry = make_entry(hass, options=options(RACK))
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()

    assert entry.runtime_data.last_update_success is True
    assert entry.runtime_data.exercises == []
    assert (await _list(hass, location="garage"))["exercises"] == []


async def test_a_payload_that_is_not_a_list_is_a_connection_error(hass, aioclient_mock):
    """kills: a JSON object that is not the catalogue is stored as one."""
    aioclient_mock.get(SUMMARY_URL, json=summary(ALEX))
    aioclient_mock.get(EXERCISES_URL, json={"exercises": {"id": "squat"}})
    entry = make_entry(hass, options=options(RACK))
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()

    assert entry.runtime_data.exercises == []
    with pytest.raises(OpenGymConnectionError):
        await entry.runtime_data.client.async_get_exercises()
