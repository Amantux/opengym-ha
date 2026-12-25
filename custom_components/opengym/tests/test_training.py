"""The training long-poll's pacing (training.py): error backoff and the minimum gap."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest

from custom_components.opengym import training
from custom_components.opengym.coordinator import (
    OpenGymConnectionError,
    OpenGymResponseError,
)


class _Stop(Exception):
    """Ends the otherwise endless loop from the patched sleep."""


async def _run(answers: list[Any], elapsed: float = 0.2) -> tuple[list[float], list[Any]]:
    """Run the loop over `answers` (a dict or an exception each); (sleeps, cursors asked)."""
    sleeps: list[float] = []
    asked: list[Any] = []
    pending = list(answers)

    async def get_training(since):
        asked.append(since)
        answer = pending.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def sleep(seconds):
        sleeps.append(seconds)
        if not pending:
            raise _Stop

    clock = iter(x * elapsed for x in range(1000))  # each request takes `elapsed` seconds
    client = SimpleNamespace(async_get_training=get_training)
    entry = SimpleNamespace(runtime_data=SimpleNamespace(async_set_training=lambda p: None))
    with (
        patch.object(training.asyncio, "sleep", sleep),
        patch.object(training.time, "monotonic", lambda: next(clock)),
        pytest.raises(_Stop),
    ):
        await training.async_watch_training(None, entry, client)
    return sleeps, asked


@pytest.mark.parametrize(
    "error", [OpenGymConnectionError("down"), OpenGymResponseError(502), OpenGymResponseError(429)]
)
async def test_training_poll_error_waits_15_seconds_and_starts_over(error):
    answer = {"cursor": "c1", "profiles": {}}
    sleeps, asked = await _run([answer, error, answer])
    assert sleeps[1] == 15
    assert asked == [None, "c1", None]  # the cursor is dropped after an error


async def test_training_poll_same_cursor_answered_at_once_waits_15_seconds():
    answer = {"cursor": "c1", "profiles": {}}
    sleeps, _ = await _run([answer, answer])
    assert sleeps[1] == 15


async def test_training_poll_quick_answers_are_at_least_a_second_apart():
    sleeps, asked = await _run(
        [{"cursor": "c1", "profiles": {}}, {"cursor": "c2", "profiles": {}}], elapsed=0.25
    )
    # A new cursor each time asks again at once, but never sooner than 1 s after the last ask.
    assert sleeps == [pytest.approx(0.75), pytest.approx(0.75)]
    assert asked == [None, "c1"]


async def test_training_poll_held_answer_asks_again_at_once():
    sleeps, _ = await _run([{"cursor": "c1", "profiles": {}}], elapsed=25)
    assert sleeps == [0]
