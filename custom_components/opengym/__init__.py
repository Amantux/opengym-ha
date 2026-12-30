"""The openGym integration: sensors, events and services for an openGym add-on."""

from __future__ import annotations

from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType

from .assist import async_setup_assist
from .const import CONF_ADDON_SLUG, CONF_HOST, CONF_PORT, CONF_TOKEN, DOMAIN
from .coordinator import OpenGymClient, OpenGymConfigEntry, OpenGymCoordinator
from .coach_llm import async_serve_coach
from .services import async_setup_services
from .training import async_watch_training
from .zone_watch import async_setup_zone_watch

PLATFORMS = [Platform.BINARY_SENSOR, Platform.CALENDAR, Platform.SELECT, Platform.SENSOR]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    # Services belong to the integration, not to an entry: they stay
    # registered (and answer "not loaded") while entries reload.
    async_setup_services(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: OpenGymConfigEntry) -> bool:
    client = OpenGymClient(
        async_get_clientsession(hass),
        entry.data[CONF_HOST],
        int(entry.data[CONF_PORT]),
        entry.data[CONF_TOKEN],
    )
    coordinator = OpenGymCoordinator(hass, entry, client)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    async_setup_assist(hass, entry)
    # The owner's automations hear zone entries: the watcher only fires
    # opengym_location_entered and writes nothing (zone_watch.py). It goes
    # with the entry: unload runs the teardown.
    entry.async_on_unload(async_setup_zone_watch(hass, entry))
    # "Workout in progress" within seconds; the summary stays the fallback.
    entry.async_create_background_task(
        hass, async_watch_training(hass, entry, client), "opengym_training"
    )
    # Only for the add-on, which has the option: an openGym added by address is
    # not given Home Assistant's AI.
    if CONF_ADDON_SLUG in entry.data:
        entry.async_create_background_task(
            hass, async_serve_coach(hass, entry, client), "opengym_coach"
        )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: OpenGymConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
