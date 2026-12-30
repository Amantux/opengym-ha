"""Client for the add-on gateway's /ha/v1 API and the summary coordinator.

Every failure is turned into one of the typed errors below, whose text is our
own. The gateway's response body is never read on an error path, so nothing it
(or anything behind it) says can leak into a log line or a service error.
"""

from __future__ import annotations

import logging
import time
from datetime import timedelta
from typing import Any
from urllib.parse import quote

from aiohttp import ClientError, ClientSession, ClientTimeout
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util
from yarl import URL

from .const import (
    DOMAIN,
    EVENT_PERSONAL_RECORD,
    EVENT_WORKOUT_COMPLETED,
    PATH_BODYWEIGHT,
    PATH_CALENDAR,
    PATH_EXERCISES,
    PATH_GYM,
    PATH_GYMS,
    PATH_LLM_POLL,
    PATH_LLM_RESULT,
    PATH_PROFILES,
    PATH_SUMMARY,
    PATH_TRAINING,
    SCAN_INTERVAL,
)

_LOGGER = logging.getLogger(__name__)
# Generous for the write path: the gateway may GET + PUT the profile up to
# three times when openGym reports a concurrent change (contract §7).
_TIMEOUT = ClientTimeout(total=15)
# The gateway holds a Coach poll for 25 s.
_POLL_TIMEOUT = ClientTimeout(total=40)
# The gateway holds a training poll for 25 s too.
_TRAINING_TIMEOUT = ClientTimeout(total=40)
# With no earlier workout to compare with, a workout only counts as just
# completed if it ended at most this long ago.
_RECENT = timedelta(hours=24)


class OpenGymError(Exception):
    """Talking to the openGym gateway failed."""


class OpenGymAuthError(OpenGymError):
    """The gateway rejected the integration token (401/403)."""


class OpenGymConnectionError(OpenGymError):
    """No answer, a timeout, or an answer that is not the JSON we expect."""


class OpenGymResponseError(OpenGymError):
    """Any other non-2xx status. Only the status code is kept."""

    def __init__(self, status: int) -> None:
        super().__init__(f"openGym answered HTTP {status}")
        self.status = status


def base_url(host: str, port: int) -> URL:
    """``http://{host}:{port}`` (contract §9).

    yarl brackets an IPv6 literal and raises ValueError for anything that is
    not a bare hostname or IP (e.g. "http://x" or "x/y"), which the config
    flow reports as an invalid host instead of a confusing connection error.
    """
    return URL.build(scheme="http", host=host, port=port)


class OpenGymClient:
    """Minimal async client for the gateway's integration API."""

    def __init__(self, session: ClientSession, host: str, port: int, token: str) -> None:
        self._session = session
        self._base = base_url(host, port)
        self._headers = {"Authorization": f"Bearer {token}"}

    async def async_get_summary(self) -> dict[str, Any]:
        data = await self._request("GET", PATH_SUMMARY)
        # A 200 from something that is not the gateway (another service on the
        # port) must not pass the config flow's probe.
        if not isinstance(data.get("profiles"), list):
            raise OpenGymConnectionError("openGym sent an unexpected summary")
        return data

    async def async_get_exercises(self) -> list[dict[str, Any]]:
        data = await self._request("GET", PATH_EXERCISES)
        exercises = data.get("exercises")
        if not isinstance(exercises, list):
            raise OpenGymConnectionError("openGym sent an unexpected exercise catalogue")
        return exercises

    async def async_log_body_weight(
        self, profile_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        # The id comes from the gateway's own summary; quoting it anyway keeps
        # a "/" or ".." in an id from ever addressing a different route.
        path = PATH_BODYWEIGHT.format(profile_id=quote(profile_id, safe=""))
        return await self._request("POST", path, payload)

    async def async_get_gyms(self, profile_id: str) -> dict[str, Any]:
        data = await self._request("GET", PATH_GYMS.format(profile_id=quote(profile_id, safe="")))
        if not isinstance(data.get("gyms"), list):
            raise OpenGymConnectionError("openGym sent an unexpected list of gyms")
        return data

    async def async_set_gym(self, profile_id: str, gym_id: str) -> dict[str, Any]:
        path = PATH_GYM.format(profile_id=quote(profile_id, safe=""))
        return await self._request("POST", path, {"gym": gym_id})

    async def async_get_calendar(self, profile_id: str, start: str, end: str) -> dict[str, Any]:
        """Events between two YYYY-MM-DD dates, both inclusive (contract §7)."""
        url = self._base.with_path(PATH_CALENDAR).with_query(
            {"profile": profile_id, "start": start, "end": end}
        )
        data = await self._request("GET", PATH_CALENDAR, url=url)
        if not isinstance(data.get("events"), list):
            raise OpenGymConnectionError("openGym sent an unexpected calendar")
        return data

    async def async_get_profiles(self) -> list[Any]:
        """The enabled profiles, each with ``ha_user_id`` on a current add-on."""
        data = await self._request("GET", PATH_PROFILES)
        if not isinstance(data.get("profiles"), list):
            raise OpenGymConnectionError("openGym sent an unexpected list of profiles")
        return data["profiles"]

    async def async_llm_poll(
        self,
        entities: list[str],
        backends: list[dict[str, str]] | None = None,
        preferred: str | None = None,
        backup: str | None = None,
    ) -> dict[str, Any]:
        """Ask for Coach work; says which AI Task entities would answer (contract §6.3)."""
        body: dict[str, Any] = {
            "entities": entities,
            "backends": backends or [],
            "preferred": preferred,
            "backup": backup,
        }
        return await self._request("POST", PATH_LLM_POLL, body, _POLL_TIMEOUT)

    async def async_get_training(self, since: str | None) -> dict[str, Any]:
        """Who is training now; held by the gateway until that changes from `since`."""
        url = self._base.with_path(PATH_TRAINING)
        if since:
            url = url.with_query({"since": since})
        # Without `since` the gateway answers at once: the ordinary timeout, not the hold's.
        timeout = _TRAINING_TIMEOUT if since else _TIMEOUT
        data = await self._request("GET", PATH_TRAINING, timeout=timeout, url=url)
        if not isinstance(data.get("cursor"), str) or not isinstance(data.get("profiles"), dict):
            raise OpenGymConnectionError("openGym sent an unexpected training state")
        return data

    async def async_llm_result(self, answer: dict[str, Any]) -> None:
        await self._request("POST", PATH_LLM_RESULT, answer)

    async def _request(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: ClientTimeout = _TIMEOUT,
        url: URL | None = None,
    ) -> dict[str, Any]:
        if url is None:
            url = self._base.with_path(path, encoded=True)
        try:
            async with self._session.request(
                method, url, headers=self._headers, json=payload, timeout=timeout
            ) as resp:
                if resp.status in (401, 403):
                    raise OpenGymAuthError("openGym rejected the integration token")
                if resp.status >= 400:
                    raise OpenGymResponseError(resp.status)
                data = await resp.json()
        except (ClientError, TimeoutError, ValueError) as err:
            # ValueError: a body that is not JSON. ClientError includes a
            # non-JSON content type (ContentTypeError).
            _LOGGER.debug("openGym %s %s failed: %r", method, path, err)
            raise OpenGymConnectionError("openGym is not responding") from err
        if not isinstance(data, dict):
            raise OpenGymConnectionError("openGym sent an unexpected answer")
        return data


def _workout_order(workout: dict[str, Any]) -> tuple[str, str]:
    """Sort key for "which workout is newer": local date, then end time.

    Both are strings the gateway formats the same way every time
    (YYYY-MM-DD and ISO-8601 UTC), so comparing them as strings is ordering.
    """
    return (str(workout.get("date") or ""), str(workout.get("ended_at") or ""))


def _is_recent(workout: dict[str, Any]) -> bool:
    """Ended in the last 24 h; without an end time, dated today or yesterday.

    "Yesterday" and "today" are in Home Assistant's time zone. Imported or
    adopted history becomes a profile's first "last workout" too, and that is
    not a workout someone just completed.
    """
    if ended := dt_util.parse_datetime(str(workout.get("ended_at") or "")):
        return dt_util.utcnow() - ended <= _RECENT
    day = dt_util.parse_date(str(workout.get("date") or ""))
    today = dt_util.now().date()
    return day is not None and today - timedelta(days=1) <= day <= today


type OpenGymConfigEntry = ConfigEntry[OpenGymCoordinator]


class OpenGymCoordinator(DataUpdateCoordinator[dict[str, dict[str, Any]]]):
    """Polls GET /ha/v1/summary; ``data`` is the profiles keyed by profile id.

    Each refresh also fetches the exercise catalogue onto ``exercises``; that
    fetch is best-effort (see ``_async_update_data``).
    """

    config_entry: OpenGymConfigEntry

    def __init__(
        self, hass: HomeAssistant, entry: OpenGymConfigEntry, client: OpenGymClient
    ) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=SCAN_INTERVAL,
        )
        self.client = client
        # The gateway's exercise catalogue, in library order. Empty until a
        # refresh serves one; a failed fetch keeps the last good list.
        self.exercises: list[dict[str, Any]] = []
        # The entry's current location id, or None. Home Assistant state only:
        # `location.async_set_current_location` is its only writer (contract
        # §9.2); the select entity restores it after a restart.
        self.current_location_id: str | None = None
        # profile id -> the last workout seen for it at a successful refresh.
        # None until the first refresh, so history that existed before Home
        # Assistant started watching never fires an event.
        self._last_workouts: dict[str, Any] | None = None
        # profile id -> (monotonic time, training) from the fast path (training.py).
        self._fast_training: dict[str, tuple[float, dict[str, Any]]] = {}

    @callback
    def async_set_training(self, training: dict[str, dict[str, Any]]) -> None:
        """Just the ``training`` of the profiles given, between two summaries.

        Updated in place and the listeners told, not ``async_set_updated_data``:
        that would mark a failing summary as a success and push the next
        summary back every time someone starts or ends a workout.
        """
        if not self.data:
            return
        now = time.monotonic()
        changed = {}
        for pid, value in training.items():
            profile = self.data.get(pid)
            if profile is None:
                continue  # a new profile: the next summary adds it
            self._fast_training[pid] = (now, value)
            if profile.get("training") != value:
                changed[pid] = {**profile, "training": value}
        if changed:
            self.data = {**self.data, **changed}
            self.async_update_listeners()

    async def _async_update_data(self) -> dict[str, dict[str, Any]]:
        asked = time.monotonic()
        try:
            summary = await self.client.async_get_summary()
        except OpenGymAuthError as err:
            # Starts the reauth flow (and fails setup, if this is the first refresh).
            raise ConfigEntryAuthFailed(str(err)) from err
        except OpenGymError as err:
            raise UpdateFailed(str(err)) from err

        profiles = {
            profile["id"]: profile
            for profile in summary["profiles"]
            if isinstance(profile, dict) and isinstance(profile.get("id"), str)
        }
        # A summary asked for before the fast path last spoke may be older
        # than it: keep the newer training rather than flip back for a minute.
        for pid, (at, value) in list(self._fast_training.items()):
            if at < asked:
                del self._fast_training[pid]
            elif pid in profiles:
                profiles[pid] = {**profiles[pid], "training": value}
        self._fire_workout_events(profiles)

        try:
            self.exercises = await self.client.async_get_exercises()
        except OpenGymError as err:
            # The catalogue is only context for opengym.list_exercises; the
            # summary is the integration's health signal, so a catalogue
            # failure must not make every sensor unavailable. Keep the last
            # good list. Debug, not warning: the gateway's route is deferred
            # until the exercise library ships (contract §7), so every poll of
            # a current add-on would otherwise log a warning each minute.
            _LOGGER.debug("openGym exercise catalogue refresh failed: %s", err)
        return profiles

    def _fire_workout_events(self, profiles: dict[str, dict[str, Any]]) -> None:
        previous = self._last_workouts
        # A poll without a workout for a profile (none yet, or a state file
        # openGym could not read this time) keeps the one seen before, so the
        # next good poll does not announce that workout again.
        seen = previous or {}
        self._last_workouts = {
            pid: p["last_workout"] if isinstance(p.get("last_workout"), dict) else seen.get(pid)
            for pid, p in profiles.items()
        }
        if previous is None:
            return
        for pid, profile in profiles.items():
            if pid not in previous:
                # A profile seen for the first time: its newest workout is
                # history, not something that just happened.
                continue
            new = profile.get("last_workout")
            if not isinstance(new, dict) or not new.get("id"):
                continue
            old = previous[pid]
            if isinstance(old, dict):
                if new["id"] == old.get("id"):
                    continue
                if _workout_order(new) < _workout_order(old):
                    # Deleting the newest workout makes an older one "last"
                    # again — that is not a workout being completed.
                    continue
            elif not _is_recent(new):
                # The profile's first workout as far as we know: only an event
                # if it just happened, not history that was imported.
                continue
            self.hass.bus.async_fire(
                EVENT_WORKOUT_COMPLETED,
                {
                    "profile_id": pid,
                    "profile_name": profile.get("name"),
                    "date": new.get("date"),
                    "routine_name": new.get("routine_name"),
                    "duration_min": new.get("duration_min"),
                },
            )
            records = new.get("records")
            if isinstance(records, list) and (
                records := [r for r in records if isinstance(r, dict)]
            ):
                # The same completed workout, when openGym marked records in it.
                self.hass.bus.async_fire(
                    EVENT_PERSONAL_RECORD,
                    {
                        "profile_id": pid,
                        "profile_name": profile.get("name"),
                        "date": new.get("date"),
                        "routine_name": new.get("routine_name"),
                        "records": records,
                    },
                )
