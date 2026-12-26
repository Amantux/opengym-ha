"""Root pytest configuration for running from the repository root.

The nightly full run's entry point is a plain `pytest` at the repo root, in
an image that carries pytest but none of the suites' dependencies. The
integration suite needs pytest-homeassistant-custom-component (a real Home
Assistant), installed in `.venv-ha` — see README "Integration tests". There,
the Home Assistant test modules cannot even be imported, which would abort
collection with exit code 2 and say nothing about the code.

So when the harness is absent this file skips exactly the modules that
import it, and leaves the pure tests running: `const.py` has no Home
Assistant import, and is reached through the real package path using a
package shim, because the integration's `__init__.py` (which does import
Home Assistant) is what cannot be loaded here. Skipped modules are reported,
not swallowed: the run's header names the count and points at the venv that
runs them.

When the harness is installed none of this applies: nothing is ignored, no
fixture is replaced, no shim is installed, and the package imports normally.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
import sys
import types

import pytest

_TESTS = "custom_components/opengym/tests"
# Test modules that import Home Assistant or its harness at module scope,
# directly or through an integration module they import (test_training via
# training.py -> homeassistant.core). test_const.py is deliberately absent:
# it is pure, and the reason this file exists — a bare run keeps a real test
# instead of only reporting that the rest was skipped. A new Home Assistant
# test belongs in this list.
_HARNESS_MODULES = (
    f"{_TESTS}/test_assist.py",
    f"{_TESTS}/test_binary_sensor.py",
    f"{_TESTS}/test_calendar.py",
    f"{_TESTS}/test_coach_context.py",
    f"{_TESTS}/test_config_flow.py",
    f"{_TESTS}/test_coordinator.py",
    f"{_TESTS}/test_diagnostics.py",
    f"{_TESTS}/test_gym_services.py",
    f"{_TESTS}/test_llm.py",
    f"{_TESTS}/test_sensor.py",
    f"{_TESTS}/test_services.py",
    f"{_TESTS}/test_shared_devices_flow.py",
    f"{_TESTS}/test_training.py",
)


def _harness_installed() -> bool:
    return importlib.util.find_spec("pytest_homeassistant_custom_component") is not None


if not _harness_installed():
    collect_ignore = list(_HARNESS_MODULES)

    # Import custom_components.opengym.const without running the integration's
    # __init__.py: const.py is a shipped file, and its imports resolve against
    # this package exactly as they do in Home Assistant. Both names are
    # registered because pytest collects this directory as the package
    # `opengym` (custom_components has no __init__.py, so pytest's package
    # root for it is custom_components/ and Package.setup() imports the
    # package's __init__.py under that bare name), while the tests import it
    # as `custom_components.opengym`. The shim has to answer to whichever
    # arrives first.
    _package = types.ModuleType("custom_components.opengym")
    _package.__path__ = [str(Path(__file__).parent / "custom_components" / "opengym")]
    sys.modules.setdefault("custom_components.opengym", _package)
    sys.modules.setdefault("opengym", _package)

    @pytest.fixture
    def enable_custom_integrations():
        """Stand-in for the harness fixture the tests/conftest.py autouse uses."""
        yield

    @pytest.fixture
    def aioclient_mock():
        """Stand-in for the second harness fixture that autouse chain.

        tests/conftest.py's ``empty_calendar_by_default`` wraps
        ``aioclient_mock.match_request`` for every test, harness or not. The
        pure tests never make an HTTP call, so the stand-in only has to
        survive that wrap; any call through it fails loudly instead of
        pretending to be a mock server.
        """

        class _BareAiohttpClientMock:
            async def match_request(self, method, url, **kwargs):
                raise AssertionError(
                    "no HTTP in the bare run — install the harness (see header)"
                )

        yield _BareAiohttpClientMock()

    def pytest_report_header(config: pytest.Config) -> str:
        return (
            "homeassistant test harness not installed: skipped "
            f"{len(_HARNESS_MODULES)} Home Assistant test modules, ran the pure ones "
            "(install with: uv venv .venv-ha --python 3.14 && uv pip install --python "
            ".venv-ha/bin/python -r custom_components/opengym/tests/requirements_test.txt)"
        )

    def pytest_addoption(parser: pytest.Parser) -> None:
        # pytest.ini sets `asyncio_mode` for the harness; without pytest-asyncio
        # that key is unknown, and pytest warns about the config it just read.
        parser.addini("asyncio_mode", "pytest-asyncio's mode (harness not installed)")
