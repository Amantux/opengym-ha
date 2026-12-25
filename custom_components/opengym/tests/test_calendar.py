"""Calendar: one per profile, planned days all-day, workouts timed (contract §7, GET /ha/v1/calendar)."""

from __future__ import annotations

from datetime import date

import pytest
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from custom_components.opengym.calendar import to_event
from custom_components.opengym.const import DOMAIN
from custom_components.opengym.tests.common import (
    ALEX,
    CALENDAR_URL,
    SAM,
    calls,
    setup_entry,
    summary,
)

NOW = "2026-10-22T10:00:00+00:00"
PLANNED = {
    "kind": "planned",
    "date": "2026-10-22",
    "routine_id": "r-pull-b",
    "routine_name": "Pull B",
    "exercises": ["Pull-up", "Row"],
}
DONE = {
    "kind": "done",
    "id": "w-alex-1",
    "date": "2026-10-21",
    "start": "2026-10-21T17:00:00.000Z",
    "end": "2026-10-21T17:52:00.000Z",
    "name": "Push A",
    "sets": 12,
    "exercises": ["Bench press"],
}
TOMORROW = {**PLANNED, "date": "2026-10-23", "routine_id": "r-legs", "routine_name": "Legs"}


def _calendar_id(hass, entry, profile_id: str) -> str:
    found = er.async_get(hass).async_get_entity_id(
        "calendar", DOMAIN, f"{entry.entry_id}_{profile_id}_calendar"
    )
    assert found is not None
    return found


@pytest.fixture
async def utc(hass, freezer):
    await hass.config.async_set_time_zone("UTC")
    freezer.move_to(NOW)


async def test_one_calendar_per_profile_showing_todays_session(hass, aioclient_mock, utc):
    aioclient_mock.get(CALENDAR_URL, json={"events": [DONE, PLANNED, TOMORROW]})
    entry = await setup_entry(hass, aioclient_mock, summary(ALEX, SAM))

    state = hass.states.get(_calendar_id(hass, entry, ALEX["id"]))
    assert state.attributes["friendly_name"] == "Alex Training"
    # Today's planned session is the current event (all day), not tomorrow's.
    assert state.state == "on"
    assert state.attributes["message"] == "Pull B"
    assert state.attributes["all_day"] is True
    assert state.attributes["description"] == "Pull-up\nRow"
    assert hass.states.get(_calendar_id(hass, entry, SAM["id"])) is not None

    # The window is fetched with a date range and the profile id, once per profile.
    sent = calls(aioclient_mock, "get", "/ha/v1/calendar")
    assert {c[1].query["profile"] for c in sent} == {ALEX["id"], SAM["id"]}
    assert all(c[1].query["start"] == "2026-10-21" for c in sent)
    assert all(c[1].query["end"] == "2026-10-29" for c in sent)


async def test_get_events_returns_planned_and_finished(hass, aioclient_mock, utc):
    aioclient_mock.get(CALENDAR_URL, json={"events": [DONE, PLANNED, {"kind": "?"}, "x"]})
    entry = await setup_entry(hass, aioclient_mock, summary(ALEX))
    calendar = _calendar_id(hass, entry, ALEX["id"])

    out = await hass.services.async_call(
        "calendar",
        "get_events",
        {"start_date_time": "2026-10-21T00:00:00+00:00", "duration": {"days": 2}},
        target={"entity_id": calendar},
        blocking=True,
        return_response=True,
    )

    assert out[calendar]["events"] == [
        {
            "start": "2026-10-21T17:00:00+00:00",
            "end": "2026-10-21T17:52:00+00:00",
            "summary": "✓ Push A",
            "description": "12 sets\nBench press",
        },
        {
            "start": "2026-10-22",
            "end": "2026-10-23",
            "summary": "Pull B",
            "description": "Pull-up\nRow",
        },
    ]


async def test_gateway_failure_is_our_own_error(hass, aioclient_mock, utc):
    entry = await setup_entry(hass, aioclient_mock, summary(ALEX))
    calendar = _calendar_id(hass, entry, ALEX["id"])
    aioclient_mock.clear_requests()
    aioclient_mock.get(CALENDAR_URL, status=404, text="secret upstream body")

    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(
            "calendar",
            "get_events",
            {"start_date_time": "2026-10-21T00:00:00+00:00", "duration": {"days": 2}},
            target={"entity_id": calendar},
            blocking=True,
            return_response=True,
        )
    assert "secret" not in str(err.value)


def test_to_event_shapes_and_malformed_records():
    planned = to_event(PLANNED)
    assert planned.start == date(2026, 10, 22)
    assert planned.end == date(2026, 10, 23)  # exclusive
    done = to_event(DONE)
    assert done.start.tzinfo is not None and done.end > done.start
    assert to_event({**PLANNED, "routine_name": None}).summary == "Workout"
    for bad in (None, "x", {}, {"kind": "planned", "date": "nope"}, {**DONE, "start": "2026-10-21"}):
        assert to_event(bad) is None
