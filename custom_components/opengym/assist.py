"""openGym tools for Home Assistant's conversation agents (``helpers.llm``).

Two LLM APIs, each a separate choice the owner makes for a conversation agent:

- ``opengym`` ("openGym"): acts only for the openGym profile of the Home
  Assistant user who is speaking (``llm_context.context.user_id`` equals the
  profile's ``ha_user_id`` from ``GET /ha/v1/profiles``). Fails closed: no user
  id, no profile, or a disabled one, and every tool refuses before touching any
  profile. No tool takes a profile.
- ``opengym_shared`` ("openGym (shared device)"): the same tools for a voice
  device nobody is signed in on. A signed-in speaker is still mapped exactly as
  above and any name, PIN or device binding is ignored. A system-generated user
  (a VoIP phone's "Voice over IP" account) counts as nobody when the call comes
  from a voice device and is refused without one. Without a user id, in
  this order (all read from the entry's options at call time, so a change in
  the options flow applies at once):

  1. A device the owner tied to one profile (``llm_context.device_id`` in
     ``CONF_SHARED_DEVICES``) acts for that profile only; a spoken name is
     ignored and no PIN is asked.
  2. Otherwise the tools take an optional ``profile`` name, matched exactly
     (case-insensitive) and uniquely among the enabled profiles the owner
     allowed (``CONF_SHARED_PROFILES``; none by default, and then every call
     refuses). Candidate lists name allowed profiles only. With no name, the
     context stands in for it: the one allowed profile training right now
     (asked live from ``GET /ha/v1/training``), else the only allowed profile;
     anything else refuses with the candidates. Context only replaces the
     name, never the PIN, and only for reads: a write it would decide
     (log_body_weight, set_active_gym) returns ``needs_confirmation`` naming
     the person instead, and writes once the call names them.
  3. A profile with a PIN (``CONF_SHARED_PINS``) also needs the matching
     ``pin`` on every call, reads included; 5 wrong PINs lock that profile's
     PIN for 10 minutes (in memory, across devices).

The tools are thin wrappers over the gateway routes the services use; nothing
here deletes or edits routines. Every error the model sees is one of the
curated strings below, never an exception's or the gateway's text.

Version guard: needs ``llm.API``, ``llm.Tool``, ``llm.APIInstance`` and
``llm.async_register_api``; when any is missing nothing is registered (one
debug line). Tool parameters use whatever schema library this Home Assistant's
``llm.Tool`` uses (probatio on current releases, voluptuous before).
"""

from __future__ import annotations

import hmac
import logging
import math
from collections.abc import Callable
from datetime import timedelta
from typing import Any

import voluptuous as vol
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util import dt as dt_util

from .const import (
    CONF_SHARED_DEVICES,
    CONF_SHARED_PINS,
    CONF_SHARED_PROFILES,
    DOMAIN,
    UNIT_KG,
    UNIT_LB,
)
from .coordinator import (
    OpenGymAuthError,
    OpenGymClient,
    OpenGymConfigEntry,
    OpenGymError,
    OpenGymResponseError,
)
from .services import resolve_gym

_LOGGER = logging.getLogger(__name__)

try:
    from homeassistant.helpers import llm as ha_llm
except ImportError:  # pragma: no cover - every supported release has the module
    ha_llm = None  # type: ignore[assignment]

SUPPORTED = ha_llm is not None and all(
    hasattr(ha_llm, name) for name in ("API", "APIInstance", "Tool", "async_register_api")
)

API_ID = DOMAIN
API_NAME = "openGym"
SHARED_API_ID = f"{DOMAIN}_shared"
SHARED_API_NAME = "openGym (shared device)"
ATTR_PROFILE = "profile"
ATTR_PIN = "pin"
PIN_ATTEMPTS = 5
PIN_LOCKOUT = timedelta(minutes=10)

# Curated messages: the only error text a model ever gets from these tools.
NO_SPEAKER = (
    "openGym cannot tell who is speaking, so it did nothing. These tools only work where "
    "Home Assistant knows the person: the Home Assistant app or a browser signed in as them."
)
NO_PROFILE = (
    "You have no openGym profile yet (or it is turned off), so nothing was done: "
    "open openGym from the Home Assistant sidebar once."
)
OLD_ADDON = "The openGym add-on is too old for these tools; update it, then try again."
NOT_LOADED = "openGym is not set up in Home Assistant right now."
SEVERAL_ENTRIES = "More than one openGym is set up in Home Assistant; these tools need exactly one."
NOT_RESPONDING = "openGym is not responding right now; nothing was changed. Try again shortly."
BAD_TOKEN = "openGym rejected Home Assistant's token; reconfigure the openGym integration."
BAD_ARGS = "Those arguments were not valid for this tool; nothing was changed."
BAD_DATE = "The date must be YYYY-MM-DD; nothing was logged."
BAD_WEIGH_IN = "openGym refused that weigh-in (check the weight, unit and date); nothing was logged."
BAD_WEIGHT = "The weight must be an ordinary positive number; nothing was logged."
BUSY = "openGym was saving another change at the same moment; nothing was changed. Try again."
# What the gateway's statuses mean depends on the route (gateway bodyweight.js
# and gyms.js), and only the status reaches us, so these say every reason a
# status can have on that route rather than guessing one.
PROFILE_GONE = (
    "openGym has no such profile any more (or it is turned off); nothing was changed."
)
WEIGH_IN_NOT_SAVED = (
    "openGym could not save that weigh-in: either another change was being saved at the "
    "same moment (try again), or this profile has no openGym data yet (open openGym as "
    "that person and log anything first). Nothing was logged."
)
NO_GYMS = (
    "openGym has no gyms for this profile (or the profile no longer exists); nothing was "
    "changed."
)
GYM_GONE = (
    "openGym no longer has that gym (or this profile); nothing was changed. Use list_gyms "
    "for the current names."
)
GYM_NOT_SET = (
    "openGym did not switch the gym: either another change was being saved at the same "
    "moment (try again), or more than one gym has that name (use its id from list_gyms)."
)
NO_SUMMARY = "openGym has no summary for this profile yet; try again in a minute."
WHO_IS_IT = "Nothing was done: ask who this is for, then call again with exactly one of these names."
WHO_OF_TRAINING = (
    "Nothing was done: more than one person is working out right now (listed first under "
    "`training`). Ask who this is for, then call again with exactly one of the candidates' names."
)
_WHERE = (
    "Settings > Devices & services > openGym > Configure > Shared voice devices"
)
NONE_ALLOWED = (
    "openGym is not set up for use from a shared device, so nothing was done. The owner can "
    f"allow profiles, or tie this device to one person, in Home Assistant: {_WHERE}."
)
BOUND_GONE = (
    "This device is tied to an openGym profile that no longer exists or is turned off, so "
    f"nothing was done. The owner can change that in Home Assistant: {_WHERE}."
)
PIN_NEEDED = (
    "Nothing was done: this person's openGym needs their PIN. Ask them for it, then call "
    "again with it as `pin`. Do not say the PIN back."
)
WRONG_PIN = "Nothing was done: that PIN is not right. The person can try again."
PIN_LOCKED = (
    "Nothing was done: too many wrong PINs for this person, so openGym does not accept a "
    "PIN for them for the next 10 minutes."
)
# How a shared-device call chose its profile, in every result (``resolved_by``).
BY_DEVICE = "device"
BY_NAME = "name"
BY_TRAINING = "training"
BY_ONLY_ALLOWED = "only_allowed"


def _pin_needed_for(name: str, how: str) -> str:
    """PIN_NEEDED for a profile picked from context, so the model asks the right person."""
    why = f"{name} is working out right now" if how == BY_TRAINING else f"This is for {name}"
    return (
        f"Nothing was done: {why}, and {name}'s openGym needs their PIN. Ask {name} for it, then "
        "call again with it as `pin`; if this is not for them, ask who it is for. Do not say "
        "the PIN back."
    )


def _confirm_first(name: str, how: str, tool: str, args: dict[str, Any]) -> AssistError:
    """The refusal for a write whose profile came from context, naming who it would hit."""
    if tool == "log_body_weight":
        on = f" on {args['date']}" if "date" in args else ""
        what = f"log {args['weight']:g} {args['unit']}{on} for {name}"
    else:
        what = f"switch {name}'s active gym to {args['gym']}"
    why = ", who is working out" if how == BY_TRAINING else ""
    return AssistError(
        f"Nothing was done yet: this would {what}{why}. Confirm with them, then call again "
        f"with profile: {name}.",
        needs_confirmation=True,
        profile_name=name,
        resolved_by=how,
    )


SYSTEM_USER = (
    "This request came from a Home Assistant service account (for example Home Assistant "
    "Cloud, for Alexa or Google Assistant), not a person or a voice device, so openGym did "
    "nothing. Use a Home Assistant voice device or the Home Assistant app instead."
)
WHICH_GYM = "Nothing was changed: no single gym has that name. Use one of these."

PROMPT = (
    "openGym is this home's workout tracker. Its tools act only for the person speaking to "
    "you, as Home Assistant knows them; they cannot read or change anyone else's openGym. "
    "If a tool says it cannot tell who is speaking, pass that on."
)
SHARED_PROMPT_SIGNED_IN = (
    "openGym is this home's workout tracker. The person speaking is signed in to Home "
    "Assistant, so its tools act only for their own openGym profile."
)
SHARED_PROMPT = (
    "openGym is this home's workout tracker, used here from a shared device, so you do not "
    "know who is speaking. Never guess a name and never reuse one from an earlier, different "
    "request. If the person did not say who they are, call the tool "
    "without `profile` first: openGym may know from context (for example the one person who is "
    "working out right now). If the tool answers that it needs a name, ask \"Who is this for?\" "
    "and pass the answer as `profile`. If a tool answers `needs_confirmation`, ask the person "
    "whether it is for the one it names, and only if they say yes call it again with that "
    "`profile`. Always say back the `profile_name` from the result when "
    "confirming (\"Logged 80.2 kg for Alex\"), and when `resolved_by` is `training`, say so "
    "(\"for Alex, who is working out\"). If a tool says a PIN is needed, ask the "
    "person for their openGym PIN and pass it as `pin` on each openGym call for this request. "
    "Never say a PIN back, never write it in a reply, and never reuse it for a later request."
)
SHARED_PROMPT_BOUND = (
    "openGym is this home's workout tracker. This device is set up for one person's openGym, "
    "so its tools act only for that profile; do not ask who it is for. When confirming a "
    "change, say back the profile name from the tool result."
)


class AssistError(Exception):
    """A curated refusal; ``data`` is the whole tool result."""

    def __init__(self, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.data: dict[str, Any] = {"error": message, **extra}


def _schemas() -> Any:
    """The schema module ``llm.Tool`` expects its ``parameters`` from."""
    module = type(getattr(ha_llm.Tool, "parameters", None)).__module__.partition(".")[0]
    if module == "probatio":
        import probatio  # noqa: PLC0415

        return probatio
    return vol


def _invalid_types() -> tuple[type[Exception], ...]:
    lib = _schemas()
    return (vol.Invalid,) if lib is vol else (vol.Invalid, lib.Invalid)


def _result(data: dict[str, Any], error: bool = False) -> Any:
    tool_result = getattr(ha_llm, "ToolResult", None)
    if tool_result is None:  # older releases take the JSON object itself
        return data
    return tool_result(data=data, error=error)


def _client(hass: HomeAssistant) -> tuple[OpenGymConfigEntry, OpenGymClient]:
    loaded = [
        entry
        for entry in hass.config_entries.async_entries(DOMAIN)
        if entry.state is ConfigEntryState.LOADED
    ]
    if not loaded:
        raise AssistError(NOT_LOADED)
    if len(loaded) > 1:
        raise AssistError(SEVERAL_ENTRIES)
    return loaded[0], loaded[0].runtime_data.client


def speaker_user_id(llm_context: Any) -> str | None:
    """The Home Assistant user behind the request, or None (never a guess)."""
    context = getattr(llm_context, "context", None)
    user_id = getattr(context, "user_id", None) if context is not None else None
    return user_id if isinstance(user_id, str) and user_id else None


def device_id_of(llm_context: Any) -> str | None:
    """The voice device behind the request (an assist satellite's device), or None."""
    device_id = getattr(llm_context, "device_id", None)
    return device_id if isinstance(device_id, str) and device_id else None


async def person_user_id(hass: HomeAssistant, llm_context: Any, *, shared: bool) -> str | None:
    """The user id that decides who a call is for: a person's, or None for nobody.

    On the shared API a system-generated user (a VoIP phone runs its pipeline
    as the "Voice over IP" account) is nobody, never a profile's ``ha_user_id``:
    from a voice device the shared-device rules then apply; without one (Home
    Assistant Cloud, the Supervisor) the call is refused. The per-person API
    keeps every user id as it is.
    """
    user_id = speaker_user_id(llm_context)
    if user_id is None or not shared:
        return user_id
    user = await hass.auth.async_get_user(user_id)
    if user is None or not user.system_generated:
        return user_id
    if device_id_of(llm_context) is None:
        raise AssistError(SYSTEM_USER)
    return None


def _shared_options(
    entry: OpenGymConfigEntry,
) -> tuple[set[str], dict[str, str], dict[str, str]]:
    """(allowed profile ids, device id -> profile id, profile id -> PIN), read now."""
    options = entry.options
    allowed = {p for p in options.get(CONF_SHARED_PROFILES) or [] if isinstance(p, str)}
    devices = {
        d: p
        for d, p in (options.get(CONF_SHARED_DEVICES) or {}).items()
        if isinstance(d, str) and isinstance(p, str)
    }
    pins = {
        p: pin
        for p, pin in (options.get(CONF_SHARED_PINS) or {}).items()
        if isinstance(p, str) and isinstance(pin, str) and pin
    }
    return allowed, devices, pins


def _check_pin(hass: HomeAssistant, profile_id: str, expected: str, given: str | None) -> None:
    """Refuse unless ``given`` is the profile's PIN and the profile is not locked out.

    Failures count per profile (not per device, so moving to another speaker
    does not reset them) and live in memory only. The PIN itself is never
    logged, stored here, or put in a result.
    """
    attempts: dict[str, dict[str, Any]] = hass.data.setdefault(f"{DOMAIN}_assist_pins", {})
    now = dt_util.utcnow()
    record = attempts.get(profile_id)
    if record is not None and record["until"] is not None:
        if now < record["until"]:
            raise AssistError(PIN_LOCKED)
        attempts.pop(profile_id)  # the lockout is over: a fresh count
        record = None
    given = (given or "").strip()
    if not given:
        raise AssistError(PIN_NEEDED)
    if hmac.compare_digest(given.encode(), expected.encode()):
        attempts.pop(profile_id, None)
        return
    fails = (record["fails"] if record else 0) + 1
    locked = fails >= PIN_ATTEMPTS
    attempts[profile_id] = {"fails": fails, "until": now + PIN_LOCKOUT if locked else None}
    raise AssistError(PIN_LOCKED if locked else WRONG_PIN)


async def identify(
    hass: HomeAssistant,
    entry: OpenGymConfigEntry,
    client: OpenGymClient,
    user_id: str | None,
    *,
    shared: bool,
    spoken: str | None = None,
    pin: str | None = None,
    device_id: str | None = None,
) -> tuple[dict[str, Any], str | None]:
    """The one profile a tool call may act for and how it was chosen, or AssistError.

    The second item is None for a signed-in speaker, else one of ``BY_*``.

    A user id decides alone, in both APIs. ``device_id``, ``spoken`` (the
    model's ``profile``) and ``pin`` are read only by the shared API and only
    when there is no user id.
    """
    if user_id is None and not shared:
        raise AssistError(NO_SPEAKER)
    allowed, devices, pins = _shared_options(entry)
    bound = devices.get(device_id) if user_id is None and device_id else None
    if user_id is None and bound is None and not allowed:
        raise AssistError(NONE_ALLOWED)
    try:
        profiles = [p for p in await client.async_get_profiles() if isinstance(p, dict)]
    except OpenGymAuthError as err:
        raise AssistError(BAD_TOKEN) from err
    except OpenGymError as err:
        raise AssistError(NOT_RESPONDING) from err
    if user_id is not None:
        if any("ha_user_id" not in p for p in profiles):
            raise AssistError(OLD_ADDON)
        mine = [p for p in profiles if p.get("ha_user_id") == user_id]
        if len(mine) != 1:
            raise AssistError(NO_PROFILE)
        return mine[0], None
    if bound is not None:
        # The device decides; a spoken name is never read, so it cannot widen this.
        mine = [p for p in profiles if p.get("id") == bound]
        if len(mine) != 1:
            raise AssistError(BOUND_GONE)
        return mine[0], BY_DEVICE
    offered = [p for p in profiles if p.get("id") in allowed]
    if not offered:
        raise AssistError(NONE_ALLOWED)
    # Only allowed profiles are matched and named, so a refusal never reveals
    # (or confirms) the name of a profile the owner did not allow.
    names = sorted(str(p["name"]) for p in offered if p.get("name"))
    wanted = (spoken or "").strip().casefold()
    if wanted:
        # A name said is the person's own answer: it always wins over context.
        matches = [p for p in offered if str(p.get("name") or "").strip().casefold() == wanted]
        how = BY_NAME
    else:
        matches, how = await _from_context(client, offered)
    if len(matches) != 1:
        training = sorted(_name(p) for p in matches) if how == BY_TRAINING else []
        if training:
            others = [n for n in names if n not in training]
            raise AssistError(
                WHO_OF_TRAINING,
                needs_clarification=True,
                candidates=training + others,
                training=training,
            )
        raise AssistError(WHO_IS_IT, needs_clarification=True, candidates=names)
    profile = matches[0]
    if expected := pins.get(profile["id"]):
        try:
            _check_pin(hass, profile["id"], expected, pin)
        except AssistError as err:
            if how == BY_NAME or err.data["error"] != PIN_NEEDED:
                raise
            # Picked from context: say whose PIN, so the model asks the right person.
            name = _name(profile)
            raise AssistError(_pin_needed_for(name, how), profile_name=name) from None
    return profile, how


async def _from_context(
    client: OpenGymClient, offered: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], str | None]:
    """Who an unnamed shared-device call is for, among ``offered`` (allowed) only.

    The allowed profiles training right now (asked live; the coordinator's
    copy can be a minute old), if any; else the only allowed one. Failing that
    lookup, or an add-on too old to have it, counts as nobody training.
    """
    try:
        states = (await client.async_get_training(None))["profiles"]
    except OpenGymError:
        states = {}
    training = [
        p
        for p in offered
        if isinstance(states.get(p.get("id")), dict) and states[p["id"]].get("active") is True
    ]
    if training:
        return training, BY_TRAINING
    if len(offered) == 1:
        return offered, BY_ONLY_ALLOWED
    return [], None


# route -> {status: curated message}; any other status is NOT_RESPONDING.
_STATUS_MESSAGES: dict[str, dict[int, str]] = {
    "summary": {},
    "bodyweight": {400: BAD_WEIGH_IN, 404: PROFILE_GONE, 409: WEIGH_IN_NOT_SAVED},
    "gyms": {404: NO_GYMS},
    "gym": {400: BAD_ARGS, 404: GYM_GONE, 409: GYM_NOT_SET},
}


def _write_error(err: OpenGymError, route: str) -> AssistError:
    if isinstance(err, OpenGymAuthError):
        return AssistError(BAD_TOKEN)
    if isinstance(err, OpenGymResponseError) and err.status in _STATUS_MESSAGES[route]:
        return AssistError(_STATUS_MESSAGES[route][err.status])
    return AssistError(NOT_RESPONDING)


def _name(profile: dict[str, Any]) -> str:
    return str(profile.get("name") or profile["id"])


# --- the tool bodies: (hass, entry, client, profile, args) -> result data ---


async def _summary(hass, entry, client, profile, args) -> dict[str, Any]:
    try:
        data = await client.async_get_summary()
    except OpenGymError as err:
        raise _write_error(err, "summary") from err
    mine = next(
        (p for p in data["profiles"] if isinstance(p, dict) and p.get("id") == profile["id"]),
        None,
    )
    if mine is None:
        raise AssistError(NO_SUMMARY)
    keys = ("unit", "today", "last_workout", "workouts_this_week", "workouts_7d", "body_weight")
    return {"profile_name": _name(profile)} | {key: mine.get(key) for key in keys}


async def _log_weight(hass, entry, client, profile, args) -> dict[str, Any]:
    if "date" in args:
        day = dt_util.parse_date(str(args["date"]))
        if day is None:
            raise AssistError(BAD_DATE)
    else:
        # Home Assistant's today, as opengym.log_body_weight sends it.
        day = dt_util.now().date()
    if not math.isfinite(args["weight"]):  # "inf" and 1e309 pass the Range check
        raise AssistError(BAD_WEIGHT)
    payload = {"weight": args["weight"], "unit": args["unit"], "date": day.isoformat()}
    try:
        result = await client.async_log_body_weight(profile["id"], payload)
    except OpenGymError as err:
        raise _write_error(err, "bodyweight") from err
    await entry.runtime_data.async_request_refresh()
    logged = result.get("entry") if isinstance(result.get("entry"), dict) else {}
    return {
        "profile_name": _name(profile),
        "logged": {key: logged.get(key) for key in ("date", "value", "unit")},
    }


async def _gyms_of(client, profile) -> dict[str, Any]:
    try:
        return await client.async_get_gyms(profile["id"])
    except OpenGymError as err:
        raise _write_error(err, "gyms") from err


async def _list_gyms(hass, entry, client, profile, args) -> dict[str, Any]:
    data = await _gyms_of(client, profile)
    keys = ("unit", "active_gym_id", "equip_filter_on", "gyms")
    return {"profile_name": _name(profile)} | {key: data.get(key) for key in keys}


async def _set_gym(hass, entry, client, profile, args) -> dict[str, Any]:
    gyms = (await _gyms_of(client, profile))["gyms"]
    try:
        gym = resolve_gym(gyms, str(args["gym"]))
    except ServiceValidationError as err:
        names = [str(g.get("name")) for g in gyms if isinstance(g, dict)]
        raise AssistError(WHICH_GYM, candidates=names) from err
    try:
        result = await client.async_set_gym(profile["id"], gym["id"])
    except OpenGymError as err:
        raise _write_error(err, "gym") from err
    return {"profile_name": _name(profile)} | {
        key: result.get(key) for key in ("changed", "active_gym", "equip_filter_on")
    }


# name, description, parameter builder (schema module -> dict), body, read-only
_TOOLS: list[tuple[str, str, Callable[[Any], dict], Callable, bool]] = [
    (
        "get_training_summary",
        "Get this person's openGym summary: today's routine or rest day, the last workout, "
        "workouts this week and in the last 7 days, and the latest body weight.",
        lambda s: {},
        _summary,
        True,
    ),
    (
        "log_body_weight",
        "Log a body-weight weigh-in to this person's openGym.",
        lambda s: {
            s.Required("weight", description="The weight, a positive number"): s.All(
                s.Coerce(float), s.Range(min=0, min_included=False)
            ),
            s.Required("unit", description="kg or lb, as the person said it"): s.In(
                [UNIT_KG, UNIT_LB]
            ),
            s.Optional("date", description="YYYY-MM-DD; leave out for today"): str,
        },
        _log_weight,
        False,
    ),
    (
        "list_gyms",
        "List this person's openGym gyms and which one is active.",
        lambda s: {},
        _list_gyms,
        True,
    ),
    (
        "set_active_gym",
        "Switch this person's active openGym gym, by its name or id.",
        lambda s: {s.Required("gym", description="The gym's name or id"): str},
        _set_gym,
        False,
    ),
]


if SUPPORTED:

    class OpenGymTool(ha_llm.Tool):
        """One openGym tool, bound to one API instance's identity rule."""

        integration = DOMAIN

        def __init__(
            self,
            name: str,
            description: str,
            params: Callable[[Any], dict],
            body: Callable,
            read_only: bool,
            *,
            shared: bool,
            asks_name: bool,
        ) -> None:
            schemas = _schemas()
            # What the tool body may read: never a profile, in either API.
            self._validate = schemas.Schema(params(schemas))
            fields = params(schemas)
            if asks_name:
                fields[
                    schemas.Optional(
                        ATTR_PROFILE,
                        description=(
                            "The name of the person this is for, as they told you; leave out "
                            "only if they did not say"
                        ),
                    )
                ] = str
                fields[
                    schemas.Optional(
                        ATTR_PIN,
                        description="Their openGym PIN, only once a tool has asked for it",
                    )
                ] = str
            self.name = name
            self.description = description
            self.parameters = schemas.Schema(fields)
            self._body = body
            self._shared = shared
            self._read_only = read_only
            if annotations := getattr(ha_llm, "ToolAnnotations", None):
                self.annotations = annotations(
                    read_only=read_only,
                    destructive=False,
                    idempotent=read_only or name == "set_active_gym",
                    open_world=False,
                )

        async def async_call(self, hass: HomeAssistant, tool_input: Any, llm_context: Any) -> Any:
            try:
                return _result(await self._run(hass, dict(tool_input.tool_args or {}), llm_context))
            except AssistError as err:
                return _result(err.data, error=True)

        async def _run(self, hass: HomeAssistant, args: dict[str, Any], llm_context: Any):
            user_id = await person_user_id(hass, llm_context, shared=self._shared)
            # Read only on a shared device with nobody signed in; otherwise
            # dropped unread, so a model can never point a tool elsewhere.
            spoken = args.pop(ATTR_PROFILE, None)
            pin = args.pop(ATTR_PIN, None)
            device_id = device_id_of(llm_context)
            if not self._shared or user_id is not None:
                spoken = pin = device_id = None
            if user_id is None and not self._shared:
                raise AssistError(NO_SPEAKER)
            # Tool arguments reach us unvalidated: a name or PIN that is not
            # text would otherwise fail the whole conversation turn.
            if any(v is not None and not isinstance(v, str) for v in (spoken, pin)):
                raise AssistError(BAD_ARGS)
            try:
                args = self._validate(args)
            except _invalid_types() as err:
                raise AssistError(BAD_ARGS) from err
            entry, client = _client(hass)
            profile, how = await identify(
                hass,
                entry,
                client,
                user_id,
                shared=self._shared,
                spoken=spoken,
                pin=pin,
                device_id=device_id,
            )
            if how in (BY_TRAINING, BY_ONLY_ALLOWED) and not self._read_only:
                # Context guessed who this is for: a write waits until the call names them.
                raise _confirm_first(_name(profile), how, self.name, args)
            result = await self._body(hass, entry, client, profile, args)
            return result if how is None else result | {"resolved_by": how}

    class OpenGymAPI(ha_llm.API):
        """The per-person API; ``SHARED`` picks the shared-device rule."""

        SHARED = False

        async def async_get_api_instance(self, llm_context: Any) -> Any:
            try:
                signed_in = (
                    await person_user_id(self.hass, llm_context, shared=self.SHARED) is not None
                )
            except AssistError:
                signed_in = False  # the tools refuse on their own
            bound = False
            if self.SHARED and not signed_in and (device_id := device_id_of(llm_context)):
                try:
                    entry, _ = _client(self.hass)
                except AssistError:
                    pass  # the tools refuse on their own
                else:
                    bound = device_id in _shared_options(entry)[1]
            # Only what the prompt and parameters offer; every call re-checks.
            asks_name = self.SHARED and not signed_in and not bound
            if not self.SHARED:
                prompt = PROMPT
            elif signed_in:
                prompt = SHARED_PROMPT_SIGNED_IN
            else:
                prompt = SHARED_PROMPT_BOUND if bound else SHARED_PROMPT
            tools = [
                OpenGymTool(*spec, shared=self.SHARED, asks_name=asks_name) for spec in _TOOLS
            ]
            return ha_llm.APIInstance(
                api=self, api_prompt=prompt, llm_context=llm_context, tools=tools
            )

    class OpenGymSharedAPI(OpenGymAPI):
        SHARED = True


_KEY = f"{DOMAIN}_assist"


def _register(hass: HomeAssistant, api: Any) -> Callable[[], None]:
    """Register ``api``; return what removes it again.

    Home Assistant before 2025 returns None from ``async_register_api`` and
    has no public way to remove an API (2024.11 helpers/llm.py: the APIs live
    in the dict ``_async_get_apis(hass)`` returns, nothing pops them). There
    the undo removes our own object from that dict when it is still there,
    and does nothing if this Home Assistant has no such dict; ``_already_ours``
    then lets the next setup keep the one left registered.
    """
    undo = ha_llm.async_register_api(hass, api)
    if callable(undo):
        return undo
    get_apis = getattr(ha_llm, "_async_get_apis", None)

    @callback
    def unregister() -> None:
        apis = get_apis(hass) if callable(get_apis) else None
        if isinstance(apis, dict) and apis.get(api.id) is api:
            apis.pop(api.id)

    return unregister


def _already_ours(hass: HomeAssistant, api_id: str) -> bool:
    """True when an openGym API with this id is still registered (left by an older setup)."""
    return any(
        a.id == api_id and isinstance(a, OpenGymAPI) for a in ha_llm.async_get_apis(hass)
    )


@callback
def async_setup_assist(hass: HomeAssistant, entry: OpenGymConfigEntry) -> None:
    """Register both APIs with the first loaded entry; drop them with the last."""
    if not SUPPORTED:
        _LOGGER.debug("This Home Assistant has no LLM API helper; openGym tools not offered")
        return
    state = hass.data.setdefault(_KEY, {"entries": set(), "unregister": []})
    if not state["entries"]:
        done: list[Callable[[], None]] = []
        try:
            for api in (
                OpenGymAPI(hass=hass, id=API_ID, name=API_NAME),
                OpenGymSharedAPI(hass=hass, id=SHARED_API_ID, name=SHARED_API_NAME),
            ):
                # The APIs read the entry at call time, so one an older setup
                # could not remove still works and is kept as it is.
                if not _already_ours(hass, api.id):
                    done.append(_register(hass, api))
        except (HomeAssistantError, TypeError) as err:
            for undo in done:
                undo()
            _LOGGER.debug("openGym tools not offered to conversation agents: %r", err)
            return
        state["unregister"] = done
    state["entries"].add(entry.entry_id)

    @callback
    def release() -> None:
        state["entries"].discard(entry.entry_id)
        if not state["entries"]:
            for undo in state["unregister"]:
                undo()
            state["unregister"] = []

    entry.async_on_unload(release)
