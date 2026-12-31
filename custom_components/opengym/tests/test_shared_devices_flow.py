"""The options flow's "Shared voice devices" steps (read by assist.py at call time)."""

from __future__ import annotations

import re

import pytest
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import device_registry as dr

from custom_components.opengym.const import (
    CONF_SHARED_DEVICES,
    CONF_SHARED_PINS,
    CONF_SHARED_PROFILES,
)
from custom_components.opengym.tests.common import ALEX, NOVA, SAM, setup_entry

SATELLITE = "device-kitchen-satellite"


async def _open(hass, entry, step: str):
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.MENU
    assert "shared_devices" in result["menu_options"]
    result = await hass.config_entries.options.async_configure(
        result["flow_id"], {"next_step_id": "shared_devices"}
    )
    assert result["type"] is FlowResultType.MENU
    return await hass.config_entries.options.async_configure(
        result["flow_id"], {"next_step_id": step}
    )


async def _submit(hass, entry, step: str, data: dict):
    result = await _open(hass, entry, step)
    assert result["type"] is FlowResultType.FORM, result
    return await hass.config_entries.options.async_configure(result["flow_id"], data)


@pytest.fixture
async def entry(hass, aioclient_mock):
    return await setup_entry(hass, aioclient_mock)  # Alex, Sam and Nova


async def test_allow_profiles_stores_ids(hass, entry):
    result = await _submit(hass, entry, "shared_profiles", {"profiles": [SAM["id"]]})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_SHARED_PROFILES] == [SAM["id"]]


async def test_bind_and_unbind_a_device(hass, entry):
    result = await _submit(
        hass, entry, "shared_bind", {"device": SATELLITE, "profile": NOVA["id"]}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_SHARED_DEVICES] == {SATELLITE: NOVA["id"]}

    result = await _submit(hass, entry, "shared_bind", {"device": SATELLITE})
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "bind_incomplete"}

    result = await _submit(hass, entry, "shared_bind", {"unbind": [SATELLITE]})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_SHARED_DEVICES] == {}


async def test_bind_lists_the_device_by_name(hass, entry):
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=entry.entry_id, identifiers={("test", "kitchen")}, name="Kitchen voice"
    )
    hass.config_entries.async_update_entry(
        entry, options={CONF_SHARED_DEVICES: {device.id: SAM["id"]}}
    )
    result = await _open(hass, entry, "shared_bind")
    schema = result["data_schema"].schema
    [unbind] = [v for k, v in schema.items() if str(k) == "unbind"]
    assert unbind.config["options"] == [{"value": device.id, "label": "Kitchen voice: Sam"}]


async def test_pin_needs_an_allowed_profile(hass, entry):
    result = await _open(hass, entry, "shared_pin")
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "no_shared_profiles"


async def test_pin_set_keep_and_clear(hass, entry):
    hass.config_entries.async_update_entry(entry, options={CONF_SHARED_PROFILES: [ALEX["id"]]})

    def form(result) -> str:
        """What the form itself carries: the schema, not the flow's random id.

        A selector's repr ends in its memory address, and an address's hex
        digits can spell the PIN under test ("123" landed inside one); the
        address is repr noise, not form content, so it is stripped before
        the substring checks below.
        """
        return re.sub(r"0x[0-9a-f]+", "", str(result["data_schema"]))

    for bad in ("123", "123456789", "12a4", "١٢٣٤"):
        result = await _submit(hass, entry, "shared_pin", {"profile": ALEX["id"], "pin": bad})
        assert result["type"] is FlowResultType.FORM
        assert result["errors"] == {"pin": "invalid_pin"}
        assert bad not in form(result)

    result = await _submit(hass, entry, "shared_pin", {"profile": ALEX["id"], "pin": "0042"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert entry.options[CONF_SHARED_PINS] == {ALEX["id"]: "0042"}
    # The form never carries the stored PIN back.
    result = await _open(hass, entry, "shared_pin")
    assert "0042" not in form(result)

    # Blank keeps it; the switch clears it; both at once is refused.
    await _submit(hass, entry, "shared_pin", {"profile": ALEX["id"], "pin": ""})
    assert entry.options[CONF_SHARED_PINS] == {ALEX["id"]: "0042"}
    result = await _submit(
        hass, entry, "shared_pin", {"profile": ALEX["id"], "pin": "1111", "clear_pin": True}
    )
    assert result["errors"] == {"base": "pin_and_clear"}
    await _submit(hass, entry, "shared_pin", {"profile": ALEX["id"], "clear_pin": True})
    assert entry.options[CONF_SHARED_PINS] == {}
    # The other options were kept throughout.
    assert entry.options[CONF_SHARED_PROFILES] == [ALEX["id"]]
