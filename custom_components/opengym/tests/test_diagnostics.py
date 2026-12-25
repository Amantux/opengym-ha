"""Diagnostics: downloadable by the user, so the token and PINs must never be in it."""

from __future__ import annotations

from homeassistant.setup import async_setup_component

from custom_components.opengym.const import (
    CONF_ADDON_SLUG,
    CONF_HOST,
    CONF_PORT,
    CONF_SHARED_PINS,
    CONF_SHARED_PROFILES,
    CONF_TOKEN,
)
from custom_components.opengym.tests.common import (
    ADDON_SLUG,
    ALEX,
    HOST,
    PORT,
    TOKEN,
    setup_entry,
    summary,
)


async def test_diagnostics_redacts_the_token(hass, aioclient_mock, hass_client):
    entry = await setup_entry(hass, aioclient_mock, summary(ALEX))
    hass.config_entries.async_update_entry(
        entry,
        options={CONF_SHARED_PROFILES: [ALEX["id"]], CONF_SHARED_PINS: {ALEX["id"]: "583920"}},
    )
    assert await async_setup_component(hass, "diagnostics", {})
    client = await hass_client()

    response = await client.get(f"/api/diagnostics/config_entry/{entry.entry_id}")
    assert response.status == 200
    body = await response.text()
    data = (await response.json())["data"]

    assert TOKEN not in body
    assert "583920" not in body
    assert data["entry"] == {
        CONF_HOST: HOST,
        CONF_PORT: PORT,
        CONF_TOKEN: "**REDACTED**",
        CONF_ADDON_SLUG: ADDON_SLUG,
    }
    assert data["options"] == {
        CONF_SHARED_PROFILES: [ALEX["id"]],
        CONF_SHARED_PINS: "**REDACTED**",
    }
    assert data["profiles"] == {ALEX["id"]: ALEX}
    assert data["last_update_success"] is True
