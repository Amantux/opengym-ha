"""One calendar per openGym profile: planned sessions and finished workouts.

Contract §7, GET /ha/v1/calendar. The days come from the gateway, which applies
openGym's own schedule rules (the ones behind its ICS calendar feed). Planned
sessions are all-day events; finished workouts are timed events, and only there
when the person's own openGym calendar feed includes them (the gateway checks).
"""

from __future__ import annotations

import logging
from datetime import date, datetime, timedelta
from typing import Any

from homeassistant.components.calendar import CalendarEntity, CalendarEvent
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.util import dt as dt_util

from .coordinator import OpenGymConfigEntry, OpenGymCoordinator, OpenGymError
from .entity import OpenGymProfileEntity

_LOGGER = logging.getLogger(__name__)

# The gateway answers at most this many days per request (calendar.js MAX_SPAN_DAYS).
_MAX_SPAN = 120
# Events exist only around today: planned days from upstream's PAST_DAYS (7)
# back to AHEAD_DAYS (56) ahead, finished workouts from DONE_DAYS (90) back
# (api/integrations/calendar.js; the gateway's calendar test asserts these
# numbers, so an upstream change shows there). A request is cut to that window
# before it is paged, plus two days for the profile's zone against HA's.
_EVENTS_BEFORE = timedelta(days=90 + 2)
_EVENTS_AHEAD = timedelta(days=56 + 2)
# The window kept for the entity's state (the current or next event): from
# yesterday, so a workout that ended late last night is still "past", a week on.
_WINDOW_BEFORE = timedelta(days=1)
_WINDOW_AHEAD = timedelta(days=7)
_DEFAULT_NAME = "Workout"


async def async_setup_entry(
    hass: HomeAssistant,
    entry: OpenGymConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data
    known: set[str] = set()

    @callback
    def _add_new_profiles() -> None:
        # As sensor.py: a profile created later gets its calendar without a reload.
        new = [pid for pid in coordinator.data if pid not in known]
        if not new:
            return
        known.update(new)
        async_add_entities(OpenGymCalendar(coordinator, pid) for pid in new)

    _add_new_profiles()
    entry.async_on_unload(coordinator.async_add_listener(_add_new_profiles))


def to_event(raw: Any) -> CalendarEvent | None:
    """A gateway event as a CalendarEvent, or None for anything malformed."""
    if not isinstance(raw, dict):
        return None
    exercises = [str(x) for x in raw.get("exercises") or [] if isinstance(x, str)]
    try:
        if raw.get("kind") == "planned":
            day = date.fromisoformat(str(raw.get("date")))
            return CalendarEvent(
                start=day,
                end=day + timedelta(days=1),  # all-day: the end date is exclusive
                summary=raw.get("routine_name") or _DEFAULT_NAME,
                description="\n".join(exercises) or None,
                uid=f"plan-{day.isoformat()}-{raw.get('routine_id')}",
            )
        if raw.get("kind") == "done":
            start = dt_util.parse_datetime(str(raw.get("start")))
            end = dt_util.parse_datetime(str(raw.get("end")))
            if start is None or end is None or start.tzinfo is None or end.tzinfo is None:
                return None
            sets = raw.get("sets") if isinstance(raw.get("sets"), int) else 0
            return CalendarEvent(
                start=start,
                end=end,
                # Upstream's feed: "✓ name", then the set count and the exercises.
                summary=f"✓ {raw.get('name') or _DEFAULT_NAME}",
                description="\n".join([f"{sets} {'set' if sets == 1 else 'sets'}", *exercises]),
                uid=f"done-{raw.get('id')}",
            )
    except (ValueError, TypeError, HomeAssistantError):
        return None
    return None


class OpenGymCalendar(OpenGymProfileEntity, CalendarEntity):
    """A profile's training calendar."""

    _attr_translation_key = "training"

    def __init__(self, coordinator: OpenGymCoordinator, profile_id: str) -> None:
        super().__init__(coordinator, profile_id, "calendar")
        # Events around today, for the state; refreshed when the profile's
        # document (its rev) or the date changes, never from a property.
        self._window: list[CalendarEvent] = []
        self._window_key: tuple[Any, date] | None = None
        # Whether the window lists finished workouts. Turning that off in
        # openGym does not change the rev, so while it is on the window is
        # fetched again on every coordinator update and clears on the next.
        self._window_shows_done = False
        self._fetching = False

    @property
    def event(self) -> CalendarEvent | None:
        now = dt_util.now()
        upcoming = [e for e in self._window if e.end_datetime_local > now]
        return min(upcoming, key=lambda e: e.start_datetime_local, default=None)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._schedule_window_refresh()

    @callback
    def _handle_coordinator_update(self) -> None:
        self._schedule_window_refresh()
        super()._handle_coordinator_update()

    @callback
    def _schedule_window_refresh(self) -> None:
        key = (self.profile.get("rev"), dt_util.now().date())
        if self._fetching or not self.available:
            return
        if key == self._window_key and not self._window_shows_done:
            return
        self._fetching = True
        self.hass.async_create_task(self._async_refresh_window(key))

    async def _async_refresh_window(self, key: tuple[Any, date]) -> None:
        now = dt_util.now()
        try:
            self._window, self._window_shows_done = await self._fetch(
                now - _WINDOW_BEFORE, now + _WINDOW_AHEAD
            )
            self._window_key = key
        except HomeAssistantError as err:
            # Kept as it was; the next coordinator refresh tries again.
            _LOGGER.debug("openGym calendar refresh failed: %s", err)
        finally:
            self._fetching = False
        self.async_write_ha_state()

    async def async_get_events(
        self, hass: HomeAssistant, start_date: datetime, end_date: datetime
    ) -> list[CalendarEvent]:
        return (await self._fetch(start_date, end_date))[0]

    async def _fetch(
        self, start_date: datetime, end_date: datetime
    ) -> tuple[list[CalendarEvent], bool]:
        """Events overlapping [start_date, end_date), asked for in 120-day pieces,
        and whether any piece said finished workouts are listed.

        The range is first cut to the days events can exist on, so any request
        is at most two gateway calls; nothing exists outside it.
        """
        now = dt_util.now()
        # Compared as aware datetimes before any conversion: year 1 or 9999 in
        # a local zone would overflow.
        first_dt = max(start_date, now - _EVENTS_BEFORE)
        last_dt = min(end_date, now + _EVENTS_AHEAD)
        if first_dt > last_dt:
            return [], False
        first = dt_util.as_local(first_dt).date()
        last = dt_util.as_local(last_dt).date()
        events: list[CalendarEvent] = []
        shows_done = False
        day = first
        while day <= last:
            piece_end = min(last, day + timedelta(days=_MAX_SPAN - 1))
            try:
                data = await self.coordinator.client.async_get_calendar(
                    self._profile_id, day.isoformat(), piece_end.isoformat()
                )
            except OpenGymError as err:
                # Our own text (coordinator.py), never the gateway's body.
                raise HomeAssistantError(str(err)) from err
            events.extend(e for e in map(to_event, data["events"]) if e is not None)
            shows_done = shows_done or data.get("finished_workouts") is True
            day = piece_end + timedelta(days=1)
        return [
            e
            for e in events
            if e.end_datetime_local > start_date and e.start_datetime_local < end_date
        ], shows_done
