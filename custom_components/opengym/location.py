"""The current location: runtime state with exactly one writer (contract §9.2).

The current location belongs to Home Assistant for now: there is no options
write and no gateway write here. ``async_set_current_location`` is the only
function that writes ``coordinator.current_location_id``; ``opengym.set_location``
and the select entity both call it, so they cannot disagree about where the
user is training.
"""

from __future__ import annotations

from typing import Any

from .const import CONF_LOCATIONS
from .coordinator import OpenGymCoordinator
from .inventory import InventoryError

Row = dict[str, Any]


def location_row(coordinator: OpenGymCoordinator, location_id: str | None) -> Row | None:
    """The stored location row for `location_id`, or None when unset or gone.

    Read from the entry's options on every call: there is no second inventory,
    and an id that is no longer stored (a removed location) resolves to None —
    which is what both entities show.
    """
    if location_id is None:
        return None
    for row in coordinator.config_entry.options.get(CONF_LOCATIONS, ()):
        if row.get("id") == location_id:
            return row
    return None


def current_location(coordinator: OpenGymCoordinator) -> Row | None:
    """The current location's row, or None when nothing is set or it is gone."""
    return location_row(coordinator, coordinator.current_location_id)


async def async_set_current_location(
    coordinator: OpenGymCoordinator, location_id: str | None
) -> None:
    """Set the entry's current location id; the only writer of that attribute.

    None clears it. An id that is not one of the entry's stored locations is
    refused with `InventoryError` before anything changes, so a refused call
    leaves the previous current location in place. Listeners are notified so
    the select and the equipment sensor re-render from the same value.
    """
    if location_id is not None and location_row(coordinator, location_id) is None:
        raise InventoryError(f"unknown location id {location_id!r}")
    coordinator.current_location_id = location_id
    coordinator.async_update_listeners()
