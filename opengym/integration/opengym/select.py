"""The current location as a select entity (contract §9.2).

The select is the entry's one control for ``coordinator.current_location_id``:
its options are the stored location names plus a cleared option, and selecting
one calls the same writer as ``opengym.set_location``. The id is stored as
restore state (not the label) so a renamed location still comes back after a
restart, and an id whose location was removed is dropped instead.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import ExtraStoredData, RestoreEntity

from .const import CONF_LOCATIONS
from .coordinator import OpenGymConfigEntry, OpenGymCoordinator
from .entity import OpenGymEntryEntity
from .inventory import InventoryError
from .location import async_set_current_location, current_location, location_row
from .services import resolve_location

KEY = "current_location"
# Location names are stored trimmed and non-empty, so only a real location can
# be chosen by name; this label is the way to clear the selection. A location
# stored under exactly this name is shadowed here (the service still reaches
# it by id).
NO_LOCATION = "No location"


class _StoredLocation(ExtraStoredData):
    """The current location id, as extra restore data."""

    def __init__(self, location_id: str | None) -> None:
        self.location_id = location_id

    def as_dict(self) -> dict[str, Any]:
        return {"location_id": self.location_id}


class OpenGymLocationSelect(OpenGymEntryEntity, SelectEntity, RestoreEntity):
    """The entry's current location, or the cleared option (contract §9.2)."""

    _attr_translation_key = KEY
    _attr_icon = "mdi:map-marker"

    def __init__(self, coordinator: OpenGymCoordinator) -> None:
        super().__init__(coordinator, KEY)

    @property
    def options(self) -> list[str]:
        return [row["name"] for row in self._locations()] + [NO_LOCATION]

    @property
    def current_option(self) -> str:
        row = current_location(self.coordinator)
        return row["name"] if row else NO_LOCATION

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        restored = await self.async_get_last_extra_data()
        location_id = (restored.as_dict() if restored else {}).get("location_id")
        # Written through the one writer; a location no longer in the options is
        # discarded, so the select comes up cleared instead of pointing at it.
        if isinstance(location_id, str) and location_row(self.coordinator, location_id):
            await async_set_current_location(self.coordinator, location_id)

    async def async_select_option(self, option: str) -> None:
        if option == NO_LOCATION:
            await async_set_current_location(self.coordinator, None)
            return
        row = resolve_location({row["id"]: row for row in self._locations()}, option)
        try:
            await async_set_current_location(self.coordinator, row["id"])
        except InventoryError as err:
            # The location disappeared between rendering the options and this
            # call: nothing was written.
            raise ServiceValidationError(str(err)) from err

    @property
    def extra_restore_state_data(self) -> _StoredLocation:
        return _StoredLocation(self.coordinator.current_location_id)

    def _locations(self) -> list[dict[str, Any]]:
        return list(self.coordinator.config_entry.options.get(CONF_LOCATIONS, ()))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: OpenGymConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    async_add_entities([OpenGymLocationSelect(entry.runtime_data)])
