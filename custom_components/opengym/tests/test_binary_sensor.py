"""Binary sensor: "Workout in progress" per profile, from the summary's training (contract §7)."""

from __future__ import annotations

import asyncio
import copy
from unittest.mock import patch

from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNKNOWN
from homeassistant.helpers import entity_registry as er

from custom_components.opengym.const import DOMAIN
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMockResponse

from custom_components.opengym.tests.common import (
    ALEX,
    BASE,
    SAM,
    SUMMARY_URL,
    calls,
    setup_entry,
    summary,
)


def _training(profile, active, started_at=None):
    changed = copy.deepcopy(profile)
    changed["training"] = {"active": active, "started_at": started_at}
    return changed


def _state(hass, entry, profile_id):
    entity_id = er.async_get(hass).async_get_entity_id(
        "binary_sensor", DOMAIN, f"{entry.entry_id}_{profile_id}_training"
    )
    assert entity_id is not None
    return hass.states.get(entity_id)


async def test_training_sensor_active_profile_is_on_with_started_at(hass, aioclient_mock):
    started = "2026-10-22T17:00:00.000Z"
    entry = await setup_entry(
        hass, aioclient_mock, summary(_training(ALEX, True, started), _training(SAM, False))
    )

    alex = _state(hass, entry, ALEX["id"])
    assert alex.state == STATE_ON
    assert alex.attributes["started_at"] == started
    assert alex.attributes["device_class"] == "running"
    assert alex.attributes["friendly_name"] == "Alex Workout in progress"
    sam = _state(hass, entry, SAM["id"])
    assert sam.state == STATE_OFF
    assert sam.attributes["started_at"] is None


async def test_training_sensor_follows_the_next_poll(hass, aioclient_mock):
    entry = await setup_entry(hass, aioclient_mock, summary(_training(ALEX, False)))

    aioclient_mock.clear_requests()
    aioclient_mock.get(SUMMARY_URL, json=summary(_training(ALEX, True, "2026-10-22T17:00:00.000Z")))
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()

    assert _state(hass, entry, ALEX["id"]).state == STATE_ON


async def test_training_sensor_without_training_field_is_unknown(hass, aioclient_mock):
    entry = await setup_entry(hass, aioclient_mock, summary(ALEX))

    assert _state(hass, entry, ALEX["id"]).state == STATE_UNKNOWN


# The fast path (training.py, GET /ha/v1/training).

TRAINING_URL = f"{BASE}/ha/v1/training"
_CLIENT = "custom_components.opengym.coordinator.OpenGymClient"


async def test_fast_update_turns_the_sensor_on_without_a_summary(hass, aioclient_mock):
    started = "2026-10-22T17:00:00.000Z"
    answers = [{"cursor": "c1", "profiles": {ALEX["id"]: {"active": True, "started_at": started}}}]
    asked = []
    idle = asyncio.Event()

    async def get_training(self, since):
        asked.append(since)
        if answers:
            return answers.pop()
        idle.set()
        await asyncio.sleep(3600)

    with patch(f"{_CLIENT}.async_get_training", get_training):
        entry = await setup_entry(hass, aioclient_mock, summary(_training(ALEX, False)))
        async with asyncio.timeout(5):
            await idle.wait()
        await hass.async_block_till_done()
        alex = _state(hass, entry, ALEX["id"])
        assert alex.state == STATE_ON
        assert alex.attributes["started_at"] == started
        assert asked == [None, "c1"]
        assert len(calls(aioclient_mock, "get", "/ha/v1/summary")) == 1
        assert entry.runtime_data.data[ALEX["id"]]["rev"] == ALEX["rev"]  # the rest untouched
        assert await hass.config_entries.async_unload(entry.entry_id)


async def test_a_summary_read_before_the_fast_update_does_not_flip_it_back(hass, aioclient_mock):
    entry = await setup_entry(hass, aioclient_mock, summary(_training(ALEX, False)))
    coordinator = entry.runtime_data
    on = {"active": True, "started_at": "2026-10-22T17:00:00.000Z"}

    async def stale_summary(method, url, data):
        # The fast path speaks while this (older) summary is on its way.
        coordinator.async_set_training({ALEX["id"]: on})
        return AiohttpClientMockResponse(method, url, json=summary(_training(ALEX, False)))

    aioclient_mock.clear_requests()
    aioclient_mock.get(SUMMARY_URL, side_effect=stale_summary)
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert _state(hass, entry, ALEX["id"]).state == STATE_ON

    # A summary asked for after it is believed again.
    aioclient_mock.clear_requests()
    aioclient_mock.get(SUMMARY_URL, json=summary(_training(ALEX, False)))
    await coordinator.async_refresh()
    await hass.async_block_till_done()
    assert _state(hass, entry, ALEX["id"]).state == STATE_OFF


async def test_without_the_route_the_summary_still_drives_the_sensor(hass, aioclient_mock):
    aioclient_mock.get(TRAINING_URL, status=404)
    entry = await setup_entry(hass, aioclient_mock, summary(_training(ALEX, False)))
    assert _state(hass, entry, ALEX["id"]).state == STATE_OFF
    assert len(calls(aioclient_mock, "get", "/ha/v1/training")) == 1  # then a long wait

    aioclient_mock.clear_requests()
    aioclient_mock.get(TRAINING_URL, status=404)
    aioclient_mock.get(SUMMARY_URL, json=summary(_training(ALEX, True, "2026-10-22T17:00:00.000Z")))
    await entry.runtime_data.async_refresh()
    await hass.async_block_till_done()
    assert _state(hass, entry, ALEX["id"]).state == STATE_ON
    assert calls(aioclient_mock, "get", "/ha/v1/training") == []
