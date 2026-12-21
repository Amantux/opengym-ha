"""opengym.get_gyms / opengym.set_gym through real service calls (only HTTP is mocked)."""

from __future__ import annotations

import pytest
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from custom_components.opengym.const import DOMAIN
from custom_components.opengym.tests.common import ALEX, BASE, SAM, calls, setup_entry, summary

HOME = {"id": "eqHome", "name": "Home", "active": True, "equipment": ["dumbbell"]}
BIG = {"id": "eqBig", "name": "Big Gym", "active": False, "equipment": ["barbell"]}
GYMS = {
    "profile_id": ALEX["id"],
    "unit": "kg",
    "active_gym_id": "eqHome",
    "equip_filter_on": True,
    "gyms": [HOME, BIG],
}
SWITCHED = {
    "profile_id": ALEX["id"],
    "changed": True,
    "active_gym": {"id": "eqBig", "name": "Big Gym"},
    "equip_filter_on": True,
    "rev": 43,
}


def gyms_url(profile: dict) -> str:
    return f"{BASE}/ha/v1/profiles/{profile['id']}/gyms"


def gym_url(profile: dict) -> str:
    return f"{BASE}/ha/v1/profiles/{profile['id']}/gym"


async def _call(hass, service, **data):
    return await hass.services.async_call(
        DOMAIN, service, data, blocking=True, return_response=True
    )


def _posted(aioclient_mock) -> list:
    return calls(aioclient_mock, "post", "/gym")


async def test_get_gyms_returns_every_profile_or_one(hass, aioclient_mock):
    await setup_entry(hass, aioclient_mock, summary(ALEX, SAM))
    aioclient_mock.get(gyms_url(ALEX), json=GYMS)
    aioclient_mock.get(gyms_url(SAM), json={**GYMS, "gyms": [], "active_gym_id": None})

    both = await _call(hass, "get_gyms")
    one = await _call(hass, "get_gyms", profile="alex")

    assert [p["profile_name"] for p in both["profiles"]] == ["Alex", "Sam"]
    assert one["profiles"] == [
        {
            "profile_id": ALEX["id"],
            "profile_name": "Alex",
            "unit": "kg",
            "active_gym_id": "eqHome",
            "equip_filter_on": True,
            "gyms": [HOME, BIG],
        }
    ]


async def test_set_gym_resolves_the_name_and_needs_no_profile_when_there_is_one(
    hass, aioclient_mock
):
    await setup_entry(hass, aioclient_mock, summary(ALEX))
    aioclient_mock.get(gyms_url(ALEX), json=GYMS)
    aioclient_mock.post(gym_url(ALEX), json=SWITCHED)

    result = await _call(hass, "set_gym", gym=" big GYM ")

    [(_, _, payload, _)] = _posted(aioclient_mock)
    assert payload == {"gym": "eqBig"}
    assert result == {
        "profile_id": ALEX["id"],
        "profile_name": "Alex",
        "changed": True,
        "active_gym": {"id": "eqBig", "name": "Big Gym"},
        "equip_filter_on": True,
    }


async def test_set_gym_with_several_profiles_needs_one_named(hass, aioclient_mock):
    await setup_entry(hass, aioclient_mock, summary(ALEX, SAM))

    with pytest.raises(ServiceValidationError) as err:
        await _call(hass, "set_gym", gym="Home")

    assert err.value.translation_key == "profile_required"
    assert "Alex" in str(err.value) and "Sam" in str(err.value)
    assert _posted(aioclient_mock) == []


async def test_set_gym_unknown_lists_the_gyms_and_writes_nothing(hass, aioclient_mock):
    await setup_entry(hass, aioclient_mock, summary(ALEX))
    aioclient_mock.get(gyms_url(ALEX), json=GYMS)

    with pytest.raises(ServiceValidationError) as err:
        await _call(hass, "set_gym", gym="Office")

    assert err.value.translation_key == "unknown_gym"
    assert "Home, Big Gym" in str(err.value)
    assert _posted(aioclient_mock) == []


async def test_set_gym_ambiguous_name_refuses(hass, aioclient_mock):
    await setup_entry(hass, aioclient_mock, summary(ALEX))
    aioclient_mock.get(gyms_url(ALEX), json={**GYMS, "gyms": [HOME, {**BIG, "name": "HOME"}]})

    with pytest.raises(ServiceValidationError) as err:
        await _call(hass, "set_gym", gym="home")

    assert err.value.translation_key == "ambiguous_gym"
    assert _posted(aioclient_mock) == []


@pytest.mark.parametrize(
    ("status", "key"),
    [(404, "profile_not_found"), (409, "gym_conflict"), (502, "not_responding")],
)
async def test_set_gym_gateway_errors_are_our_messages(hass, aioclient_mock, status, key):
    await setup_entry(hass, aioclient_mock, summary(ALEX))
    aioclient_mock.get(gyms_url(ALEX), json=GYMS)
    aioclient_mock.post(gym_url(ALEX), status=status, json={"error": "SECRET"})

    with pytest.raises(HomeAssistantError) as err:
        await _call(hass, "set_gym", gym="Big Gym")

    assert err.value.translation_key == key
    assert "SECRET" not in str(err.value)


async def test_get_gyms_from_an_unexpected_answer(hass, aioclient_mock):
    await setup_entry(hass, aioclient_mock, summary(ALEX))
    aioclient_mock.get(gyms_url(ALEX), json={"profiles": []})

    with pytest.raises(HomeAssistantError) as err:
        await _call(hass, "get_gyms")

    assert err.value.translation_key == "not_responding"
