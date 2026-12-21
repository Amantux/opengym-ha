"""The Coach bridge: what the integration asks, runs and posts back."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, patch

from homeassistant.const import ATTR_SUPPORTED_FEATURES
from homeassistant.exceptions import HomeAssistantError

from custom_components.opengym import llm

from custom_components.opengym.tests.common import SUMMARY_URL, make_entry, summary


async def test_only_entities_that_write_text(hass):
    hass.states.async_set("ai_task.writes", "unknown", {ATTR_SUPPORTED_FEATURES: 1})
    hass.states.async_set("ai_task.draws", "unknown", {ATTR_SUPPORTED_FEATURES: 4})
    hass.states.async_set("sensor.other", "1", {ATTR_SUPPORTED_FEATURES: 1})
    assert llm.ai_task_entities(hass) == ["ai_task.writes"]


async def test_answers_and_errors_are_posted_back(hass):
    client = AsyncMock()
    with patch.object(llm, "_generate", return_value="hello"):
        await llm._answer(hass, client, {"id": "a"})
    with patch.object(llm, "_generate", side_effect=HomeAssistantError("no quota")):
        await llm._answer(hass, client, {"id": "b"})
    with patch.object(llm, "_generate", side_effect=RuntimeError("secret detail")):
        await llm._answer(hass, client, {"id": "c"})
    answers = [c.args[0] for c in client.async_llm_result.call_args_list]
    assert answers[0] == {"id": "a", "text": "hello"}
    assert answers[1] == {"id": "b", "error": "no quota"}
    assert "secret" not in answers[2]["error"]


async def test_add_on_entry_runs_a_request_until_unloaded(hass, aioclient_mock):
    aioclient_mock.get(SUMMARY_URL, json=summary())
    asked = asyncio.Event()
    answered = asyncio.Event()
    queue = [{"enabled": True, "request": {"id": "a", "instructions": "Plan"}}]

    async def poll(self, entities):
        if queue:
            return queue.pop()
        asked.set()
        await asyncio.sleep(3600)

    async def result(self, answer):
        assert answer == {"id": "a", "text": "done"}
        answered.set()

    client = "custom_components.opengym.coordinator.OpenGymClient"
    with (
        patch(f"{client}.async_llm_poll", poll),
        patch(f"{client}.async_llm_result", result),
        patch.object(llm, "_generate", return_value="done"),
    ):
        entry = make_entry(hass)
        assert await hass.config_entries.async_setup(entry.entry_id)
        async with asyncio.timeout(5):
            await answered.wait()
            await asked.wait()
        assert await hass.config_entries.async_unload(entry.entry_id)
