"""The current-location select: a name list over the stored inventory ids."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import inventory, location
from .coordinator import OpenGymConfigEntry
from .location import OpenGymLocationEntity


async def async_setup_entry(
    hass: HomeAssistant,
    entry: OpenGymConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    async_add_entities([OpenGymLocationSelect(entry)])


class OpenGymLocationSelect(OpenGymLocationEntity, SelectEntity):
    """Where someone is training now; the value itself lives in the options.

    No restore state: the options are the one home, so a restore copy could only
    disagree with them.
    """

    _attr_icon = "mdi:dumbbell"

    def __init__(self, entry: OpenGymConfigEntry) -> None:
        super().__init__(entry, "location")

    @property
    def options(self) -> list[str]:
        # Inventory order, with the sentinel last; a real location cannot take
        # that name (inventory.RESERVED_LOCATION_NAME), so the mapping is exact.
        return [row["name"] for row in location.stored_locations(self._entry)] + [
            inventory.RESERVED_LOCATION_NAME
        ]

    @property
    def current_option(self) -> str:
        row = self.current_location
        return row["name"] if row is not None else inventory.RESERVED_LOCATION_NAME

    async def async_select_option(self, option: str) -> None:
        if option == inventory.RESERVED_LOCATION_NAME:
            location.async_set(self.hass, self._entry, None)
            return
        for row in location.stored_locations(self._entry):
            if row["name"] == option:
                location.async_set(self.hass, self._entry, row["id"])
                return
        raise HomeAssistantError(f"openGym has no location named '{option}'")
