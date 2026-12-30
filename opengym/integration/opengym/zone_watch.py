"""Zone entry events: ``opengym_location_entered``, once per entry (contract §9).

A location's optional zone reference (§9.1) is the only geography the
inventory keeps. When something enters that zone, the integration tells the
owner's automations with one ``opengym_location_entered`` per entry — and
never more: the watcher is edge-triggered per location. A ``zone.enter``
while the location is armed fires the event and disarms it; a ``zone.leave``
re-arms it, so leaving and entering again fires again. No matter how many
trackers walk into the zone, one entry is one event.

The bindings are read from the entry's options on every event and never
cached: an options write (the inventory screen, ``opengym.set_inventory``)
replaces ``entry.options`` in place and this integration does not reload on
options writes, so a live read is what picks up added and removed zone
bindings without a reload — and leaves no cache to keep fresh.

This module only observes. It fires the event and writes nothing: no
service, no ``opengym.set_location``, no workout — the current location and
any session are out of scope (contract §9.2, §11).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from homeassistant.core import Event, HomeAssistant, callback

from .const import CONF_LOCATIONS, EVENT_LOCATION_ENTERED
from .coordinator import OpenGymConfigEntry

# The events this watcher listens for. The contract (§9) announces a zone's
# occupancy as `zone.enter` / `zone.leave` carrying the zone entity's id in
# `entity_id` — the entity being entered or left.
EVENT_ZONE_ENTER = "zone.enter"
EVENT_ZONE_LEAVE = "zone.leave"


def _bound(entry: OpenGymConfigEntry) -> dict[str, list[tuple[str, Any]]]:
    """The zone entity -> (location id, name) rows that bind it, read live.

    A row without an id or without a zone binds no geography and is skipped.
    The rows are whatever the options hold, so a malformed one is ignored
    rather than raised on: the watcher must never break the bus.
    """
    by_zone: dict[str, list[tuple[str, Any]]] = {}
    for row in entry.options.get(CONF_LOCATIONS) or ():
        if not isinstance(row, dict):
            continue
        location_id, zone = row.get("id"), row.get("zone")
        if not isinstance(location_id, str) or not isinstance(zone, str) or not zone:
            continue
        by_zone.setdefault(zone, []).append((location_id, row.get("name")))
    return by_zone


@callback
def async_setup_zone_watch(
    hass: HomeAssistant, entry: OpenGymConfigEntry
) -> Callable[[], None]:
    """Fire ``opengym_location_entered`` once per zone entry; returns the teardown.

    A location is armed while it is outside its zone or while nothing is known
    about it: armed at setup, and re-armed by every ``zone.leave``. The first
    ``zone.enter`` for its zone while armed fires ``opengym_location_entered``
    and disarms, so one entry — however many trackers walked in — is one
    event, and the next entry needs a leave first.
    """
    # Location id -> the location is inside its zone already: the next enter
    # for that zone is not an entry until a leave re-arms it. Absent means
    # unknown, which is armed.
    armed: dict[str, bool] = {}

    @callback
    def _handle_enter(event: Event) -> None:
        zone = event.data.get("entity_id")
        if not isinstance(zone, str):
            return
        for location_id, name in _bound(entry).get(zone, ()):
            if armed.get(location_id, True):
                armed[location_id] = False
                hass.bus.async_fire(
                    EVENT_LOCATION_ENTERED,
                    {
                        "location_id": location_id,
                        "location_name": name,
                        "zone": zone,
                        "entity_id": zone,
                    },
                )

    @callback
    def _handle_leave(event: Event) -> None:
        zone = event.data.get("entity_id")
        if not isinstance(zone, str):
            return
        for location_id, _name in _bound(entry).get(zone, ()):
            armed[location_id] = True

    stops = [
        hass.bus.async_listen(EVENT_ZONE_ENTER, _handle_enter),
        hass.bus.async_listen(EVENT_ZONE_LEAVE, _handle_leave),
    ]

    def _stop() -> None:
        for stop in stops:
            stop()

    return _stop