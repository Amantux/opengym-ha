"""Per-profile "Workout in progress" binary sensor from the openGym summary (contract §7)."""

from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .coordinator import OpenGymConfigEntry, OpenGymCoordinator
from .entity import OpenGymProfileEntity

WORKOUT_IN_PROGRESS = BinarySensorEntityDescription(
    key="training",
    translation_key="training",
    device_class=BinarySensorDeviceClass.RUNNING,
)


def _training(profile: dict[str, Any]) -> dict[str, Any]:
    value = profile.get("training")
    return value if isinstance(value, dict) else {}


async def async_setup_entry(
    hass: HomeAssistant,
    entry: OpenGymConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    known: set[str] = set()

    @callback
    def _add_new_profiles() -> None:
        # As in sensor.py: a profile created later gets its entity without a reload.
        new = [pid for pid in coordinator.data if pid not in known]
        if not new:
            return
        known.update(new)
        async_add_entities(OpenGymTrainingSensor(coordinator, pid) for pid in new)

    _add_new_profiles()
    entry.async_on_unload(coordinator.async_add_listener(_add_new_profiles))


class OpenGymTrainingSensor(OpenGymProfileEntity, BinarySensorEntity):
    """On while openGym shows the profile as training now (its admin view's "live")."""

    entity_description = WORKOUT_IN_PROGRESS

    def __init__(self, coordinator: OpenGymCoordinator, profile_id: str) -> None:
        super().__init__(coordinator, profile_id, WORKOUT_IN_PROGRESS.key)

    @property
    def is_on(self) -> bool | None:
        training = _training(self.profile)
        # A gateway too old to report it says nothing: unknown, not "not training".
        if not isinstance(training.get("active"), bool):
            return None
        return training["active"]

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {"started_at": _training(self.profile).get("started_at")}
