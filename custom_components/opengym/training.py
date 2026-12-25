"""Fast updates for "Workout in progress" (contract §7, GET /ha/v1/training).

The summary is polled every minute; this holds a request open at the gateway,
which answers as soon as anyone's training state changes, so the binary sensor
follows within seconds. Only the ``training`` field of the profiles is touched;
the summary stays the source for everything else, and the fallback when the
add-on is too old to have the route. No events are fired from here.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from homeassistant.core import HomeAssistant

from .coordinator import (
    OpenGymAuthError,
    OpenGymClient,
    OpenGymConfigEntry,
    OpenGymError,
    OpenGymResponseError,
)

_LOGGER = logging.getLogger(__name__)

# The add-on is too old to have the route (404), or rejects the token (the
# summary starts the reauth): leave it to the summary for a while.
MISSING_WAIT = 600
# openGym is not answering, or the gateway already holds as many polls as it
# allows and answered at once.
ERROR_WAIT = 15
# A held poll lasts 25 s; an answer with our own cursor much sooner than that
# was not held.
_HELD = 5
# Never two requests closer together than this, whatever the gateway answers.
_MIN_GAP = 1


def _training(value: Any) -> dict[str, Any] | None:
    """The summary's ``training`` shape, or None when it is not that."""
    if not isinstance(value, dict) or not isinstance(value.get("active"), bool):
        return None
    started = value.get("started_at")
    return {"active": value["active"], "started_at": started if isinstance(started, str) else None}


async def async_watch_training(
    hass: HomeAssistant, entry: OpenGymConfigEntry, client: OpenGymClient
) -> None:
    """Long-poll the training state until the entry is unloaded."""
    cursor: str | None = None
    while True:
        wait: float = 0
        asked = time.monotonic()
        try:
            data = await client.async_get_training(cursor)
            same = data["cursor"] == cursor
            cursor = data["cursor"]
            profiles = {
                pid: t
                for pid, value in data["profiles"].items()
                if isinstance(pid, str) and (t := _training(value)) is not None
            }
            # Every answer is the gateway's current state: applied even when
            # unchanged, it puts right a summary that was read just before.
            entry.runtime_data.async_set_training(profiles)
            if same and time.monotonic() - asked < _HELD:
                wait = ERROR_WAIT
        except OpenGymAuthError:
            wait = MISSING_WAIT
        except OpenGymResponseError as err:
            wait = MISSING_WAIT if err.status == 404 else ERROR_WAIT
        except OpenGymError:
            wait = ERROR_WAIT
        except Exception:
            _LOGGER.exception("Asking openGym who is training failed")
            wait = MISSING_WAIT
        if wait:
            # Start again from the state as it is now.
            cursor = None
        await asyncio.sleep(max(wait, _MIN_GAP - (time.monotonic() - asked)))
