"""The current location: one value in entry.options, read and written only here.

``entry.options[CONF_CURRENT_LOCATION]`` is the single home of the location
someone is training at now (docs/contract.md §11). Nothing else keeps a copy:
``stored_location`` reads the options whenever a caller asks, and ``async_set``
is the one writer — the ``opengym.set_location`` action and the location select
both go through it. Writing options does not reload the integration (its
``async_setup_entry`` registers no options-update listener), so the writer tells
the coordinator's entities directly.
"""

from __future__ import annotations

import logging
from typing import Any

from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import inventory
from .const import CONF_CURRENT_LOCATION, CONF_LOCATIONS
from .coordinator import OpenGymConfigEntry, OpenGymCoordinator

_LOGGER = logging.getLogger(__name__)


def stored_locations(entry: OpenGymConfigEntry) -> list[dict[str, Any]]:
    """The entry's location rows, normalized; the model's refusals shown verbatim."""
    try:
        return inventory.normalize_locations(entry.options.get(CONF_LOCATIONS) or ())
    except inventory.InventoryError as err:
        raise ServiceValidationError(str(err)) from None


@callback
def stored_location(entry: OpenGymConfigEntry) -> dict[str, Any] | None:
    """The stored current-location row, or None when no location is chosen.

    A dangling id — the location was removed from the inventory — reads as no
    location with a warning, never an error: the choice simply no longer
    applies.
    """
    location_id = entry.options.get(CONF_CURRENT_LOCATION)
    if location_id is None:
        return None
    for row in stored_locations(entry):
        if row["id"] == location_id:
            return row
    _LOGGER.warning(
        "openGym: the current location '%s' is no longer in the inventory; "
        "treating it as no location",
        location_id,
    )
    return None


@callback
def async_load(hass: HomeAssistant, entry: OpenGymConfigEntry) -> str | None:
    """The stored current-location id, or None (see ``stored_location``)."""
    row = stored_location(entry)
    return row["id"] if row is not None else None


@callback
def async_set(
    hass: HomeAssistant, entry: OpenGymConfigEntry, location_id_or_none: str | None
) -> None:
    """Store the current location — the only writer of CONF_CURRENT_LOCATION.

    The value is validated against the entry's own inventory (None clears it),
    written into the options alongside every other key, and then the entities
    that read it are told, because an options write does not reload this
    integration. The zone listener (task 4) must never call this.
    """
    if location_id_or_none is not None:
        locations = stored_locations(entry)
        if not any(row["id"] == location_id_or_none for row in locations):
            choices = ", ".join(row["name"] for row in locations) or "-"
            raise ServiceValidationError(
                f"No location has the id '{location_id_or_none}'. "
                f"Your locations are: {choices}."
            )
    hass.config_entries.async_update_entry(
        entry,
        options={**entry.options, CONF_CURRENT_LOCATION: location_id_or_none},
    )
    entry.runtime_data.async_update_listeners()


class OpenGymLocationEntity(CoordinatorEntity[OpenGymCoordinator]):
    """An entry-scoped entity whose value comes from the stored current location."""

    _attr_has_entity_name = True

    def __init__(self, entry: OpenGymConfigEntry, key: str) -> None:
        super().__init__(entry.runtime_data)
        self._entry = entry
        self._attr_unique_id = f"{entry.entry_id}-{key}"

    @property
    def available(self) -> bool:
        # The stored location is local to Home Assistant: a gateway outage must
        # not hide the choice, nor the equipment count it selects.
        return True

    @property
    def current_location(self) -> dict[str, Any] | None:
        return stored_location(self._entry)
