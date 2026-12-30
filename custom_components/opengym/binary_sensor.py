"""Per-profile "Workout in progress" binary sensor from the openGym summary (contract §7)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.event import async_call_later
from homeassistant.util import dt as dt_util

from .coordinator import OpenGymConfigEntry, OpenGymCoordinator
from .entity import OpenGymProfileEntity

WORKOUT_IN_PROGRESS = BinarySensorEntityDescription(
    key="training",
    translation_key="training",
    device_class=BinarySensorDeviceClass.RUNNING,
)

# openGym stops counting someone as training 45 s after the page is hidden, which is what a
# phone locked between sets looks like. The sensor stays on this long (seconds) unless the
# workout turns up as finished.
QUIET_HOLD = 600


def _training(profile: dict[str, Any]) -> dict[str, Any]:
    value = profile.get("training")
    return value if isinstance(value, dict) else {}


def _time(value: Any) -> datetime | None:
    parsed = dt_util.parse_datetime(value) if isinstance(value, str) else None
    return parsed if parsed is not None and parsed.tzinfo is not None else None


def _finished(profile: dict[str, Any], started: datetime) -> bool:
    """Whether the workout begun at ``started`` is the profile's last saved one (or older)."""
    last = profile.get("last_workout")
    if not isinstance(last, dict):
        return False
    saved = _time(last.get("ended_at")) or _time(last.get("started_at"))
    return saved is not None and saved >= started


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
    """On from when openGym shows the profile as training until the workout is saved.

    Only this sensor bridges the quiet spells of a locked phone. The coordinator's ``training``
    stays as openGym reports it: who a shared voice device takes the speaker for (assist.py)
    must not rest on someone who may have left.
    """

    entity_description = WORKOUT_IN_PROGRESS

    def __init__(self, coordinator: OpenGymCoordinator, profile_id: str) -> None:
        super().__init__(coordinator, profile_id, WORKOUT_IN_PROGRESS.key)
        self._seen = _training(self.profile)
        # The training openGym went quiet about, and the timer that gives up on it.
        self._held: dict[str, Any] | None = None
        self._cancel_hold: CALLBACK_TYPE | None = None

    @callback
    def _release(self) -> None:
        self._held = None
        if self._cancel_hold is not None:
            self._cancel_hold()
            self._cancel_hold = None

    @callback
    def _give_up(self, _now: datetime) -> None:
        self._cancel_hold = None
        self._held = None
        self.async_write_ha_state()

    async def async_will_remove_from_hass(self) -> None:
        self._release()
        await super().async_will_remove_from_hass()

    @callback
    def _handle_coordinator_update(self) -> None:
        was, now = self._seen, _training(self.profile)
        self._seen = now
        if now.get("active") is not False:
            self._release()
        elif self._held is None and was.get("active") is True and _time(was.get("started_at")):
            self._held = was
            self._cancel_hold = async_call_later(self.hass, QUIET_HOLD, self._give_up)
            # A finished workout is in the summary: ask now rather than at the next poll.
            self.coordinator.config_entry.async_create_task(
                self.hass, self.coordinator.async_request_refresh()
            )
        if self._held is not None and _finished(self.profile, _time(self._held["started_at"])):
            self._release()
        super()._handle_coordinator_update()

    @property
    def is_on(self) -> bool | None:
        active = (self._held or _training(self.profile)).get("active")
        # A gateway too old to report it says nothing: unknown, not "not training".
        return active if isinstance(active, bool) else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {"started_at": (self._held or _training(self.profile)).get("started_at")}
