"""Answer openGym's AI Coach with Home Assistant's AI Task entities.

The add-on has the option; the integration does the asking. It holds a request
open at the gateway (POST /ha/v1/llm/poll), runs whatever comes back through
``ai_task`` and posts the text back, so Home Assistant needs no new address for
anyone to reach and the add-on no Home Assistant token. Nothing is given to the
model but the Coach's text: no ``llm_api``, so it cannot control anything.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from homeassistant.const import ATTR_SUPPORTED_FEATURES
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

from .coordinator import (
    OpenGymClient,
    OpenGymConfigEntry,
    OpenGymError,
    OpenGymResponseError,
)

_LOGGER = logging.getLogger(__name__)

# AITaskEntityFeature.GENERATE_DATA; importing ai_task fails before 2025.7.
_GENERATE_DATA = 1
# Waits between polls: the option is off, openGym is not answering, or the
# add-on is too old to have the route.
DISABLED_WAIT = 60
ERROR_WAIT = 15
MISSING_WAIT = 600
# openGym gives a Coach job ten minutes.
_TASK_TIMEOUT = 570
_AT_ONCE = 2


def ai_task_entities(hass: HomeAssistant) -> list[str]:
    """The AI Task entities that can write text."""
    return [
        state.entity_id
        for state in hass.states.async_all("ai_task")
        if state.attributes.get(ATTR_SUPPORTED_FEATURES, 0) & _GENERATE_DATA
    ]


async def _generate(hass: HomeAssistant, request: dict[str, Any]) -> str:
    from homeassistant.components import ai_task  # noqa: PLC0415

    result = await ai_task.async_generate_data(
        hass,
        task_name="openGym Coach",
        # None: the entity set as preferred under AI tasks.
        entity_id=request.get("model"),
        instructions=str(request.get("instructions") or ""),
    )
    return result.data if isinstance(result.data, str) else json.dumps(result.data)


async def _answer(
    hass: HomeAssistant, client: OpenGymClient, request: dict[str, Any]
) -> None:
    answer: dict[str, Any] = {"id": request.get("id")}
    try:
        async with asyncio.timeout(_TASK_TIMEOUT):
            answer["text"] = await _generate(hass, request)
    except HomeAssistantError as err:
        answer["error"] = str(err)[:200]
    except TimeoutError:
        answer["error"] = "the AI task took too long"
    except Exception:
        _LOGGER.exception("The AI task for the openGym Coach failed")
        answer["error"] = "the AI task failed; see the Home Assistant log"
    try:
        await client.async_llm_result(answer)
    except OpenGymError as err:
        # openGym gave up, or restarted: there is nobody to tell.
        _LOGGER.debug("openGym did not take the Coach answer: %s", err)


async def async_serve_coach(
    hass: HomeAssistant, entry: OpenGymConfigEntry, client: OpenGymClient
) -> None:
    """Poll for Coach requests until the entry is unloaded."""
    running: set[asyncio.Task[None]] = set()
    while True:
        wait = 0
        try:
            if len(running) >= _AT_ONCE:
                await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
            data = await client.async_llm_poll(ai_task_entities(hass))
            if not data.get("enabled"):
                wait = DISABLED_WAIT
            elif isinstance(request := data.get("request"), dict):
                task = entry.async_create_background_task(
                    hass, _answer(hass, client, request), "opengym_coach_answer"
                )
                if not task.done():
                    running.add(task)
                    task.add_done_callback(running.discard)
        except OpenGymResponseError as err:
            wait = MISSING_WAIT if err.status == 404 else ERROR_WAIT
        except OpenGymError:
            wait = ERROR_WAIT
        except Exception:
            _LOGGER.exception("Asking openGym for Coach requests failed")
            wait = MISSING_WAIT
        await asyncio.sleep(wait)
