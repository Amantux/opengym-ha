# Verification record — 2026-12-26, commit 904c0e0fcae556b4843da9f67427f1422a2fb788

Verification of the bare-pytest collection fix head (task `t_33e00010`, following the fix
commit `904c0e0` of task `t_28bc8997`). This record covers: the reproduction and resolution
of the 11 test files that did not collect at `d0b0e2d33e5f`, the requirements audit and the
declarations it produced, the full Python test battery re-run green from clean checkouts at
the fix head, the diff audit, and the verdict on the nightly's detected command.

Sandbox facts that bound this verification: PyPI reachable; uv 0.14.0 with a uv-managed
CPython 3.14.11 and the system CPython 3.12.16; Node v26.13.0 (CI pins Node 22 for the
gateway job; the package's `engines` is `>=22`); the upstream openGym v1.4.7 source was
checked out (sparse: `api`, `frontend/src/lib`) exactly as `.github/workflows/ci.yml`'s
gateway job does, `api/package.json` version 1.4.7 verified against the tag.

## 1. The 11 files that did not collect at d0b0e2d33e5f — reproduced and resolved

Reproduced in this session: a worktree of `d0b0e2d33e5f`, a pytest-only venv (Python
3.12.16, pytest 9.2.0 — the same pytest version the fix commit's reproduction used), and
the bare command `python -m pytest -q` at the repo root. Result: **exit 2, "11 errors
during collection"** — the same 11 files and missing modules the fix commit's handoff
enumerates, confirmed file by file:

| file (at d0b0e2d33e5f) | missing module | resolution at 904c0e0 |
|---|---|---|
| custom_components/opengym/tests/test_config_flow.py | aiohttp | harness-covered: gated by the root conftest's `_HARNESS_MODULES` in a bare run; runs in CI's ha-tests legs, where the harness is installed |
| custom_components/opengym/tests/test_coordinator.py | aiohttp | harness-covered (as above) |
| custom_components/opengym/tests/test_diagnostics.py | homeassistant | harness-covered (as above) |
| custom_components/opengym/tests/test_gym_services.py | homeassistant | harness-covered (as above) |
| custom_components/opengym/tests/test_llm.py | homeassistant | harness-covered (as above) |
| custom_components/opengym/tests/test_sensor.py | homeassistant | harness-covered (as above) |
| custom_components/opengym/tests/test_services.py | voluptuous | harness-covered (as above) |
| tools/tests/test_addon_lint.py | PIL | not pytest's suite: `pytest.ini` `testpaths` keeps bare pytest off `tools/tests`; runs in CI's lint job via `unittest discover -s tools/tests` (Pillow declared in tools/requirements-lint.txt) |
| tools/tests/test_bump_version.py | PIL | as above |
| tools/tests/test_sync_integration.py | PIL | as above |
| tools/tests/test_upstream_sync.py | PIL | as above |

None of the 11 "now collects purely": all 11 run in the CI legs whose environments carry
their dependencies (proven green in §3). The bare run's pure subset is `test_const.py`
(5 tests) — a file that did not exist at `d0b0e2d33e5f` (it arrived with `658247b`). At
`d0b0e2d33e5f` the integration tests directory held exactly the 7 test files above; the
suite has since grown to 14 files (13 harness-dependent + the pure one), and the fix's
`_HARNESS_MODULES` list now gates all 13.

## 2. Requirements audit and declarations (card step 1)

AST audit of every `*.py` in `custom_components/opengym/tests/` (14 test files +
`conftest.py` + `common.py`) and `tools/tests/` (4 test files + `fixtures.py`), plus the
first-party tools modules the tests exercise:

- **Integration suite**, direct non-stdlib imports: `homeassistant` (13 files), `pytest`
  (10), `pytest_homeassistant_custom_component` (6), `aiohttp` (3), `voluptuous` (1),
  `yaml` (1, test_services.py). First-party: `custom_components`, `common`.
- **Tools suite**: `PIL` (fixtures.py); `addon_lint`, `bump_version`, `sync_integration`,
  `upstream_sync` are first-party tools modules — and `tools/addon_lint.py` itself imports
  `yaml` and `PIL`.

Before this card the requirements files named only the harness pins (plus `habluetooth`,
`bleak`; minimum leg plus `josepy<2`, `pycares<4.9`). Every other direct import resolved
through the harness pin's dependency closure — homeassistant's own metadata pins
`aiohttp`/`voluptuous`/`PyYAML`, and the harness requires `pytest` and `homeassistant` —
so no import could fail in a clean venv built from the files (the legs in §3 prove it).
To satisfy "no test-only import may rely on an undeclared package" literally, five
unpinned declaration lines were added to **each** of `requirements_test.txt` and
`requirements_test_min.txt`: `homeassistant`, `aiohttp`, `voluptuous`, `PyYAML`, `pytest`.
Unpinned deliberately: versions stay governed by the harness pin (the file's single
source of truth for Dependabot bumps), and an unpinned line can never conflict with a
harness bump. Verified present in the clean venvs the legs built: minimum leg resolves
homeassistant 2024.11.0, aiohttp 3.10.10, pytest 8.3.3, PyYAML 6.0.2, voluptuous 0.15.2;
latest leg resolves homeassistant 2026.10.0, aiohttp 3.14.4, pytest 9.0.3, PyYAML 6.0.3,
voluptuous 0.16.0. `tools/requirements-lint.txt` needed no addition: `pillow`, `PyYAML`,
`ruff` are already declared, and the rest of the tools imports are first-party.

## 3. Suite results at the fix head (clean checkouts, all legs re-run 2026-12-26)

| suite | environment | command | result | exit |
|---|---|---|---|---|
| bare pytest (detected command) | pytest-only venv: Python 3.12.16, pytest 9.2.0 | `python -m pytest -q` at the repo root | 5 passed (test_const.py); header: "homeassistant test harness not installed: skipped 13 Home Assistant test modules, ran the pure ones"; `testpaths` keeps `tools/tests` out of the run; no collection errors | 0 |
| integration, latest leg | `.venv-ha`: Python 3.14.11, harness 0.13.371, homeassistant 2026.10.0 | `pytest custom_components/opengym/tests -q -o asyncio_mode=auto` | 218 passed, 0 failed, 0 errors, 0 skipped; `--collect-only` lists all 14 test files — every harness module collected, none ignored | 0 |
| integration, minimum leg | Python 3.12.16, harness 0.13.181, homeassistant 2024.11.0 — asserted equal to hacs.json's `"homeassistant"` value | same pytest invocation | 147 passed, 2 skipped — both pre-existing capability skips, outside the fix's diff: test_assist.py:29 ("this Home Assistant has no LLM API helper", HA 2024.11 lacks it), test_llm.py:85 (importorskip `homeassistant.components.ai_task.const`, absent in HA 2024.11) | 0 |
| tools unittest | `.venv`: Python 3.12.16, tools/requirements-lint.txt | `python -m unittest discover -s tools/tests -q` | Ran 118 tests — OK | 0 |
| gateway npm test (due diligence; the card puts the gateway out of scope) | Node v26.13.0; upstream v1.4.7 sparse checkout per ci.yml's gateway job; `UPSTREAM_API_DIR`/`UPSTREAM_SRC` set exactly as CI sets them | `npm test` in opengym/gateway | 241 tests: 238 pass, 0 fail, 3 skipped | 0 |

The bare run with nothing installed can only ever run the pure subset — 5 tests. The
218-test HA suite and the 118-test tools suite need the venvs above. See §5.

## 4. Diff audit (card step 3)

- **The fix itself, `793d471..904c0e0`**: `conftest.py` and
  `custom_components/opengym/tests/conftest.py` only — test infrastructure. It completes
  `_HARNESS_MODULES` (5 → 13), adds the `aioclient_mock` stand-in to the bare branch
  (any call through it fails loudly), and moves the harness-only `AiohttpClientMockResponse`
  import inside the wrapper that uses it. No test deleted, skipped, xfail-ed, todo-ed, or
  made conditional; no assertion touched; no CI/timeout/retry edit; no shipped path.
- **Mechanism history in `d0b0e2d..HEAD`**: `658247b` introduced `pytest.ini` + the root
  conftest (5-module list) + `test_const.py`; the list stood at 5 modules through `793d471`
  while the suite grew to 13 harness-dependent files, leaving 8 collection errors at
  `793d471` — an exit-2 failure, not a mask; `904c0e0` completed the list. No test file
  was deleted anywhere in the range (`git log --diff-filter=D` over the range is empty).
- **Coverage accounting**: every test file in the repo runs somewhere — `test_const.py` in
  the bare run; the other 13 integration files in CI's ha-tests legs (both green in §3);
  the 4 tools files in CI's lint job (green in §3). The bare run drops nothing silently:
  it names the 13 withheld modules in its header and points at the venv that runs them.
- **Pre-existing skips** (not introduced by the fix, not added by this card): the two
  capability gates listed in §3. The conftest's harness-installed check is the only
  conditional-collection mechanism in the repo, per the card's rules.
- **This card's diff** (on top of `904c0e0`): the two requirements files (§2) and this
  record. No test, workflow, shipped-path, gateway, e2e, or patch-check change.
- **Changelog**: ci.yml's changelog job exempts test-only changes and dependency-manifest
  changes; this card touches `custom_components/opengym/tests/requirements*.txt` and
  `docs/` only — no changelog entry required, `opengym/` untouched.

## 5. Verdict on the detected command (card step 6)

`python -m pytest -q` at the repo root installs nothing. After the fix it exits 0 — but
only because it runs the 5 pure tests in `test_const.py` and reports the other 13
integration modules as withheld. It never runs the 213 Home Assistant-dependent
integration tests (218 − 5 on the latest leg) or the 118 tools tests: the first need the
harness/HA stack from `requirements_test*.txt`, the second need Pillow/PyYAML from
`tools/requirements-lint.txt` and belong to `unittest discover`, not pytest (the
`pytest.ini` `testpaths` exclusion is deliberate and documented).

**Verdict: the detected command is green but partial — it is the wrong command for the
project's full run.** The command that should replace it is the full battery proven green
in §3:

```sh
# integration, latest leg
uv venv .venv-ha --python 3.14 && \
  uv pip install --python .venv-ha/bin/python -r custom_components/opengym/tests/requirements_test.txt && \
  .venv-ha/bin/python -m pytest custom_components/opengym/tests -q -o asyncio_mode=auto
# integration, minimum leg (homeassistant 2024.11.0 == hacs.json minimum, asserted)
uv venv .venv-ha-min --python 3.12 && \
  uv pip install --python .venv-ha-min/bin/python -r custom_components/opengym/tests/requirements_test_min.txt && \
  .venv-ha-min/bin/python -m pytest custom_components/opengym/tests -q -o asyncio_mode=auto
# tools suite
uv venv .venv --python 3.12 && \
  uv pip install --python .venv/bin/python -r tools/requirements-lint.txt && \
  .venv/bin/python -m unittest discover -s tools/tests -q
# bare run: pure-subset smoke check only, never the full run
python -m pytest -q
```

This record names the replacement; reconfiguring the factory's test command is the Forge's
to propose as its own card, not this repository's to change.

## 6. Statement

No test was deleted, skipped, xfail-ed, todo-ed, or made conditional beyond the existing
conftest harness-installed check; no assertion was loosened; no retry or timeout was
added; no `.github/workflows`, timeout, or retry-count edit was made; no gateway, e2e, or
patch-check change was made. The only repository changes on this branch beyond the fix
commit are the two requirements-file declarations and this record. Every leg of the
Python test run is green at `904c0e0` from clean checkouts built from the declared
requirements files.