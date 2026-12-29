"""The Coach bridge: what the integration asks, runs and posts back."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from homeassistant.const import ATTR_SUPPORTED_FEATURES
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.loader import async_get_integration

from custom_components.opengym import coach_llm

from custom_components.opengym.tests.common import SUMMARY_URL, make_entry, summary

WRITES = {ATTR_SUPPORTED_FEATURES: 1}


async def test_no_module_takes_home_assistants_llm_platform_name(hass):
    """Home Assistant asks any integration's `llm` module for its tools at every conversation.

    The Coach bridge used to have that name and no such tools: one logged error each time.
    """
    integration = await async_get_integration(hass, "opengym")
    assert integration.platforms_exists(["llm"]) == []


async def test_only_entities_that_write_text(hass):
    hass.states.async_set("ai_task.writes", "unknown", WRITES)
    hass.states.async_set("ai_task.draws", "unknown", {ATTR_SUPPORTED_FEATURES: 4})
    hass.states.async_set("sensor.other", "1", WRITES)
    assert coach_llm.ai_task_entities(hass) == ["ai_task.writes"]


async def test_answers_and_errors_are_posted_back(hass):
    hass.states.async_set("ai_task.chat", "unknown", WRITES)
    client = AsyncMock()
    ask = {"model": "ai_task.chat"}
    with patch.object(coach_llm, "_generate", return_value="hello"):
        await coach_llm._answer(hass, client, {"id": "a", **ask})
    with patch.object(coach_llm, "_generate", side_effect=HomeAssistantError("no quota")):
        await coach_llm._answer(hass, client, {"id": "b", **ask})
    with patch.object(coach_llm, "_generate", side_effect=RuntimeError("secret detail")):
        await coach_llm._answer(hass, client, {"id": "c", **ask})
    with patch.object(coach_llm, "_generate", side_effect=TimeoutError):
        await coach_llm._answer(hass, client, {"id": "d", **ask})
    answers = [c.args[0] for c in client.async_llm_result.call_args_list]
    assert answers[0] == {"id": "a", "text": "hello"}
    assert answers[1] == {"id": "b", "error": coach_llm.ERROR_FAILED}, "the AI's own words stay in HA's log"
    assert "secret" not in answers[2]["error"]
    assert "kind" not in answers[2]
    assert answers[3] == {"id": "d", "error": "the AI task took too long", "kind": "timeout"}


async def test_answer_without_an_entity_to_use_is_unavailable_and_not_run(hass):
    hass.states.async_set("ai_task.chat", "unknown", WRITES)
    client = AsyncMock()
    generate = AsyncMock(return_value="never")
    with patch.object(coach_llm, "_generate", generate):
        await coach_llm._answer(hass, client, {"id": "gone", "model": "ai_task.removed"})
        # No model: Home Assistant's preferred entity, and there is none.
        await coach_llm._answer(hass, client, {"id": "none"})
    answers = [c.args[0] for c in client.async_llm_result.call_args_list]
    assert [a.get("kind") for a in answers] == ["unavailable", "unavailable"]
    generate.assert_not_called()


async def test_answer_runs_only_the_pinned_entity_of_the_agreed_integration(hass):
    registry = er.async_get(hass)
    local = registry.async_get_or_create("ai_task", "ollama", "l", suggested_object_id="local")
    hass.states.async_set(local.entity_id, "unknown", WRITES)
    client = AsyncMock()
    generate = AsyncMock(return_value="ran")
    with patch.object(coach_llm, "_generate", generate):
        await coach_llm._answer(hass, client, {"id": "ok", "model": local.entity_id, "platform": "ollama", "profile": "u1"})
        # The same entity id, now another integration's: not run, and not run elsewhere.
        await coach_llm._answer(hass, client, {"id": "moved", "model": local.entity_id, "platform": "openai_conversation", "profile": "u1"})
        # A profile's job never runs on "the preferred one".
        await coach_llm._answer(hass, client, {"id": "unpinned", "model": None, "profile": "u1"})
        await coach_llm._answer(hass, client, {"id": "gone", "model": "ai_task.cloud", "platform": "openai_conversation", "profile": "u1"})
    answers = {c.args[0]["id"]: c.args[0] for c in client.async_llm_result.call_args_list}
    assert answers["ok"] == {"id": "ok", "text": "ran"}
    assert answers["moved"] == {"id": "moved", "error": coach_llm.ERROR_CHANGED, "kind": "unavailable"}
    assert answers["unpinned"]["kind"] == "unavailable"
    assert answers["gone"]["kind"] == "unavailable"
    assert generate.call_count == 1


async def test_preferred_entity_reads_ai_task_preferences(hass):
    # ai_task is 2025.7+; CI also runs the oldest supported Home Assistant.
    const = pytest.importorskip("homeassistant.components.ai_task.const")
    DATA_PREFERENCES = const.DATA_PREFERENCES  # noqa: N806

    assert coach_llm.preferred_entity(hass) is None
    hass.data[DATA_PREFERENCES] = SimpleNamespace(gen_data_entity_id="ai_task.chat")
    assert coach_llm.preferred_entity(hass) == "ai_task.chat"


async def test_backends_name_the_entity_and_the_integration_behind_it(hass):
    registry = er.async_get(hass)
    entry = registry.async_get_or_create("ai_task", "openai_conversation", "abc", suggested_object_id="chat")
    hass.states.async_set(entry.entity_id, "unknown", {**WRITES, "friendly_name": "Chat\nbot"})
    hass.states.async_set("ai_task.loose", "unknown", WRITES)
    backends = coach_llm.ai_task_backends(hass, [entry.entity_id, "ai_task.loose"])
    # Not loaded in this test, so the integration is named by its domain.
    assert backends == [
        {"entity_id": entry.entity_id, "platform": "openai_conversation", "label": "Chat bot (openai_conversation)"},
        {"entity_id": "ai_task.loose", "platform": "", "label": "loose"},
    ]


async def test_add_on_entry_runs_a_request_until_unloaded(hass, aioclient_mock):
    aioclient_mock.get(SUMMARY_URL, json=summary())
    hass.states.async_set("ai_task.chat", "unknown", WRITES)
    asked = asyncio.Event()
    answered = asyncio.Event()
    polled: list[tuple] = []
    queue = [{"enabled": True, "request": {"id": "a", "instructions": "Plan", "model": "ai_task.chat"}}]

    async def poll(self, entities, backends=None, preferred=None, backup=None):
        polled.append((entities, backends, preferred, backup))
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
        patch.object(coach_llm, "_generate", return_value="done"),
    ):
        entry = make_entry(hass)
        assert await hass.config_entries.async_setup(entry.entry_id)
        async with asyncio.timeout(5):
            await answered.wait()
            await asked.wait()
        assert await hass.config_entries.async_unload(entry.entry_id)
    assert polled[0] == (["ai_task.chat"], [{"entity_id": "ai_task.chat", "platform": "", "label": "chat"}], None, None)


def test_time_limit_is_the_add_ons_when_shorter():
    assert coach_llm._time_limit({}) == coach_llm._TASK_TIMEOUT
    assert coach_llm._time_limit({"timeout": 300}) == 300
    for odd in (0, -1, True, "300", None, 10**9):
        assert coach_llm._time_limit({"timeout": odd}) == coach_llm._TASK_TIMEOUT


async def test_backup_is_picked_in_the_options_and_reported(hass, aioclient_mock):
    aioclient_mock.get(SUMMARY_URL, json=summary())
    hass.states.async_set("ai_task.chat", "unknown", WRITES)
    hass.states.async_set("ai_task.spare", "unknown", WRITES)
    hass.states.async_set("ai_task.draws", "unknown", {ATTR_SUPPORTED_FEATURES: 4})
    backups: list[str | None] = []

    async def poll(self, entities, backends=None, preferred=None, backup=None):
        backups.append(backup)
        await asyncio.sleep(0.01)
        return {"enabled": True, "request": None}

    async def pick(value):
        result = await hass.config_entries.options.async_init(entry.entry_id)
        result = await hass.config_entries.options.async_configure(
            result["flow_id"], {"next_step_id": "coach_backup"}
        )
        assert result["step_id"] == "coach_backup"
        return await hass.config_entries.options.async_configure(result["flow_id"], value)

    with (
        patch("custom_components.opengym.coordinator.OpenGymClient.async_llm_poll", poll),
        patch("custom_components.opengym.config_flow.preferred_entity", return_value="ai_task.chat"),
    ):
        entry = make_entry(hass)
        assert await hass.config_entries.async_setup(entry.entry_id)
        assert (await pick({"coach_backup": "ai_task.chat"}))["errors"] == {
            "coach_backup": "backup_is_preferred"
        }
        assert (await pick({"coach_backup": "ai_task.draws"}))["errors"] == {
            "coach_backup": "backup_cannot_write"
        }
        assert (await pick({"coach_backup": "ai_task.spare"}))["type"] == "create_entry"
        assert entry.options["coach_backup"] == "ai_task.spare"
        await asyncio.sleep(0.05)
        assert backups[0] is None
        assert backups[-1] == "ai_task.spare", "read at each poll, without a reload"
        await pick({})
        assert "coach_backup" not in entry.options
        assert await hass.config_entries.async_unload(entry.entry_id)
