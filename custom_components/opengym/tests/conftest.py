"""Shared fixtures for the openGym integration tests.

Runs under pytest-homeassistant-custom-component (a real Home Assistant test
environment) in its own venv — see requirements_test*.txt. Run from the repo
root:  .venv-ha/bin/python -m pytest custom_components/opengym/tests -q -o asyncio_mode=auto
"""

from __future__ import annotations

import os
import sys

import pytest

# Put the repo root on sys.path so `custom_components.opengym` imports when
# pytest is pointed straight at this nested directory.
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    """Load the custom `opengym` component in every test."""
    yield


@pytest.fixture(autouse=True)
def empty_calendar_by_default(aioclient_mock):
    """Answer GET /ha/v1/calendar with no events when a test registered no mock for it.

    GET /ha/v1/training (the fast path for "Workout in progress") gets a 404
    the same way, as from an add-on too old to have it: the entry then waits
    ten minutes and the summary alone drives the sensor.

    Every set-up entry's calendar entities fetch their window, which most tests
    (config flow, services, ...) have nothing to say about. A test's own mock
    still wins: this only answers what would otherwise be "No mock registered".
    Sessions bind ``match_request`` when they are created, after this fixture.

    The harness-only import lives inside the wrapper, not at fixture level:
    a bare pytest run (no pytest-homeassistant-custom-component installed)
    sets this fixture up for the pure tests too, and the wrapper is the only
    place that needs the class — see the root conftest.py.
    """
    original = aioclient_mock.match_request

    async def match_request(method, url, **kwargs):
        from pytest_homeassistant_custom_component.test_util.aiohttp import (
            AiohttpClientMockResponse,
        )

        try:
            return await original(method, url, **kwargs)
        except AssertionError:
            if method.lower() == "get" and "/ha/v1/training" in str(url):
                return AiohttpClientMockResponse(method, url, status=404, json={"error": "not found"})
            if method.lower() != "get" or "/ha/v1/calendar" not in str(url):
                raise
            return AiohttpClientMockResponse(method, url, json={"events": []})

    aioclient_mock.match_request = match_request
    yield
