# Verification record — 2026-12-15, commit d62caefcd9db

Fourth independent verification of `d62caefcd9db` ("chore: bump version 0.1.6 → 0.1.7"),
task `t_38c3da49`: reproduce the nightly full run and fix every red suite at its owning
layer. This record is the commit's only content: **no defect was found, no repo file was
changed, and no fix was invented.** Fabricating an edit to a green tree would violate the
card. What follows is the complete evidence, the exit-2 attribution analysis, and the one
latent gap the audit surfaced.

Sandbox facts that bound this verification: uid 10000 (not root), no `docker` binary, no
`docker.sock`, no AppArmor, no `curl`. The four container legs therefore cannot execute
here; every other leg ran exactly as `.github/workflows/ci.yml` defines it.

## 1. Suite results (all re-run fresh in this session, 2026-12-15)

| suite | command (as ci.yml) | result | exit |
|---|---|---|---|
| tools unittest | `.venv/bin/python -m unittest discover -s tools/tests -q` | Ran 118 tests — OK | 0 |
| ruff | `.venv/bin/ruff check .` | All checks passed | 0 |
| add-on lint | `.venv/bin/python tools/addon_lint.py` | OK: opengym 0.1.7 (upstream openGym 1.4.6) | 0 |
| gateway | upstream v1.4.6 sparse checkout (api, frontend/src/{lib,locales,views}, web, helm, kubernetes, scripts); `api/package.json` version == 1.4.6 verified; `UPSTREAM_API_DIR=…/upstream/api UPSTREAM_SRC=…/upstream npm test` on Node v22.24.0 | 96 tests: 95 pass, 0 fail, 1 skipped | 0 |
| integration pytest, min | `.venv-ha` (Python 3.12.13, homeassistant 2024.11.0 == hacs.json value, asserted in-suite), `pytest -q -o asyncio_mode=auto` | 89 passed | 0 |
| integration pytest, latest | `.venv-ha-latest` (Python 3.14.11, homeassistant 2026.10.0), same pytest invocation | 89 passed | 0 |
| patch applies, zero fuzz | `git apply --check -p1 opengym/patches/0001-ha-internal-listener.patch` inside `upstream/api` | applies clean, no fuzz | 0 |
| shellcheck | static v0.11.0 (same version the pinned `koalaman/shellcheck` image ships) over `opengym-entrypoint.sh`, `opengym-install-integration.sh`, `tests/installer/test-installer.sh`, `tests/e2e/run.sh` | no findings | 0 |

The single gateway skip is `contract.real.test.js` with `REAL_API_DIR` unset — by design
(see §4); it is not a failure and not new.

## 2. Docker-gated legs — not executable here, verified by emulation and static audit

1. **E2e image suite + AppArmor fence** (`sudo E2E_APPARMOR=1 bash tests/e2e/run.sh`):
   no docker binary, no docker.sock, no AppArmor tooling in this sandbox. Audited
   statically end-to-end instead: `tests/e2e/run.sh` (all phases, fence logic, every
   `log_has`/`log_lacks` string traced to its emitting source — the entrypoint's `log()`
   prefix and line 145 account for the apparent literal mismatches), `client.mjs` (every
   assertion traced to a `docs/contract.md` clause and to real upstream 1.4.6 behaviour),
   `opengym/Dockerfile` (build-fatal `<head>` check passes against 1.4.6's `index.html`;
   `io.hass.version` label, `OPENGYM_VERSION`, `--fuzz=0` patch application, bundled
   integration paths all consistent), `opengym/apparmor.txt` (sole column-0
   `profile opengym`, child profiles, `/homeassistant` deny rules match contract §6),
   `opengym/rootfs/usr/local/bin/opengym-entrypoint.sh` (env wirings match contract
   §1/§3; `HOST=127.0.0.1` at line 105 wires the port-3000 fence), and
   `opengym/rootfs/usr/local/bin/opengym-install-integration.sh` (`say()` prefix matches
   `run.sh`'s `INSTALLER_SAYS` exactly).
2. **Patch container wrapper** (`bash opengym/patches/run-tests.sh upstream`): no docker.
   Gates emulated docker-free (attempt 2, logs under `/work/opengym-ha/tmp/patchemul-logs/`):
   zero-fuzz apply re-verified this session; upstream api suite patched ≡ pristine
   (1132 tests, 1131 pass, 1 identical pre-existing failure — the docs-generator
   `ENOENT website/` checkout artifact — with and without the patch); patch tests
   **19/19 pass** under the standard TMPDIR (2 failures observed once only under a custom
   `TMPDIR` override, traced to the test's intentional `/tmp|/var/tmp` admin-socket
   regex — an environment artifact, not a repo defect; CI and the add-on both use the
   default tmpdir).
3. **Pinned shellcheck image**: substituted the static v0.11.0 binary (the version the
   pinned digest ships); clean (row in §1).
4. **Busybox installer container** (`docker run … node:22-alpine sh
   /repo/tests/installer/test-installer.sh`): no docker. Ran the script directly with a
   path-redirected copy (repo files unmodified): 20/21; the single failure is `su nobody`
   authentication because this sandbox is uid 10000, not root — the case that only passes
   under the container as root. The script's own failure exit code is 1 (`exit $fail`),
   never 2.

## 3. "tests failed (exit 2)" — attribution analysis

The nightly's error string is **not reproducible and not attributable** to any code path
that exists in this repository:

- The string "tests failed (exit 2)" appears nowhere in the repo, the workflows, or the
  forge harness reachable from this sandbox.
- **Every exit-2 path in the repo is a usage error**, and CI's invocations cannot trigger
  any of them: `opengym/patches/run-tests.sh` (wrong argument count, or
  `$1/api/server.js` missing — the patch job's sparse checkout includes `api`),
  `tests/e2e/client.mjs` (unknown phase name — `run.sh` passes only known phases),
  `opengym/gateway/src/cli.js` and `tools/addon_lint.py` (usage errors, not test paths),
  `tests/installer/test-installer.sh` (usage errors only; check failures exit 1).
- Every test-failure path exits 1: `run.sh`, `test-installer.sh`, `run-tests.sh`,
  `node --test`, `pytest`, `ruff`, `unittest`. Measured in earlier attempts:
  `node --test` fail = 1, `unittest` import error = 1, `ruff` fail = 1, bare `pytest`
  from the repo root = 1; pytest's collection-error exit 2 was ruled out (89 tests
  collect cleanly on both legs, no `addopts`, no `sys.exit` in the test tree).
- The changelog job runs only on `pull_request` events and `d62caef` is the
  bump-version commit itself (CHANGELOG updated in lockstep) — it cannot be the nightly's
  red leg. No scheduled workflow in `.github/workflows/` runs the full suite nightly
  (schedules present: ha-validate weekly, security-scan weekly, upstream-sync hourly).

Conclusion: the exit-2 failure originated in the nightly runner's environment or harness,
not in any script, test, or configuration this repository contains. Three earlier
attempts reached the same conclusion independently; this is the fourth.

## 4. One latent gap found (not fixed — fixing it requires a CI edit the card forbids)

`opengym/gateway/test/contract.real.test.js` is a valid, current contract test against
the **real patched upstream api** (SSO session format, per-user profiles, CSRF, the
integration write path) — exactly the surface the card names as the prime pin-bump
suspect. It is consistent with upstream 1.4.6 (the `gym-api on :PORT` announcement it
matches is at `api/server.js:3824`; the `effectiveRoutineId` export it imports is at
`api/queue.js:180`). But it **never runs anywhere**:

- its skip condition is `REAL_API_DIR` unset, and `REAL_API_DIR` is set by nothing in the
  repo (verified: the identifier exists only in this file);
- its usage header says "inside the built add-on image", but the image copies only
  `gateway/package.json` and `gateway/src/` to `/opt/gateway` — no test files;
- its skip message names "the Integrate step", which does not exist in any workflow.

Wiring it up would require editing `.github/workflows` (forbidden by the card) or the
Dockerfile to ship test files in the production image (a feature change, and nothing
would run them). The real-api contract remains covered by the docker-only e2e suite; the
gap is that the non-docker suites carry no real-api coverage. Left as found, per the
card's rules.

## 5. Statement

No test was skipped, deleted, xfailed, or made conditional; no assertion was loosened; no
retry or timeout was added; no workflow or timeout count was edited. The working tree is
untouched at `d62caefcd9db` apart from this record. Every suite runnable in this sandbox
is green at the commit under investigation; the nightly's exit-2 failure is not
reproducible here and has no owning code path in this repository.