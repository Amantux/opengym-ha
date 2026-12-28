"""Repo-wide pytest defaults for running from the repository root.

The integration suite needs pytest-homeassistant-custom-component (a real Home
Assistant), installed in `.venv-ha` — see README "Integration tests". A bare
`pytest` can also run in an environment without that harness (a lint venv, a
plain image). There, the Home Assistant tests cannot even be imported, which
would abort collection with exit code 2 and say nothing about the code.

So when the harness is absent this file skips exactly the modules that import
it, and leaves the pure tests running: `custom_components/opengym/inventory.py`
and `const.py` have no Home Assistant imports, and are reached through the real
package path using a package shim, because the integration's `__init__.py` (which
does import Home Assistant) is what cannot be loaded here.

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
# Test modules that import Home Assistant or its harness at module scope
# (test_inventory.py is deliberately absent: it is pure, and the reason this
# file exists). A new Home Assistant test belongs in this list.
_HARNESS_MODULES = (
    f"{_TESTS}/test_config_flow.py",
    f"{_TESTS}/test_coordinator.py",
    f"{_TESTS}/test_diagnostics.py",
    f"{_TESTS}/test_list_exercises.py",
    f"{_TESTS}/test_location.py",
    f"{_TESTS}/test_options_flow.py",
    f"{_TESTS}/test_sensor.py",
    f"{_TESTS}/test_services.py",
    f"{_TESTS}/test_zone_watch.py",
)


def _harness_installed() -> bool:
    return importlib.util.find_spec("pytest_homeassistant_custom_component") is not None


if not _harness_installed():
    collect_ignore = list(_HARNESS_MODULES)

    # Import custom_components.opengym.const / .inventory without running the
    # integration's __init__.py: those two modules are the shipped files, and
    # their relative imports resolve against this package exactly as they do in
    # Home Assistant. Both names are registered because pytest collects this
    # directory as the package `opengym` (custom_components has no __init__.py),
    # while the tests import it as `custom_components.opengym`.
    _package = types.ModuleType("custom_components.opengym")
    _package.__path__ = [str(Path(__file__).parent / "custom_components" / "opengym")]
    sys.modules.setdefault("custom_components.opengym", _package)
    sys.modules.setdefault("opengym", _package)

    @pytest.fixture
    def enable_custom_integrations():
        """Stand-in for the harness fixture the tests/conftest.py autouse uses."""
        yield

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
