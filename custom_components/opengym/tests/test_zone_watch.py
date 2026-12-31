"""Zone entry events: ``opengym_location_entered`` once per entry (contract §9).

The watcher observes ``state_changed`` and turns a tracker's outside-to-inside
move into exactly one event. It writes nothing: the current location is left to
``opengym.set_location`` and the select (contract §9.2).
"""

from __future__ import annotations

from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_capture_events,
    async_mock_service,
)

from custom_components.opengym.const import CONF_LOCATIONS, DOMAIN
from custom_components.opengym.inventory import normalize_locations
from custom_components.opengym.location import async_set_current_location
from custom_components.opengym.tests.common import setup_entry
from custom_components.opengym.zone_watch import EVENT_LOCATION_ENTERED

PHONE = "device_tracker.phone"
TABLET = "device_tracker.tablet"
GYM = {"id": "gym", "name": "Gym", "zone": "zone.gym", "tracker": PHONE}
GARAGE = {"id": "garage", "name": "Garage", "zone": "zone.garage", "tracker": TABLET}


def _options(*locations):
    """Entry options holding exactly these locations (equipment stays empty)."""
    return {CONF_LOCATIONS: list(normalize_locations(locations))}


async def _setup(
    hass: HomeAssistant, aioclient_mock, *locations, outside: str = "not_home"
) -> MockConfigEntry:
    """A set-up entry watching `locations`, with every tracker outside its zone."""
    for row in normalize_locations(locations):
        if row["tracker"]:
            hass.states.async_set(row["tracker"], outside)
    return await setup_entry(hass, aioclient_mock, options=_options(*locations))


async def test_entering_the_zone_fires_once_and_staying_inside_fires_nothing(
    hass, aioclient_mock
):
    """kills: event fired on every state change instead of on the edge."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    await _setup(hass, aioclient_mock, GYM)

    hass.states.async_set(PHONE, "gym")
    await hass.async_block_till_done()

    assert [event.data for event in events] == [
        {
            "location_id": "gym",
            "location_name": "Gym",
            "zone": "zone.gym",
            "entity_id": PHONE,
        }
    ]

    # A tracker inside the zone reports its position over and over; none of
    # those is another entry, and neither is re-setting the same state.
    hass.states.async_set(PHONE, "gym", {"latitude": 51.5, "longitude": -0.1})
    hass.states.async_set(PHONE, "gym", {"latitude": 51.6, "longitude": -0.2})
    await hass.async_block_till_done()

    assert len(events) == 1


async def test_leaving_re_arms_the_pair_for_the_next_entry(hass, aioclient_mock):
    """kills: watcher not re-armed after leaving."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    await _setup(hass, aioclient_mock, GYM)

    hass.states.async_set(PHONE, "gym")
    hass.states.async_set(PHONE, "not_home")
    await hass.async_block_till_done()
    assert len(events) == 1

    hass.states.async_set(PHONE, "gym")
    await hass.async_block_till_done()

    assert [event.data["location_id"] for event in events] == ["gym", "gym"]


async def test_a_change_to_another_entity_fires_nothing(hass, aioclient_mock):
    """kills: an unrelated entity change fires an event."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    await _setup(hass, aioclient_mock, GYM, GARAGE)

    # An entity that is not a watched tracker, even one whose state reads like
    # a zone slug, is not a move into any location.
    hass.states.async_set("sensor.phone_battery", "gym")
    hass.states.async_set("zone.gym", "gym")
    await hass.async_block_till_done()
    assert events == []

    # The other location's tracker moves only that location: one event, and
    # not one per watched location.
    hass.states.async_set(TABLET, "garage")
    await hass.async_block_till_done()
    assert [event.data["location_id"] for event in events] == ["garage"]


async def test_an_entry_does_not_set_the_current_location(hass, aioclient_mock):
    """kills: the handler sets the current location."""
    entry = await _setup(hass, aioclient_mock, GYM, GARAGE)
    coordinator = entry.runtime_data
    await async_set_current_location(coordinator, "garage")
    calls = async_mock_service(hass, DOMAIN, "set_location")
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)

    hass.states.async_set(PHONE, "gym")
    await hass.async_block_till_done()

    assert len(events) == 1
    assert calls == []
    assert coordinator.current_location_id == "garage"


async def test_a_location_without_a_zone_or_a_tracker_is_skipped(hass, aioclient_mock):
    """A location missing either end of the pair owns no edge, so it never fires."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    await _setup(
        hass,
        aioclient_mock,
        {"id": "gym", "name": "Gym", "zone": "zone.gym"},
        {"id": "garage", "name": "Garage", "tracker": PHONE},
    )

    hass.states.async_set(PHONE, "gym")
    await hass.async_block_till_done()

    assert events == []


async def test_unloading_the_entry_stops_the_watcher(hass, aioclient_mock):
    """kills: the listener outlives the entry that started it."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    entry = await _setup(hass, aioclient_mock, GYM)

    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    hass.states.async_set(PHONE, "gym")
    await hass.async_block_till_done()

    assert events == []


async def test_an_entity_already_inside_at_setup_is_not_entering_again(
    hass, aioclient_mock
):
    """kills: an attribute update inside the zone counts as an entry after setup."""
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)
    await _setup(hass, aioclient_mock, GYM, outside="gym")

    hass.states.async_set(PHONE, "gym", {"latitude": 51.5})
    await hass.async_block_till_done()

    assert events == []


async def test_an_options_reload_watches_the_new_locations(hass, aioclient_mock):
    """kills: the watcher keeps the locations it was set up with across a reload."""
    entry = await _setup(hass, aioclient_mock, GYM)
    hass.config_entries.async_update_entry(
        entry,
        options=_options(
            {**GYM, "id": "office", "name": "Office", "zone": "zone.office"}
        ),
    )
    events = async_capture_events(hass, EVENT_LOCATION_ENTERED)

    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    hass.states.async_set(PHONE, "gym")  # no longer a stored location
    await hass.async_block_till_done()
    assert events == []

    hass.states.async_set(PHONE, "office")
    await hass.async_block_till_done()

    assert [event.data for event in events] == [
        {
            "location_id": "office",
            "location_name": "Office",
            "zone": "zone.office",
            "entity_id": PHONE,
        }
    ]
