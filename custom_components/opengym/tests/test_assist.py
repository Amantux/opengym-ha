"""The conversation-agent tools: who a tool call may act for, in both APIs."""

from __future__ import annotations

import dataclasses
from datetime import timedelta
from typing import Any

import pytest
from homeassistant.core import Context

from custom_components.opengym import assist
from custom_components.opengym.const import (
    CONF_SHARED_DEVICES,
    CONF_SHARED_PINS,
    CONF_SHARED_PROFILES,
)
from custom_components.opengym.tests.common import (
    ALEX,
    BASE,
    NOVA,
    SAM,
    bodyweight_url,
    calls,
    setup_entry,
)

if not assist.SUPPORTED:  # pragma: no cover - depends on the HA under test
    pytest.skip("this Home Assistant has no LLM API helper", allow_module_level=True)

from homeassistant.helpers import llm as ha_llm  # noqa: E402

PROFILES_URL = f"{BASE}/ha/v1/profiles"
HA_ALEX = "ha-user-alex"
HA_SAM = "ha-user-sam"
HA_NOBODY = "ha-user-without-profile"
# Nova was created outside ingress: no HA user. Alex is deliberately not first,
# so "the first profile" is never the right answer by accident.
PROFILES = {
    "profiles": [
        {"id": SAM["id"], "name": "Sam", "admin": False, "ha_user_id": HA_SAM},
        {"id": NOVA["id"], "name": "Nova", "admin": False, "ha_user_id": None},
        {"id": ALEX["id"], "name": "Alex", "admin": True, "ha_user_id": HA_ALEX},
    ]
}


def _context(user_id: str | None, device_id: str | None = None) -> Any:
    """An LLMContext for this HA version (its fields changed over releases)."""
    values = {
        "platform": "test",
        "context": Context(user_id=user_id),
        "user_prompt": "hi",
        "language": "en",
        "assistant": "conversation",
        "device_id": device_id,
    }
    names = {f.name for f in dataclasses.fields(ha_llm.LLMContext)}
    return ha_llm.LLMContext(**{k: v for k, v in values.items() if k in names})


async def _call(
    hass, api_id: str, user_id: str | None, tool: str, device_id: str | None = None, **args: Any
) -> tuple[bool, dict]:
    """Call one tool as HA would; returns (is_error, data)."""
    api = next(a for a in ha_llm.async_get_apis(hass) if a.id == api_id)
    ctx = _context(user_id, device_id)
    instance = await api.async_get_api_instance(ctx)
    [found] = [t for t in instance.tools if t.name == tool]
    result = await found.async_call(hass, ha_llm.ToolInput(tool_name=tool, tool_args=args), ctx)
    if hasattr(result, "data"):
        return result.error, result.data
    return "error" in result, result


@pytest.fixture
async def gym(hass, aioclient_mock):
    aioclient_mock.get(PROFILES_URL, json=PROFILES)
    aioclient_mock.post(
        bodyweight_url(ALEX["id"]),
        json={"entry": {"date": "2026-10-22", "value": 80.2, "unit": "kg"}, "rev": 43},
    )
    aioclient_mock.post(
        bodyweight_url(SAM["id"]),
        json={"entry": {"date": "2026-10-22", "value": 170, "unit": "lb"}, "rev": 8},
    )
    entry = await setup_entry(hass, aioclient_mock)
    aioclient_mock.mock_calls.clear()
    return entry


def _profile_calls(aioclient_mock) -> list:
    """Every call that reads or writes one profile's data (or the summary).

    Not the identity lookups: the profile list, and who is training right now.
    """
    return [
        c
        for c in aioclient_mock.mock_calls
        if not str(c[1]).endswith("/ha/v1/profiles") and "/ha/v1/training" not in str(c[1])
    ]


async def test_registered_with_the_entry_and_dropped_on_unload(hass, gym):
    ids = {a.id for a in ha_llm.async_get_apis(hass)}
    assert {assist.API_ID, assist.SHARED_API_ID} <= ids
    assert await hass.config_entries.async_unload(gym.entry_id)
    ids = {a.id for a in ha_llm.async_get_apis(hass)}
    assert assist.API_ID not in ids and assist.SHARED_API_ID not in ids


def _register_as_2024_11(hass, api) -> None:
    """``async_register_api`` as Home Assistant 2024.11 has it: returns None."""
    apis = ha_llm._async_get_apis(hass)
    if api.id in apis:
        raise ha_llm.HomeAssistantError(f"API {api.id} is already registered")
    apis[api.id] = api


@pytest.mark.parametrize("pop_available", [True, False])
async def test_register_returning_none_unloads_and_sets_up_again(
    hass, aioclient_mock, monkeypatch, pop_available
):
    from homeassistant.config_entries import ConfigEntryState

    monkeypatch.setattr(ha_llm, "async_register_api", _register_as_2024_11)
    if not pop_available:  # no way at all to remove an API: it stays for the process
        original = assist._register
        monkeypatch.setattr(
            assist, "_register", lambda h, api: (original(h, api), lambda: None)[1]
        )
    aioclient_mock.get(PROFILES_URL, json=PROFILES)
    entry = await setup_entry(hass, aioclient_mock)
    for _ in range(2):
        assert entry.state is ConfigEntryState.LOADED
        assert await hass.config_entries.async_unload(entry.entry_id)
        assert entry.state is ConfigEntryState.NOT_LOADED
        ids = {a.id for a in ha_llm.async_get_apis(hass)}
        assert (assist.API_ID in ids) is not pop_available
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()
        ids = {a.id for a in ha_llm.async_get_apis(hass)}
        assert {assist.API_ID, assist.SHARED_API_ID} <= ids
    err, data = await _call(hass, assist.API_ID, HA_ALEX, "get_training_summary")
    assert not err and data["profile_name"] == "Alex"


async def test_per_person_tools_take_no_profile(hass, gym):
    api = next(a for a in ha_llm.async_get_apis(hass) if a.id == assist.API_ID)
    for user_id in (HA_ALEX, None):
        instance = await api.async_get_api_instance(_context(user_id))
        for tool in instance.tools:
            assert assist.ATTR_PROFILE not in {str(k) for k in tool.parameters.schema}


async def test_a_reaches_only_a(hass, gym, aioclient_mock):
    err, data = await _call(hass, assist.API_ID, HA_ALEX, "get_training_summary")
    assert not err and data["profile_name"] == "Alex"
    assert data["today"] == ALEX["today"]
    # Even when the model names someone else, Alex's weigh-in goes to Alex.
    err, data = await _call(
        hass, assist.API_ID, HA_ALEX, "log_body_weight", weight=80.2, unit="kg", profile="Sam"
    )
    assert not err and data["profile_name"] == "Alex"
    assert calls(aioclient_mock, "post", f"/profiles/{ALEX['id']}/")
    assert not calls(aioclient_mock, "post", f"/profiles/{SAM['id']}/")
    assert not calls(aioclient_mock, "get", f"/profiles/{SAM['id']}/")


async def test_no_user_id_refuses_without_a_call(hass, gym, aioclient_mock):
    for tool, args in (
        ("get_training_summary", {}),
        ("log_body_weight", {"weight": 80, "unit": "kg"}),
        ("list_gyms", {}),
        ("set_active_gym", {"gym": "Home"}),
    ):
        err, data = await _call(hass, assist.API_ID, None, tool, **args)
        assert err and data == {"error": assist.NO_SPEAKER}
    assert aioclient_mock.mock_calls == []


@pytest.mark.parametrize("user_id", [HA_NOBODY])
async def test_user_without_profile_refuses(hass, gym, aioclient_mock, user_id):
    err, data = await _call(hass, assist.API_ID, user_id, "log_body_weight", weight=80, unit="kg")
    assert err and data == {"error": assist.NO_PROFILE}
    err, data = await _call(hass, assist.API_ID, user_id, "get_training_summary")
    assert err and data == {"error": assist.NO_PROFILE}
    # Only the identity lookup; nothing about any profile was read or written.
    assert _profile_calls(aioclient_mock) == []


async def test_old_add_on_without_ha_user_id_refuses(hass, gym, aioclient_mock):
    aioclient_mock.clear_requests()
    aioclient_mock.get(
        PROFILES_URL, json={"profiles": [{"id": ALEX["id"], "name": "Alex", "admin": True}]}
    )
    err, data = await _call(hass, assist.API_ID, HA_ALEX, "list_gyms")
    assert err and data == {"error": assist.OLD_ADDON}
    assert _profile_calls(aioclient_mock) == []


async def test_log_weight_writes_to_the_mapped_profile(hass, gym, aioclient_mock):
    err, data = await _call(
        hass, assist.API_ID, HA_SAM, "log_body_weight", weight=170, unit="lb", date="2026-10-20"
    )
    assert not err
    assert data == {
        "profile_name": "Sam",
        "logged": {"date": "2026-10-22", "value": 170, "unit": "lb"},
    }
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])
    assert write[2] == {"weight": 170.0, "unit": "lb", "date": "2026-10-20"}


async def test_bad_arguments_change_nothing(hass, gym, aioclient_mock):
    err, data = await _call(hass, assist.API_ID, HA_ALEX, "log_body_weight", weight=-1, unit="kg")
    assert err and data == {"error": assist.BAD_ARGS}
    err, data = await _call(
        hass, assist.API_ID, HA_ALEX, "log_body_weight", weight=80, unit="kg", date="soon"
    )
    assert err and data == {"error": assist.BAD_DATE}
    assert not calls(aioclient_mock, "post", "/bodyweight")


# --- the shared-device API ---

SATELLITE = "device-kitchen-satellite"


def _share(hass, entry, allowed=(), devices=None, pins=None) -> None:
    """Set the shared-device options as the options flow stores them."""
    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            CONF_SHARED_PROFILES: list(allowed),
            CONF_SHARED_DEVICES: dict(devices or {}),
            CONF_SHARED_PINS: dict(pins or {}),
        },
    )


@pytest.fixture
def everyone(hass, gym):
    """All three profiles allowed by name, no PINs: the rules before the allowlist."""
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"], NOVA["id"]])
    return gym


async def test_shared_tools_ask_for_a_name_only_without_a_user(hass, gym):
    api = next(a for a in ha_llm.async_get_apis(hass) if a.id == assist.SHARED_API_ID)
    anonymous = await api.async_get_api_instance(_context(None))
    signed_in = await api.async_get_api_instance(_context(HA_ALEX))
    for tool in anonymous.tools:
        assert assist.ATTR_PROFILE in {str(k) for k in tool.parameters.schema}
    for tool in signed_in.tools:
        assert assist.ATTR_PROFILE not in {str(k) for k in tool.parameters.schema}
    assert "Who is this for?" in anonymous.api_prompt


async def test_shared_exact_name_acts_for_that_profile(hass, everyone, aioclient_mock):
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=170, unit="lb", profile=" sAm "
    )
    assert not err and data["profile_name"] == "Sam"
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])


@pytest.mark.parametrize("name", [None, "", "Al", "Alexander", "Nobody", "alex smith"])
async def test_shared_unknown_or_missing_name_changes_nothing(hass, everyone, aioclient_mock, name):
    args: dict[str, Any] = {"weight": 80, "unit": "kg"}
    if name is not None:
        args["profile"] = name
    err, data = await _call(hass, assist.SHARED_API_ID, None, "log_body_weight", **args)
    assert err
    assert data == {
        "error": assist.WHO_IS_IT,
        "needs_clarification": True,
        "candidates": ["Alex", "Nova", "Sam"],
    }
    assert _profile_calls(aioclient_mock) == []


async def test_shared_ambiguous_name_changes_nothing(hass, everyone, aioclient_mock):
    aioclient_mock.clear_requests()
    aioclient_mock.get(
        PROFILES_URL,
        json={
            "profiles": [
                {"id": ALEX["id"], "name": "Alex", "admin": True, "ha_user_id": None},
                {"id": SAM["id"], "name": "alex", "admin": False, "ha_user_id": None},
            ]
        },
    )
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary", profile="Alex")
    assert err and data["needs_clarification"] is True
    assert data["candidates"] == ["Alex", "alex"]
    assert _profile_calls(aioclient_mock) == []


async def test_shared_signed_in_user_ignores_the_spoken_name(hass, gym, aioclient_mock):
    # Sam allowed, with a PIN, and this device tied to Sam: none of it applies
    # to a signed-in speaker, who acts as themselves.
    _share(hass, gym, allowed=[SAM["id"]], devices={SATELLITE: SAM["id"]}, pins={SAM["id"]: "1234"})
    err, data = await _call(
        hass,
        assist.SHARED_API_ID,
        HA_ALEX,
        "log_body_weight",
        device_id=SATELLITE,
        weight=80.2,
        unit="kg",
        profile="Sam",
    )
    assert not err and data["profile_name"] == "Alex"
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(ALEX["id"])


async def test_shared_signed_in_user_without_profile_refuses(hass, gym, aioclient_mock):
    err, data = await _call(
        hass, assist.SHARED_API_ID, HA_NOBODY, "get_training_summary", profile="Alex"
    )
    assert err and data == {"error": assist.NO_PROFILE}
    assert _profile_calls(aioclient_mock) == []


# --- odd arguments and gateway statuses ---


@pytest.mark.parametrize("name", [5, ["Alex"], {"name": "Alex"}])
async def test_shared_non_text_name_refuses_without_a_call(hass, gym, aioclient_mock, name):
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary", profile=name)
    assert err and data == {"error": assist.BAD_ARGS}
    assert aioclient_mock.mock_calls == []


@pytest.mark.parametrize("weight", ["inf", 1e309])
async def test_log_weight_not_finite_refuses(hass, gym, aioclient_mock, weight):
    err, data = await _call(hass, assist.API_ID, HA_ALEX, "log_body_weight", weight=weight, unit="kg")
    assert err and data == {"error": assist.BAD_WEIGHT}
    assert not calls(aioclient_mock, "post", "/bodyweight")


@pytest.mark.parametrize(
    ("route", "status", "message"),
    [
        ("bodyweight", 404, assist.PROFILE_GONE),
        ("bodyweight", 409, assist.WEIGH_IN_NOT_SAVED),
        ("gym", 404, assist.GYM_GONE),
        ("gym", 409, assist.GYM_NOT_SET),
        ("gyms", 404, assist.NO_GYMS),
        ("summary", 404, assist.NOT_RESPONDING),
    ],
)
def test_gateway_status_maps_to_the_route_s_meaning(route, status, message):
    from custom_components.opengym.coordinator import OpenGymResponseError

    assert assist._write_error(OpenGymResponseError(status), route).data == {"error": message}


# --- shared devices: allowlist, device binding, PIN ---


async def test_shared_nothing_allowed_refuses_without_a_call(hass, gym, aioclient_mock):
    for tool, args in (
        ("get_training_summary", {}),
        ("log_body_weight", {"weight": 80, "unit": "kg"}),
        ("list_gyms", {}),
        ("set_active_gym", {"gym": "Home"}),
    ):
        err, data = await _call(hass, assist.SHARED_API_ID, None, tool, profile="Alex", **args)
        assert err and data == {"error": assist.NONE_ALLOWED}
    assert aioclient_mock.mock_calls == []


async def test_shared_allowed_profile_by_exact_name_acts(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]])
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=170, unit="lb", profile="Sam"
    )
    assert not err and data["profile_name"] == "Sam"
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])


async def test_shared_not_allowed_name_refused_and_not_named(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]])
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=80, unit="kg", profile="Alex"
    )
    assert err
    assert data == {"error": assist.WHO_IS_IT, "needs_clarification": True, "candidates": ["Sam"]}
    assert "Alex" not in str(data)
    assert _profile_calls(aioclient_mock) == []


async def test_shared_bound_device_acts_for_its_profile_and_ignores_the_name(
    hass, gym, aioclient_mock
):
    # Sam is not on the allowlist and has a PIN; the binding alone decides.
    _share(hass, gym, allowed=[ALEX["id"]], devices={SATELLITE: SAM["id"]}, pins={SAM["id"]: "1234"})
    err, data = await _call(
        hass,
        assist.SHARED_API_ID,
        None,
        "log_body_weight",
        device_id=SATELLITE,
        weight=170,
        unit="lb",
        profile="Alex",
    )
    assert not err and data["profile_name"] == "Sam"
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])


async def test_shared_bound_device_asks_no_name(hass, gym):
    _share(hass, gym, devices={SATELLITE: SAM["id"]})
    api = next(a for a in ha_llm.async_get_apis(hass) if a.id == assist.SHARED_API_ID)
    instance = await api.async_get_api_instance(_context(None, SATELLITE))
    assert instance.api_prompt == assist.SHARED_PROMPT_BOUND
    for tool in instance.tools:
        keys = {str(k) for k in tool.parameters.schema}
        assert assist.ATTR_PROFILE not in keys and assist.ATTR_PIN not in keys


async def test_shared_device_bound_to_a_gone_profile_refuses(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"]], devices={SATELLITE: "goneId0000000009"})
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "get_training_summary", device_id=SATELLITE, profile="Alex"
    )
    assert err and data == {"error": assist.BOUND_GONE}
    assert _profile_calls(aioclient_mock) == []


@pytest.mark.parametrize("pin", [None, "", "4321", "12345"])
async def test_shared_pin_missing_or_wrong_refuses(hass, gym, aioclient_mock, pin):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})
    args: dict[str, Any] = {"profile": "Sam"}
    if pin is not None:
        args["pin"] = pin
    for tool, extra in (("get_training_summary", {}), ("log_body_weight", {"weight": 1, "unit": "lb"})):
        err, data = await _call(hass, assist.SHARED_API_ID, None, tool, **args, **extra)
        assert err
        assert data == {"error": assist.PIN_NEEDED if not pin else assist.WRONG_PIN}
        assert "1234" not in str(data) and (not pin or pin not in str(data))
    assert _profile_calls(aioclient_mock) == []


async def test_shared_right_pin_acts(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "0123"})
    err, data = await _call(
        hass,
        assist.SHARED_API_ID,
        None,
        "log_body_weight",
        weight=170,
        unit="lb",
        profile="Sam",
        pin=" 0123 ",
    )
    assert not err and data["profile_name"] == "Sam"
    assert "0123" not in str(data)
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])


async def test_shared_non_text_pin_refuses(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})
    err, data = await _call(hass, assist.SHARED_API_ID, None, "list_gyms", profile="Sam", pin=1234)
    assert err and data == {"error": assist.BAD_ARGS}
    assert aioclient_mock.mock_calls == []


async def test_shared_five_wrong_pins_lock_out_even_the_right_one(
    hass, gym, aioclient_mock, freezer
):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})

    async def attempt(pin: str, device: str | None = None) -> dict:
        return (
            await _call(
                hass,
                assist.SHARED_API_ID,
                None,
                "get_training_summary",
                device_id=device,
                profile="Sam",
                pin=pin,
            )
        )[1]

    for n in range(assist.PIN_ATTEMPTS - 1):
        # Spread over devices: the count is per profile, not per device.
        assert await attempt("0000", device=f"device-{n}") == {"error": assist.WRONG_PIN}
    assert await attempt("0000") == {"error": assist.PIN_LOCKED}
    assert await attempt("1234") == {"error": assist.PIN_LOCKED}
    assert _profile_calls(aioclient_mock) == []

    freezer.tick(assist.PIN_LOCKOUT)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary", profile="Sam", pin="1234")
    assert not err and data["profile_name"] == "Sam"


async def test_shared_right_pin_resets_the_count(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})
    for _ in range(2):
        for _ in range(assist.PIN_ATTEMPTS - 1):
            await _call(hass, assist.SHARED_API_ID, None, "list_gyms", profile="Sam", pin="9")
        err, data = await _call(
            hass, assist.SHARED_API_ID, None, "get_training_summary", profile="Sam", pin="1234"
        )
        assert not err, data


async def test_shared_right_pin_for_one_profile_keeps_anothers_count(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"], ALEX["id"]], pins={SAM["id"]: "1234", ALEX["id"]: "5678"})
    for _ in range(assist.PIN_ATTEMPTS - 1):
        await _call(hass, assist.SHARED_API_ID, None, "list_gyms", profile="Sam", pin="9")
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "get_training_summary", profile="Alex", pin="5678"
    )
    assert not err, data
    # Alex's right PIN did not reset Sam's four failures: the fifth locks Sam out.
    err, data = await _call(hass, assist.SHARED_API_ID, None, "list_gyms", profile="Sam", pin="9")
    assert err and data == {"error": assist.PIN_LOCKED}


async def test_shared_pin_lockout_lasts_exactly_10_minutes(hass, gym, aioclient_mock, freezer):
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})
    for _ in range(5):
        await _call(hass, assist.SHARED_API_ID, None, "list_gyms", profile="Sam", pin="9")

    async def right_pin() -> dict:
        return (
            await _call(
                hass, assist.SHARED_API_ID, None, "get_training_summary", profile="Sam", pin="1234"
            )
        )[1]

    freezer.tick(timedelta(minutes=9, seconds=59))
    assert await right_pin() == {"error": assist.PIN_LOCKED}
    freezer.tick(timedelta(seconds=1))
    assert (await right_pin())["profile_name"] == "Sam"


async def test_shared_system_user_gets_its_own_refusal(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]])
    cloud = await hass.auth.async_create_system_user("Home Assistant Cloud")
    err, data = await _call(hass, assist.SHARED_API_ID, cloud.id, "get_training_summary", profile="Sam")
    assert err and data == {"error": assist.SYSTEM_USER}
    assert aioclient_mock.mock_calls == []


async def test_shared_voip_system_user_on_a_tied_phone_acts_for_its_profile(
    hass, gym, aioclient_mock
):
    # A VoIP phone runs the pipeline as the system "Voice over IP" user.
    voip = await hass.auth.async_create_system_user("Voice over IP")
    _share(hass, gym, devices={SATELLITE: SAM["id"]})
    err, data = await _call(
        hass, assist.SHARED_API_ID, voip.id, "log_body_weight", device_id=SATELLITE, weight=170, unit="lb"
    )
    assert not err and data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_DEVICE
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])
    api = next(a for a in ha_llm.async_get_apis(hass) if a.id == assist.SHARED_API_ID)
    instance = await api.async_get_api_instance(_context(voip.id, SATELLITE))
    assert instance.api_prompt == assist.SHARED_PROMPT_BOUND


async def test_shared_system_user_never_resolves_through_ha_user_id(hass, gym, aioclient_mock):
    voip = await hass.auth.async_create_system_user("Voice over IP")
    aioclient_mock.clear_requests()
    aioclient_mock.get(
        PROFILES_URL,
        json={
            "profiles": [
                {"id": SAM["id"], "name": "Sam", "admin": False, "ha_user_id": None},
                {"id": ALEX["id"], "name": "Alex", "admin": True, "ha_user_id": voip.id},
            ]
        },
    )
    aioclient_mock.post(bodyweight_url(SAM["id"]), json={"entry": {}, "rev": 1})
    aioclient_mock.post(bodyweight_url(ALEX["id"]), json={"entry": {}, "rev": 1})
    # Tied to Sam: Sam, never the profile whose ha_user_id is the system user.
    _share(hass, gym, devices={SATELLITE: SAM["id"]})
    err, data = await _call(
        hass, assist.SHARED_API_ID, voip.id, "log_body_weight", device_id=SATELLITE, weight=1, unit="kg"
    )
    assert not err and data["profile_name"] == "Sam"
    # Not tied and nobody allowed: refused, not Alex.
    _share(hass, gym)
    err, data = await _call(
        hass, assist.SHARED_API_ID, voip.id, "log_body_weight", device_id="other-phone", weight=1, unit="kg"
    )
    assert err and data == {"error": assist.NONE_ALLOWED}
    assert not calls(aioclient_mock, "post", f"/profiles/{ALEX['id']}/")


async def test_shared_system_user_on_an_untied_phone_follows_the_allowlist_and_pin(
    hass, gym, aioclient_mock
):
    voip = await hass.auth.async_create_system_user("Voice over IP")
    _share(hass, gym, allowed=[SAM["id"]], pins={SAM["id"]: "1234"})
    err, data = await _call(
        hass, assist.SHARED_API_ID, voip.id, "get_training_summary", device_id=SATELLITE, profile="Sam"
    )
    assert err and data == {"error": assist.PIN_NEEDED}
    err, data = await _call(
        hass,
        assist.SHARED_API_ID,
        voip.id,
        "get_training_summary",
        device_id=SATELLITE,
        profile="Sam",
        pin="1234",
    )
    assert not err and data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_NAME


async def test_per_person_system_user_still_refuses(hass, gym, aioclient_mock):
    voip = await hass.auth.async_create_system_user("Voice over IP")
    _share(hass, gym, devices={SATELLITE: SAM["id"]})
    err, data = await _call(
        hass, assist.API_ID, voip.id, "get_training_summary", device_id=SATELLITE
    )
    assert err and data == {"error": assist.NO_PROFILE}


# --- shared devices: context stands in for a name that was not said ---

TRAINING_URL = f"{BASE}/ha/v1/training"


def _training(aioclient_mock, *active: dict, **extra: Any) -> None:
    """Serve GET /ha/v1/training with `active` profiles training, everyone else not."""
    profiles = {
        p["id"]: {"active": p in active, "started_at": "2026-10-22T09:40:00.000Z" if p in active else None}
        for p in (ALEX, SAM, NOVA)
    }
    aioclient_mock.get(TRAINING_URL, json={"cursor": "0123456789abcdef", "profiles": profiles}, **extra)


async def test_shared_no_name_reads_for_the_one_allowed_profile_training(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]])
    _training(aioclient_mock, SAM)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary")
    assert not err
    assert data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_TRAINING
    # Asked live, without a cursor (answered at once, never the long poll).
    [asked] = calls(aioclient_mock, "get", "/ha/v1/training")
    assert "since" not in str(asked[1])


async def test_shared_weigh_in_for_whoever_is_training_asks_first_then_writes_when_named(
    hass, gym, aioclient_mock
):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]])
    _training(aioclient_mock, SAM)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "log_body_weight", weight=170, unit="lb")
    assert err
    assert data == {
        "error": "Nothing was done yet: this would log 170 lb for Sam, who is working out. "
        "Confirm with them, then call again with profile: Sam.",
        "needs_confirmation": True,
        "profile_name": "Sam",
        "resolved_by": assist.BY_TRAINING,
    }
    assert not calls(aioclient_mock, "post", "/bodyweight")
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=170, unit="lb", profile="Sam"
    )
    assert not err and data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_NAME
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(SAM["id"])


async def test_shared_gym_switch_for_the_only_allowed_profile_asks_first(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[NOVA["id"]])
    _training(aioclient_mock)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "set_active_gym", gym="Home")
    assert err
    assert data == {
        "error": "Nothing was done yet: this would switch Nova's active gym to Home. "
        "Confirm with them, then call again with profile: Nova.",
        "needs_confirmation": True,
        "profile_name": "Nova",
        "resolved_by": assist.BY_ONLY_ALLOWED,
    }
    assert _profile_calls(aioclient_mock) == []


async def test_shared_weigh_in_for_the_only_allowed_profile_names_the_date(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[SAM["id"]])
    _training(aioclient_mock)
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=80.2, unit="kg", date="2026-10-20"
    )
    assert err and data["needs_confirmation"] is True
    assert data["error"].startswith("Nothing was done yet: this would log 80.2 kg on 2026-10-20 for Sam.")
    assert _profile_calls(aioclient_mock) == []


async def test_shared_said_name_wins_over_who_is_training(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]])
    _training(aioclient_mock, SAM)
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "log_body_weight", weight=80, unit="kg", profile="Alex"
    )
    assert not err
    assert data["profile_name"] == "Alex" and data["resolved_by"] == assist.BY_NAME
    [write] = calls(aioclient_mock, "post", "/bodyweight")
    assert str(write[1]) == bodyweight_url(ALEX["id"])


async def test_shared_two_allowed_training_asks_without_a_write(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"], NOVA["id"]])
    _training(aioclient_mock, SAM, ALEX)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "log_body_weight", weight=80, unit="kg")
    assert err
    assert data == {
        "error": assist.WHO_OF_TRAINING,
        "needs_clarification": True,
        "candidates": ["Alex", "Sam", "Nova"],
        "training": ["Alex", "Sam"],
    }
    assert _profile_calls(aioclient_mock) == []


async def test_shared_not_allowed_profile_training_never_chosen_nor_named(hass, gym, aioclient_mock):
    # Alex trains but is not allowed; Sam and Nova are allowed and not training.
    _share(hass, gym, allowed=[SAM["id"], NOVA["id"]])
    _training(aioclient_mock, ALEX)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "log_body_weight", weight=80, unit="kg")
    assert err
    assert data == {
        "error": assist.WHO_IS_IT,
        "needs_clarification": True,
        "candidates": ["Nova", "Sam"],
    }
    assert "Alex" not in str(data)
    assert _profile_calls(aioclient_mock) == []


async def test_shared_training_profile_with_pin_still_needs_it(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]], pins={SAM["id"]: "1234"})
    _training(aioclient_mock, SAM)
    for tool, extra in (("get_training_summary", {}), ("log_body_weight", {"weight": 1, "unit": "lb"})):
        err, data = await _call(hass, assist.SHARED_API_ID, None, tool, **extra)
        assert err and data["profile_name"] == "Sam"
        assert "Sam is working out" in data["error"] and "PIN" in data["error"]
        assert "1234" not in str(data)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary", pin="9999")
    assert err and data == {"error": assist.WRONG_PIN}
    assert _profile_calls(aioclient_mock) == []
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary", pin="1234")
    assert not err and data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_TRAINING


@pytest.mark.parametrize("failure", [{"status": 404}, {"status": 502}, {"exc": TimeoutError()}])
async def test_shared_training_lookup_failing_counts_as_nobody_training(
    hass, gym, aioclient_mock, failure
):
    aioclient_mock.get(TRAINING_URL, **failure)
    _share(hass, gym, allowed=[SAM["id"]])
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary")
    assert not err
    assert data["profile_name"] == "Sam" and data["resolved_by"] == assist.BY_ONLY_ALLOWED

    _share(hass, gym, allowed=[SAM["id"], ALEX["id"]])
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary")
    assert err and data == {
        "error": assist.WHO_IS_IT,
        "needs_clarification": True,
        "candidates": ["Alex", "Sam"],
    }


async def test_shared_only_allowed_profile_nobody_training_acts(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[NOVA["id"]])
    _training(aioclient_mock)
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary")
    assert not err
    assert data["profile_name"] == "Nova" and data["resolved_by"] == assist.BY_ONLY_ALLOWED


@pytest.mark.parametrize("active", [1, "true", "yes", None])
async def test_shared_training_counts_only_active_true(hass, gym, aioclient_mock, active):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]])
    aioclient_mock.get(
        TRAINING_URL,
        json={"cursor": "0123456789abcdef", "profiles": {SAM["id"]: {"active": active}}},
    )
    err, data = await _call(hass, assist.SHARED_API_ID, None, "get_training_summary")
    assert err and data["error"] == assist.WHO_IS_IT


async def test_shared_bound_device_and_signed_in_user_ignore_training(hass, gym, aioclient_mock):
    _share(hass, gym, allowed=[ALEX["id"], SAM["id"]], devices={SATELLITE: NOVA["id"]})
    _training(aioclient_mock, SAM)
    err, data = await _call(
        hass, assist.SHARED_API_ID, None, "get_training_summary", device_id=SATELLITE
    )
    assert not err
    assert data["profile_name"] == "Nova" and data["resolved_by"] == assist.BY_DEVICE
    err, data = await _call(hass, assist.SHARED_API_ID, HA_ALEX, "get_training_summary")
    assert not err and data["profile_name"] == "Alex" and "resolved_by" not in data
    assert not calls(aioclient_mock, "get", "/ha/v1/training")
