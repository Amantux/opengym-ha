"""The zone watch: one ``opengym_location_entered`` per entry, nothing else.

Every test names the mutation it kills. The watcher observes zone occupancy
and fires the event for the owner's automations; it never writes the current
location, never calls a service, and never starts a session.
"""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.opengym import location, services, zone_watch
from custom_components.opengym.const import (
    CONF_CURRENT_LOCATION,
    CONF_EQUIPMENT,
    CONF_LOCATIONS,
    DOMAIN,
    EVENT_LOCATION_ENTERED,
)
from custom_components.opengym.tests.common import ALEX, SUMMARY_URL, make_entry, summary

HOME = {"id": "home00000000001", "name": "Home", "zone": "zone.home", "radius": None}
# A location with no zone binds no geography: it can never be "entered".
STUDIO = {"id": "studio000000002", "name": "Studio", "zone": None, "radius": None}
GYM = {"id": "gym000000000003", "name": "Gym", "zone": "zone.gym", "radius": None}


async def _setup(
    hass: HomeAssistant, aioclient_mock, locations: list[dict[str, Any]]
) -> MockConfigEntry:
    """A set-up entry whose options hold the given locations, through the real wiring."""
    aioclient_mock.get(SUMMARY_URL, json=summary(ALEX))
    entry = make_entry(hass)
    hass.config_entries.async_update_entry(
        entry, options={CONF_LOCATIONS: list(locations), CONF_EQUIPMENT: []}
    )
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _collector(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Records every ``opengym_location_entered`` the bus carries from here on."""
    seen: list[dict[str, Any]] = []
    hass.bus.async_listen(EVENT_LOCATION_ENTERED, lambda event: seen.append(dict(event.data)))
    return seen


def _fire(hass: HomeAssistant, event_type: str, entity_id: str) -> None:
    """One zone event, shaped as the contract announces it: the zone entity."""
    hass.bus.async_fire(event_type, {"entity_id": entity_id})


async def test_one_entry_fires_one_event(hass: HomeAssistant, aioclient_mock) -> None:
    """kills: dropping the disarm, so a second tracker entering repeats the entry."""
    await _setup(hass, aioclient_mock, [HOME])
    seen = _collector(hass)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    await hass.async_block_till_done()

    assert len(seen) == 1


async def test_leave_rearms_so_the_next_entry_fires_again(
    hass: HomeAssistant, aioclient_mock
) -> None:
    """kills: a leave that never re-arms, silencing every entry after the first."""
    await _setup(hass, aioclient_mock, [HOME])
    seen = _collector(hass)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_LEAVE, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    await hass.async_block_till_done()

    assert len(seen) == 2


async def test_the_payload_names_the_location_and_its_zone(
    hass: HomeAssistant, aioclient_mock
) -> None:
    """kills: a payload missing location_id, location_name, zone or entity_id."""
    await _setup(hass, aioclient_mock, [HOME])
    seen = _collector(hass)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    await hass.async_block_till_done()

    assert seen == [
        {
            "location_id": "home00000000001",
            "location_name": "Home",
            "zone": "zone.home",
            "entity_id": "zone.home",
        }
    ]


async def test_zone_events_never_set_the_current_location(
    hass: HomeAssistant, aioclient_mock, monkeypatch
) -> None:
    """kills: a watcher that calls opengym.set_location or writes the options itself."""
    entry = await _setup(hass, aioclient_mock, [HOME, GYM])
    # The real service, registered with the integration as usual.
    assert hass.services.has_service(DOMAIN, "set_location")
    seen = _collector(hass)

    handler_calls: list[Any] = []
    written: list[Any] = []
    real_handler = services._async_set_location
    real_set = location.async_set

    async def spy_handler(hass_, call):
        handler_calls.append(call.data)
        return await real_handler(hass_, call)

    def spy_set(hass_, entry_, value):
        written.append(value)
        real_set(hass_, entry_, value)

    monkeypatch.setattr(services, "_async_set_location", spy_handler)
    monkeypatch.setattr(location, "async_set", spy_set)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.gym")
    _fire(hass, zone_watch.EVENT_ZONE_LEAVE, "zone.home")
    await hass.async_block_till_done()

    assert len(seen) == 2  # the watch fired its events...
    assert handler_calls == []  # ...without calling the service...
    assert written == []  # ...or touching the one writer...
    # ...so the entry's options kept no current location.
    assert CONF_CURRENT_LOCATION not in entry.options


async def test_a_location_without_a_zone_is_never_entered(
    hass: HomeAssistant, aioclient_mock
) -> None:
    """kills: binding a zone-less location to every zone event."""
    await _setup(hass, aioclient_mock, [STUDIO])
    seen = _collector(hass)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_LEAVE, "zone.home")
    await hass.async_block_till_done()

    assert seen == []


async def test_an_options_write_moves_the_binding_without_a_reload(
    hass: HomeAssistant, aioclient_mock
) -> None:
    """kills: caching the bindings at setup, so an options write is seen by nobody."""
    entry = await _setup(hass, aioclient_mock, [HOME])
    seen = _collector(hass)

    # The inventory screen writes the new locations straight into the entry's
    # options; the integration does not reload on an options write.
    hass.config_entries.async_update_entry(
        entry, options={**entry.options, CONF_LOCATIONS: [GYM]}
    )
    await hass.async_block_till_done()

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")  # the removed binding
    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.gym")  # the added one
    await hass.async_block_till_done()

    assert [e["location_id"] for e in seen] == ["gym000000000003"]


async def test_unloading_the_entry_stops_the_watch(
    hass: HomeAssistant, aioclient_mock
) -> None:
    """kills: a teardown that leaves the listeners on the bus after unload."""
    entry = await _setup(hass, aioclient_mock, [HOME])
    seen = _collector(hass)

    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    await hass.async_block_till_done()
    assert len(seen) == 1

    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()

    _fire(hass, zone_watch.EVENT_ZONE_LEAVE, "zone.home")
    _fire(hass, zone_watch.EVENT_ZONE_ENTER, "zone.home")
    await hass.async_block_till_done()

    assert len(seen) == 1  # the entry fired, the watch is gone, silence.