# Verification record — 2026-12-28, the memory-synthesis re-pin decision (event 9215)

This record answers one question and commits one decision: **should opengym-ha's memory
synthesis be re-pinned, and to what.** It follows `docs/verification-2026-12-15-d62caef.md`
in shape: a dated heading, what was verified from the sandbox, what was not, and what the
owner must do on the Forge host. The pin does not live in this repository — it lives in the
Forge's scheduler state (`config/memory-models.json` and the project's Factory tab) — so
this record **records** the decision and the host step; it changes no host state.
**The only repository changes besides this record are the test-harness repairs in §1.5**;
no shipped code, workflow or configuration changes.

## 1. What was verified from the sandbox

Session clock: `2026-12-28 04:21 UTC` (`date -u`), re-checked at `04:29 UTC` while preparing
the review handoff. The two timing anchors of the card
therefore stand as given: the visible degradation is dated 01:43 UTC (2 h 38 min before
this run), and ollama-cloud-deepseek's quota reset at `2026-12-28T00:00:00Z` is 4 h 21 min
in the past.

### 1.1 Synthesis is still stalled: no digest has replaced a fallback

Every digest and every plain abstract the project memory tools return is stamped at one
commit, `d0b0e2d33e5f6c78365e1ab77740e3b9d823d901` ("chore: bump version 0.4.0 → 0.5.0",
2026-12-23 23:54:02 UTC). HEAD is `0a8c8b18d423dfb0126f48da45d5ff805425e6a0`
(2026-12-27 22:13:30 UTC) — **71 commits later**.

- Queries for content that exists only after that snapshot return **no digest at all**:
  the 2026-12-24 verification record (`658247b`, "forge: opengym-ha idea 259"), and the
  2026-12-27 revisions of `docs/contract.md` and `opengym/DOCS.md` (`d69fd78`,
  `ccd8147`). The text store does hold them (`memory_search` returns hits at HEAD), which
  is why a search "works" while nothing new is summarised: the text store reads the files,
  the digest pass does not.
- Five markdown files have changed since `d0b0e2d` — `README.md`, `docs/contract.md`,
  `docs/verification-2026-12-15-d62caef.md`, `opengym/CHANGELOG.md`, `opengym/DOCS.md`.
  The three that are new or newly written since have no digest at all; `README.md` and
  `docs/contract.md` carry only the stale `d0b0e2d` ones. Either way nothing describes the
  tree as it now stands.
- So the summary pass has produced nothing since 2026-12-23; it has not resumed between
  01:43 and this run. No digest has replaced a plain fallback. Re-checked at 04:29 UTC while
  preparing the review handoff: `memory_find` still returns only `d0b0e2d` digests, and
  nothing for the documents written after 2026-12-23 — no change.

### 1.2 The Forge host surfaces are not reachable from here

Probed with a socket connect (no `curl`, no `wget` in the sandbox; `/etc/hosts` holds only
`localhost`; `env` holds `HERMES_KANBAN_TASK`/`WORKSPACE` and no owner or gateway token):

| target | result |
|---|---|
| `forge:80`, `forge:443`, `forge-hermes:80`, `forge-scheduler:80`, `gateway:80`, `forge-gateway:80` | no address associated with hostname |
| `host.docker.internal:80` | name or service not known |
| `172.17.0.1:80`, `10.250.10.1:80` | timed out |
| `127.0.0.1:80`, `127.0.0.1:8080` | connection refused |
| `github.com:443` | **open** |

The egress is fine; it is the Forge's sidecars that are absent from this container's
network. Nothing here can read `GET /v1/synthesis`, `GET /v1/providers/health` or
`GET /v1/synthesis/default`, and nothing here can write a pin.

### 1.3 What the memory tools do not expose

- Memory settings' "Memory is behind by N" line, the counter behind `failed: 0`, the
  count of documents and the identity of the 2 un-synthesised ones, and the synthesis
  model itself. `memory_read` on a directory answers `store_unavailable`, so the Doc
  listing cannot be enumerated either. **The figures "13 docs", "2 un-synthesised" and
  "failed: 0" are therefore taken from the diagnosis (event 9215), not re-counted here.**
- Provider health, quota state and the six role pins. Those are scheduler state.

### 1.4 The endpoint the card names is answering today

This card was dispatched to the profile `p-opengym-ha-implement-ollama-cloud-deepseek`, and
every model call in this session completed after the 00:00 UTC reset. That is evidence the
`ollama-cloud-deepseek` endpoint serves the implement role again on 2026-12-28 — the quota
that was spent before the reset is no longer blocking it. It is **not** proof that
the Forge's provider-health row says healthy, nor that the model carries the summaries
role; both are host state (see §1.3).

### 1.5 The repo gates are green at the head this record is committed on

The record was first handed to review at `c697eec` and the Forge's test run failed (exit 2).
The sandbox reproduces it: a bare `pytest` at the repo root aborted with **8 collection
errors** because the root `conftest.py`'s harness-module list named only 5 of the 13 test
modules that need Home Assistant. The eight missing were `test_assist`,
`test_binary_sensor`, `test_calendar`, `test_coach_context`, `test_gym_services`, `test_llm`,
`test_shared_devices_flow` and `test_training`. With the list extended, the one pure module,
`test_const.py`, then failed at setup: the tests' autouse `empty_calendar_by_default` fixture
asks for the harness's `aioclient_mock` (and imports its aiohttp mock) even in a bare run.
Two repairs to the bare-run gate, no test behaviour changed:

- root `conftest.py`: `_HARNESS_MODULES` now names all 13 harness modules; the stand-in
  `enable_custom_integrations` fixture, no longer needed, is gone.
- `custom_components/opengym/tests/conftest.py`: the two autouse fixtures are defined only
  when `pytest_homeassistant_custom_component` is importable. Under the harness they are
  unchanged.

After the repair (`2026-12-28 04:29 UTC`):

```
$ pytest            # repo root, harness absent
homeassistant test harness not installed: skipped 13 Home Assistant test modules, ran the pure ones
collected 5 items
custom_components/opengym/tests/test_const.py .....                       [100%]
5 passed in 0.05s    (exit 0)
```

`opengym/gateway` (the repo's own `npm test`, as `.github/workflows/ci.yml`'s `gateway` job
runs it), against the upstream checkout the Dockerfile pins (`tools/addon_lint.py
--upstream-version` → `1.4.7`; `api/package.json` version `1.4.7`):

```
UPSTREAM_API_DIR=…/upstream/api UPSTREAM_SRC=…/upstream npm test
tests 263 · pass 260 · fail 0 · cancelled 0 · skipped 3 · exit 0
```

The 3 skips are the suite's real-api contract cases (`REAL_API_DIR` unset, by design).

One full `npm test` run on the same head still failed (`exit 1`, 259 pass, 1 fail):
`coach-backup.test.js`'s "both fail: final only when neither failure is a passing one" took
305 s and saw only the backup job. The test's stand-in integration primes its poll, which
the gateway holds until work arrives; the helper raced that poll against a 150 ms timer and
then dropped the poll's answer. When a chat's first job was handed to that still-held poll,
the job was lost and the chat waited out the first AI's whole timeout (`firstMs`), exactly
the 305 s observed. The helper now keeps the priming poll's answer and feeds a job it
received into the same loop. After the fix: five consecutive runs of that file (10/10 each)
and two full suites, both `tests 263 · pass 260 · fail 0 · skipped 3 · exit 0`.

The harness-driven integration suite itself was **not** run here: this sandbox carries Python
3.12 and no `.venv-ha`, and the harness pins Python 3.14. CI's `ha-tests` job runs it; the new
guard is `find_spec`-based, so that path is unchanged.
Environment note: this sandbox runs Node v26.13.0; CI runs Node 22. The suite has 0
failures under it; the version difference is recorded, not hidden.

## 2. What was not verified

- That `omlx-24` is the current synthesis model, and that the tag refusal is the mechanism.
  Both are host state; the evidence below is consistent with them, not proof of them.
- Provider health for `ollama-cloud-deepseek` (only "it served this run").
- The counts in §1.3, as stated there.
- Anything on the host: the Factory tab, Memory settings, `config/memory-models.json`.

## 3. The decision

**Re-pin opengym-ha's memory synthesis to `ollama-cloud-deepseek`** — the summaries model in
Memory settings, and the first model for the factory's six roles (chat, implement, persona,
plan, review, suggest), replacing `omlx-24` (Qwen4-35B-A3B-oQ6e-mtp).

Why, in order of the evidence's strength:

1. **The present pin governs nothing.** Under it, no digest has been written for five days
   (§1.1). Whatever the precise mechanism, memory has been running on the plain fallback,
   and the fallback is not a substitute for a digest: it is the document's own first lines,
   so nothing is synthesised across documents.
2. **The alternative is admitted and was in use.** `ollama-cloud-deepseek` is the project's
   other admitted model — the model it ran on until the quota ran out, per the diagnosis
   and the Forge's own note that this owner asked on 2026-12-24 for automatic fallback
   "when I use up my ollama subscription".
3. **Its reset has passed and it answers.** 00:00 UTC on 2026-12-28 was 4 h 21 min before
   this run, and the endpoint is serving this card's calls (§1.4).
4. **It is not a widening.** Same provider, class and regions the six roles and this very
   card already run on; the project's `GLOBAL` tag admits it; no content leaves the machine
   that was not already leaving it. That is what makes the re-pin a one-step host change
   rather than a trust decision the owner must weigh again.

The diagnosis's plausible cause is consistent with all of this and is worth recording as
the working explanation, not as a finding: a model whose only region is `LOCAL` governing
memory tagged `Personal - GLOBAL` is a **refusal** — the memory token is granted, or not,
by the project's class and regions, and a project's summaries run only while the model that
makes them is entitled to its tags. A refusal never errors; it shows up as "Memory is behind
by N" and as fallback abstracts, which is exactly the shape observed. It must not be chased
as a write failure (see §4.2).

**The else-branch, recorded as part of the decision.** If the owner's Providers health check
shows `ollama-cloud-deepseek` down, or its quota already spent today, do not force it:
leave the pin, **accept the plain fallback**, and revisit at the next reset,
`2026-12-29T00:00:00Z`. Do not "fix" a refusal by widening the project's tags to fit a
`LOCAL`-only model, and do not point synthesis at another model the tags refuse.

## 4. Guards

1. **Never offer or perform a Wipe.** Wipe erases the project's memory and answers a taint
   refusal — content that may not be read where it is being read. It never answers
   degradation. Degradation with `failed: 0` is not a taint refusal, and a Wipe here would
   destroy the digests that still exist and the text store that still answers.
2. **A doc-tag refusal is not a write failure.** The alternative cause — the source
   documents' tags withholding them from the synthesis step — is the same kind of refusal
   as the model's, and it produces no error. Nothing failed: `failed: 0` says nothing was
   attempted and errored, not that the writes are healthy. Do not open a write-failure
   investigation, do not retry, and do not delete or relabel documents to "unblock" a
   write.
3. **No host state was changed from this sandbox**, and none could be (§1.2).

## 5. The owner's host step

One step per surface, the same model both times. The Forge applies it itself:
`forge-ovcfg` takes the synthesis model from scheduler state and turns synthesis off on any
doubt, so a pin the tags refuse silently restores the fallback rather than failing loudly.

1. **Memory summaries model — the step that makes digests.** Memory → Settings → the
   opengym-ha row → **summaries model** → `ollama-cloud-deepseek`. This writes the project's
   entry in `config/memory-models.json`. Prerequisite check: that model's entry carries the
   role **Memory summaries** (Providers → the model → roles); without the role, Memory
   settings cannot use it and the `memory-models` alarm stands. Owner equivalent on the
   scheduler: `PATCH /v1/projects/{id}/synthesis` for opengym-ha's id (a pin the tags refuse
   answers `409 not_admitted` naming the refusing tags — read that answer as the diagnostic,
   not as a transient).
2. **The six role lists — the same model, second place.** Project → Factory tab → **This
   factory's models** → first model `ollama-cloud-deepseek` for chat, implement, persona,
   plan, review and suggest. `omlx-24` may stay as a second entry; a model the tags refuse
   is shown greyed and never runs. Leaving the roles on `omlx-24` costs nothing to memory
   directly, but it leaves every role on a model this factory has not been able to use.

Not the same step, and not to be used by accident: the `synthesis_default` ask in Needs you
(or `PUT /v1/synthesis/default`) sets the **Forge-wide** synthesis model — "Use for every
project" — and clears the pins it replaces. Answer it only if the intent is Forge-wide;
a project with its own pin ignores the Forge default.

## 6. Post-re-pin verification

In this order, and all four must hold before the event is closed:

1. **Memory settings' "behind" line clears** under opengym-ha. It counts the summary calls
   the gateway refused *today*; with a working model it stops growing and then goes.
2. **The 2 un-synthesised documents get digests replacing their plain fallback abstracts.**
   The check that needs no host access: new digests appear stamped at a commit later than
   `d0b0e2d` (today every digest, and every fallback abstract, is stamped there — §1.1),
   and the documents changed since 2026-12-23 gain digests of their own — the five that
   existed at `0a8c8b18`: three with none at all
   (`docs/verification-2026-12-15-d62caef.md`, `opengym/DOCS.md`, `opengym/CHANGELOG.md`)
   and two whose digests are stale (`README.md`, `docs/contract.md`) — plus this record,
   added since.
3. **`failed` stays 0.** A rise in `failed` would be the first evidence of an actual write
   fault, and would be a different fault from this one.
4. **The memory-health event closes** (event 9215).

If (1) and (2) do not follow within one pass, the pin did not take: re-read the model's
`Memory summaries` role and the 409's refusing tags before touching anything else.

## 7. Statement

No shipped code, workflow or configuration in this repository is changed by this record, and
no Forge host state was touched: the decision is recorded, the step is the owner's. The only
repository changes are this record and the test-harness repairs in §1.5 (two `conftest.py`
files and one gateway test helper); the tree is otherwise `0a8c8b18` plus this record. Both
gates are green at that head (§1.5). This record is itself a new document in the project's
memory, so
it is expected to land through the plain fallback first and to gain a digest when the
re-pin takes — which is exactly the signal in §6.2.
