"""Binary sensor: "Workout in progress" per profile, from the summary's training (contract §7)."""

from __future__ import annotations

import copy

from homeassistant.const import STATE_OFF, STATE_ON, STATE_UNKNOWN
from homeassistant.helpers import entity_registry as er

from custom_components.opengym.const import DOMAIN
from custom_components.opengym.tests.common import ALEX, SAM, SUMMARY_URL, setup_entry, summary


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
