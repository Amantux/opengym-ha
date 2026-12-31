"""Shared fixtures for the openGym integration tests.

Runs under pytest-homeassistant-custom-component (a real Home Assistant test
environment) in its own venv — see requirements_test*.txt. Run from the repo
root:  .venv-ha/bin/python -m pytest custom_components/opengym/tests -q -o asyncio_mode=auto
"""

from __future__ import annotations

import importlib.util
import os
import sys

import pytest

# Put the repo root on sys.path so `custom_components.opengym` imports when
# pytest is pointed straight at this nested directory.
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

_HARNESS_INSTALLED = (
    importlib.util.find_spec("pytest_homeassistant_custom_component") is not None
)


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    """Load the custom `opengym` component in every test."""
    yield


if _HARNESS_INSTALLED:

    @pytest.fixture(autouse=True)
    def empty_calendar_by_default(aioclient_mock):
        """Answer GET /ha/v1/calendar with no events when a test registered no mock for it.

        GET /ha/v1/training (the fast path for "Workout in progress") gets a 404
        the same way, as from an add-on too old to have it: the entry then waits
        ten minutes and the summary alone drives the sensor. GET /ha/v1/exercises
        (the catalogue every refresh also fetches) answers an empty catalogue, as
        the gateway does until the route lands (contract §7).

        Every set-up entry's calendar entities fetch their window, and every
        refresh fetches the catalogue, which most tests (config flow, services, ...)
        have nothing to say about. A test's own mock still wins: this only answers
        what would otherwise be "No mock registered".
        Sessions bind ``match_request`` when they are created, after this fixture.

        Only defined with the harness installed: without it (the bare `pytest`
        at the repo root, where the root conftest.py leaves only the pure
        modules to run) there is no ``aioclient_mock``, and an autouse fixture
        depending on it would fail every test at setup.
        """
        from pytest_homeassistant_custom_component.test_util.aiohttp import (
            AiohttpClientMockResponse,
        )

        original = aioclient_mock.match_request

        async def match_request(method, url, **kwargs):
            try:
                return await original(method, url, **kwargs)
            except AssertionError:
                if method.lower() == "get" and "/ha/v1/training" in str(url):
                    return AiohttpClientMockResponse(method, url, status=404, json={"error": "not found"})
                if method.lower() == "get" and "/ha/v1/exercises" in str(url):
                    return AiohttpClientMockResponse(method, url, json={"exercises": []})
                if method.lower() != "get" or "/ha/v1/calendar" not in str(url):
                    raise
                return AiohttpClientMockResponse(method, url, json={"events": []})

        aioclient_mock.match_request = match_request
        yield
