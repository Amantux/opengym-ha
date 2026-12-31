"""Zone entry events: ``opengym_location_entered`` once per entry (contract §9).

A location's zone entity owns the geography (contract §9.1): coordinates and a
radius are never copied into the inventory. Home Assistant sets a tracker's
state to the zone's slug while it is inside that zone (``zone.gym`` → ``"gym"``),
so an entry is exactly a tracker state change to the slug of its zone.

This module only observes. It fires the event and writes nothing: no service,
no ``opengym.set_location``, no workout.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from homeassistant.const import EVENT_STATE_CHANGED
from homeassistant.core import Event, HomeAssistant, callback

from .const import CONF_LOCATIONS
from .coordinator import OpenGymConfigEntry

EVENT_LOCATION_ENTERED = "opengym_location_entered"

# One watched (location, tracker) pair: (location id, name, zone entity, tracker).
_Pair = tuple[str, Any, str, str]


def _zone_slug(zone: str) -> str:
    """The state a tracker reports while it is inside ``zone`` (its object id)."""
    return zone.partition(".")[2]


def _inside(hass: HomeAssistant, tracker: str, zone: str) -> bool:
    """Whether the tracker's current state says it is inside `zone` already."""
    state = hass.states.get(tracker)
    return state is not None and state.state == _zone_slug(zone)


@callback
def async_setup_zone_watch(
    hass: HomeAssistant, entry: OpenGymConfigEntry
) -> Callable[[], None]:
    """Watch the entry's locations for zone entries; returns the unsubscribe.

    A location without a zone or without a tracker owns no edge to watch, so it
    is skipped: no state is kept for it and it never fires. Each pair starts from
    the tracker's state at setup, so an entity that is already inside its zone is
    not "entered" by its next attribute update — only an outside-to-inside
    transition fires, staying inside fires nothing, and leaving re-arms the pair.
    """
    pairs: list[_Pair] = []
    for row in entry.options.get(CONF_LOCATIONS, ()):
        if not isinstance(row, dict):
            continue
        location_id, zone, tracker = row.get("id"), row.get("zone"), row.get("tracker")
        if not (isinstance(location_id, str) and zone and tracker):
            continue
        pairs.append((location_id, row.get("name"), zone, tracker))
    by_tracker: dict[str, list[_Pair]] = {}
    for pair in pairs:
        by_tracker.setdefault(pair[3], []).append(pair)
    # (location id, tracker) -> the tracker was inside that location's zone.
    inside = {(pair[0], pair[3]): _inside(hass, pair[3], pair[2]) for pair in pairs}

    @callback
    def _handle(event: Event) -> None:
        tracker = event.data.get("entity_id")
        new_state = event.data.get("new_state")
        if new_state is None:  # the tracker was removed: nothing was entered
            return
        for location_id, name, zone, _tracker in by_tracker.get(tracker, ()):
            was_inside = inside[(location_id, tracker)]
            now_inside = new_state.state == _zone_slug(zone)
            inside[(location_id, tracker)] = now_inside
            if now_inside and not was_inside:
                hass.bus.async_fire(
                    EVENT_LOCATION_ENTERED,
                    {
                        "location_id": location_id,
                        "location_name": name,
                        "zone": zone,
                        "entity_id": tracker,
                    },
                )

    return hass.bus.async_listen(EVENT_STATE_CHANGED, _handle)
