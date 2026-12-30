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

import ast
import importlib.util
from pathlib import Path
import sys
import types

import pytest

_ROOT = Path(__file__).parent
_INTEGRATION = _ROOT / "custom_components" / "opengym"
_TESTS = _INTEGRATION / "tests"
# An import naming one of these cannot resolve in a bare environment. That is
# also true transitively — a test module importing a shipped integration module
# that imports Home Assistant cannot be imported either — so imports of the
# integration's own modules are followed to their source and scanned the same
# way. Nothing here is a hand-kept list of test modules: that list was the thing
# that went stale, eight Home Assistant test modules having landed without
# being added, which turned the nightly's bare run into collection exit 2.
_HARNESS_PACKAGES = ("homeassistant", "pytest_homeassistant_custom_component")


def _integration_source(module: str) -> Path | None:
    """The source file of an integration submodule, or None for any other name."""
    prefix = "custom_components.opengym."
    if not module.startswith(prefix):
        return None
    parts = module[len(prefix) :].split(".")
    source = _INTEGRATION.joinpath(*parts).with_suffix(".py")
    return source if source.is_file() else None


def _imports_harness(source: Path, seen: set[Path] | None = None) -> bool:
    """True when this module, or a module it imports, names the harness.

    A file this cannot parse is not ignored — collection reports it loudly.
    """
    seen = set() if seen is None else seen
    if source in seen:
        return False
    seen.add(source)
    try:
        tree = ast.parse(source.read_text(encoding="utf-8"))
    except (OSError, SyntaxError, UnicodeDecodeError):
        return False
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                # Relative import: resolve from the importing module's directory.
                base = source.parent
                for _ in range(node.level - 1):
                    base = base.parent
                module = ".".join(base.relative_to(_ROOT).parts)
                if node.module:
                    module = f"{module}.{node.module}"
            else:
                module = node.module or ""
            names = [module] + [f"{module}.{alias.name}" for alias in node.names if module]
        else:
            continue
        for name in names:
            if any(name == pkg or name.startswith(f"{pkg}.") for pkg in _HARNESS_PACKAGES):
                return True
            imported = _integration_source(name)
            if imported is not None and _imports_harness(imported, seen):
                return True
    return False


# test_const.py and test_inventory.py are deliberately absent: they are pure,
# and are the reason this file exists — a bare run keeps real tests instead of
# only reporting that the rest was skipped.
_HARNESS_MODULES = tuple(
    str(path.relative_to(_ROOT)) for path in sorted(_TESTS.glob("test_*.py")) if _imports_harness(path)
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
    _package.__path__ = [str(_INTEGRATION)]
    sys.modules.setdefault("custom_components.opengym", _package)
    sys.modules.setdefault("opengym", _package)

    @pytest.fixture
    def enable_custom_integrations():
        """Stand-in for the harness fixture the tests/conftest.py autouse uses."""
        yield

    @pytest.fixture
    def aioclient_mock():
        """Stand-in for the harness's aiohttp mock, which the tests/conftest.py
        autouse calendar default wraps for every test — pure ones included. No
        pure test issues a request, so any call landing here is a bug."""

        class _NoRequests:
            @staticmethod
            def match_request(*args, **kwargs):
                raise AssertionError("a pure test issued an HTTP request")

        yield _NoRequests()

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
