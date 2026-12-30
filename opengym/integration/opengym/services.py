"""opengym.log_body_weight, get_summary, get_gyms, set_gym, set_inventory,
list_exercises and set_location.

Registered once in async_setup (they outlive any single entry). Every error a
caller sees is one of our translated messages; a gateway response body is
never shown, whatever it says.
"""

from __future__ import annotations

from typing import Any, NoReturn

import voluptuous as vol
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.util import dt as dt_util

from .const import (
    ATTR_CONFIG_ENTRY_ID,
    ATTR_DATE,
    ATTR_GYM,
    ATTR_LOCATION,
    ATTR_PROFILE,
    ATTR_UNIT,
    ATTR_WEIGHT,
    CONF_EQUIPMENT,
    CONF_LOCATIONS,
    DOMAIN,
    SERVICE_GET_GYMS,
    SERVICE_GET_SUMMARY,
    SERVICE_LIST_EXERCISES,
    SERVICE_LOG_BODY_WEIGHT,
    SERVICE_SET_GYM,
    SERVICE_SET_INVENTORY,
    SERVICE_SET_LOCATION,
    UNIT_KG,
    UNIT_LB,
)
from .coordinator import (
    OpenGymAuthError,
    OpenGymConfigEntry,
    OpenGymCoordinator,
    OpenGymError,
    OpenGymResponseError,
)
from .inventory import (
    InventoryError,
    available,
    locations_by_id,
    normalize_equipment,
    normalize_locations,
)
from .location import async_set_current_location

LOG_BODY_WEIGHT_SCHEMA = vol.Schema(
    {
        vol.Required(ATTR_PROFILE): cv.string,
        # Only "a positive number" here; the gateway owns the real limits
        # (≤ 700 kg-equivalent) and answers 400, mapped below.
        vol.Required(ATTR_WEIGHT): vol.All(vol.Coerce(float), vol.Range(min=0, min_included=False)),
        # Required: Home Assistant's unit system says nothing about the unit
        # a scale sensor reports (it never converts weight sensors to lb).
        vol.Required(ATTR_UNIT): vol.In([UNIT_KG, UNIT_LB]),
        vol.Optional(ATTR_DATE): cv.date,
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)
GET_SUMMARY_SCHEMA = vol.Schema(
    {
        vol.Optional(ATTR_PROFILE): cv.string,
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)
GET_GYMS_SCHEMA = GET_SUMMARY_SCHEMA
SET_GYM_SCHEMA = vol.Schema(
    {
        vol.Required(ATTR_GYM): cv.string,
        vol.Optional(ATTR_PROFILE): cv.string,
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)
SET_INVENTORY_SCHEMA = vol.Schema(
    {
        # Both lists are required: the call replaces the stored inventory, so
        # an omitted key would silently clear it.
        vol.Required(CONF_LOCATIONS): vol.All(cv.ensure_list, [dict]),
        vol.Required(CONF_EQUIPMENT): vol.All(cv.ensure_list, [dict]),
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)
LIST_EXERCISES_SCHEMA = vol.Schema(
    {
        # Optional, and explicitly nullable: no location means the whole
        # catalogue, which callers spell as an omitted field or null.
        vol.Optional(ATTR_LOCATION): vol.Any(cv.string, None),
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)
SET_LOCATION_SCHEMA = vol.Schema(
    {
        # null clears the current location; an omitted field is the same.
        vol.Optional(ATTR_LOCATION): vol.Any(cv.string, None),
        vol.Optional(ATTR_CONFIG_ENTRY_ID): cv.string,
    }
)


def _error(
    key: str, cls: type[HomeAssistantError] = HomeAssistantError, **placeholders: str
) -> NoReturn:
    raise cls(
        translation_domain=DOMAIN,
        translation_key=key,
        translation_placeholders=placeholders or None,
    )


def _coordinator(hass: HomeAssistant, call: ServiceCall) -> OpenGymCoordinator:
    """The entry the call targets: the given one, else the only loaded one."""
    if entry_id := call.data.get(ATTR_CONFIG_ENTRY_ID):
        entry: OpenGymConfigEntry | None = hass.config_entries.async_get_entry(entry_id)
        if entry is None or entry.domain != DOMAIN:
            _error("entry_not_found", ServiceValidationError, entry_id=entry_id)
        if entry.state is not ConfigEntryState.LOADED:
            _error("entry_not_loaded", ServiceValidationError)
        return entry.runtime_data
    loaded = [
        entry
        for entry in hass.config_entries.async_entries(DOMAIN)
        if entry.state is ConfigEntryState.LOADED
    ]
    if not loaded:
        _error("entry_not_loaded", ServiceValidationError)
    if len(loaded) > 1:
        _error("entry_required", ServiceValidationError)
    return loaded[0].runtime_data


def _label(row: dict[str, Any]) -> str:
    return f"{row.get('name')} ({row.get('id')})"


def _resolve(
    rows: dict[str, dict[str, Any]],
    ident: str,
    *,
    unknown_key: str,
    ambiguous_key: str,
    noun: str,
) -> dict[str, Any]:
    """Exact id, else a unique case-insensitive name — never a guess."""
    ident = ident.strip()
    if ident in rows:
        return rows[ident]
    wanted = ident.casefold()
    matches = [row for row in rows.values() if str(row.get("name") or "").casefold() == wanted]
    if len(matches) == 1:
        return matches[0]
    if matches:
        _error(
            ambiguous_key,
            ServiceValidationError,
            **{
                noun: ident,
                "candidates": ", ".join(sorted(_label(row) for row in matches)),
            },
        )
    _error(
        unknown_key,
        ServiceValidationError,
        **{
            noun: ident,
            "candidates": ", ".join(sorted(_label(row) for row in rows.values())) or "-",
        },
    )


def resolve_profile(profiles: dict[str, dict[str, Any]], ident: str) -> dict[str, Any]:
    """Exact id, else a unique case-insensitive name — never a guess.

    Two profiles with the same name refuse rather than pick one: logging a
    weigh-in on the wrong person's profile is a silent mistake.
    """
    return _resolve(
        profiles,
        ident,
        unknown_key="unknown_profile",
        ambiguous_key="ambiguous_profile",
        noun="profile",
    )


def resolve_location(locations: dict[str, dict[str, Any]], ident: str) -> dict[str, Any]:
    """Exact id, else a unique case-insensitive name — never a guess.

    Same rule as resolve_profile: two locations whose names differ only by
    case refuse rather than pick one, because the wrong one would filter the
    catalogue against the wrong equipment.
    """
    return _resolve(
        locations,
        ident,
        unknown_key="unknown_location",
        ambiguous_key="ambiguous_location",
        noun="location",
    )


def resolve_gym(gyms: list[dict[str, Any]], ident: str) -> dict[str, Any]:
    """Exact id, else a unique case-insensitive name, as for profiles."""
    ident = ident.strip()
    wanted = ident.casefold()
    matches = [g for g in gyms if g.get("id") == ident] or [
        g for g in gyms if str(g.get("name") or "").casefold() == wanted
    ]
    if len(matches) == 1:
        return matches[0]
    if matches:
        _error(
            "ambiguous_gym",
            ServiceValidationError,
            gym=ident,
            candidates=", ".join(_label(g) for g in matches),
        )
    _error(
        "unknown_gym",
        ServiceValidationError,
        gym=ident,
        candidates=", ".join(str(g.get("name")) for g in gyms) or "-",
    )


def _raise_for_write_error(err: OpenGymError, name: str) -> NoReturn:
    """Map a failed write to our own message (the body is never read)."""
    if isinstance(err, OpenGymAuthError):
        _error("invalid_auth")
    if isinstance(err, OpenGymResponseError):
        if err.status == 400:
            _error("invalid_weigh_in", ServiceValidationError)
        if err.status == 404:
            _error("profile_not_found", ServiceValidationError, profile=name)
        if err.status == 409:
            _error("profile_conflict", profile=name)
        if err.status < 500:
            _error("request_failed", status=str(err.status))
    # 5xx (the gateway's 502 included), timeouts, refused connections.
    _error("not_responding")


async def _async_log_body_weight(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    coordinator = _coordinator(hass, call)
    profile = resolve_profile(coordinator.data, call.data[ATTR_PROFILE])
    name = str(profile.get("name") or profile["id"])
    # Always sent: "today" is Home Assistant's today (dt_util.now() is in the
    # configured time zone), not whatever day it already is on the gateway.
    day = call.data.get(ATTR_DATE) or dt_util.now().date()
    payload = {
        "weight": call.data[ATTR_WEIGHT],
        "unit": call.data[ATTR_UNIT],
        "date": day.isoformat(),
    }
    try:
        result = await coordinator.client.async_log_body_weight(profile["id"], payload)
    except OpenGymError as err:
        _raise_for_write_error(err, name)

    await coordinator.async_request_refresh()
    if not call.return_response:
        return None
    entry = result.get("entry") if isinstance(result.get("entry"), dict) else {}
    return {
        "profile_id": profile["id"],
        "profile_name": name,
        "entry": {key: entry.get(key) for key in ("date", "value", "unit")},
        "rev": result.get("rev"),
    }


async def _async_get_summary(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    coordinator = _coordinator(hass, call)
    if not coordinator.last_update_success:
        # Serving the last good poll as if it were current would hide an outage.
        _error("not_responding")
    profiles = list(coordinator.data.values())
    if ATTR_PROFILE in call.data:
        profiles = [resolve_profile(coordinator.data, call.data[ATTR_PROFILE])]
    return {"profiles": profiles}


async def _async_gyms_of(coordinator: OpenGymCoordinator, profile: dict[str, Any]) -> dict[str, Any]:
    """One profile's gyms, asked for now (they are not part of the poll)."""
    try:
        return await coordinator.client.async_get_gyms(profile["id"])
    except OpenGymError as err:
        _raise_for_write_error(err, str(profile.get("name") or profile["id"]))


async def _async_get_gyms(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    coordinator = _coordinator(hass, call)
    profiles = list(coordinator.data.values())
    if ATTR_PROFILE in call.data:
        profiles = [resolve_profile(coordinator.data, call.data[ATTR_PROFILE])]
    result = []
    for profile in profiles:
        data = await _async_gyms_of(coordinator, profile)
        keys = ("unit", "active_gym_id", "equip_filter_on", "gyms")
        result.append(
            {"profile_id": profile["id"], "profile_name": profile.get("name")}
            | {key: data.get(key) for key in keys}
        )
    return {"profiles": result}


async def _async_set_gym(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    coordinator = _coordinator(hass, call)
    if ATTR_PROFILE in call.data:
        profile = resolve_profile(coordinator.data, call.data[ATTR_PROFILE])
    elif len(coordinator.data) == 1:
        [profile] = coordinator.data.values()
    else:
        _error(
            "profile_required",
            ServiceValidationError,
            candidates=", ".join(sorted(_label(p) for p in coordinator.data.values())) or "-",
        )
    name = str(profile.get("name") or profile["id"])
    gym = resolve_gym((await _async_gyms_of(coordinator, profile))["gyms"], call.data[ATTR_GYM])
    try:
        result = await coordinator.client.async_set_gym(profile["id"], gym["id"])
    except OpenGymError as err:
        if isinstance(err, OpenGymResponseError) and err.status == 409:
            _error("gym_conflict", profile=name)
        _raise_for_write_error(err, name)
    if not call.return_response:
        return None
    return {"profile_id": profile["id"], "profile_name": name} | {
        key: result.get(key) for key in ("changed", "active_gym", "equip_filter_on")
    }


async def _async_set_inventory(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    """Replace both inventory lists in one write (contract §9.1).

    Validated in full before anything is stored, so a refused call leaves the
    entry's options exactly as they were.
    """
    coordinator = _coordinator(hass, call)
    try:
        locations = normalize_locations(call.data[CONF_LOCATIONS])
        equipment = normalize_equipment(
            call.data[CONF_EQUIPMENT], locations_by_id(locations)
        )
    except InventoryError as err:
        raise ServiceValidationError(str(err)) from err
    entry = coordinator.config_entry
    hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            CONF_LOCATIONS: list(locations),
            CONF_EQUIPMENT: list(equipment),
        },
    )
    if not call.return_response:
        return None
    return {"locations": list(locations), "equipment": list(equipment)}


async def _async_list_exercises(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    """The catalogue filtered to a location's equipment (contract §9.1)."""
    coordinator = _coordinator(hass, call)
    entry = coordinator.config_entry
    locations = {row["id"]: row for row in entry.options.get(CONF_LOCATIONS, [])}
    location = call.data.get(ATTR_LOCATION)
    row = None if location is None else resolve_location(locations, location)
    location_id = row["id"] if row else None
    # Recomputed on every call from the stored options and the coordinator's
    # catalogue: no filtered result is kept anywhere.
    exercises = available(
        coordinator.exercises, location_id, entry.options.get(CONF_EQUIPMENT, [])
    )
    return {
        "location_id": location_id,
        "location_name": row.get("name") if row else None,
        "exercises": exercises,
    }


async def _async_set_location(hass: HomeAssistant, call: ServiceCall) -> ServiceResponse:
    """Set or clear the entry's current location (contract §9.2)."""
    coordinator = _coordinator(hass, call)
    entry = coordinator.config_entry
    locations = {row["id"]: row for row in entry.options.get(CONF_LOCATIONS, [])}
    ident = call.data.get(ATTR_LOCATION)
    row = None if ident is None else resolve_location(locations, ident)
    try:
        await async_set_current_location(coordinator, row["id"] if row else None)
    except InventoryError as err:
        # A location removed between resolving and writing: nothing changed.
        raise ServiceValidationError(str(err)) from err
    if not call.return_response:
        return None
    return {
        "location_id": row["id"] if row else None,
        "location_name": row.get("name") if row else None,
        "is_set": row is not None,
    }


@callback
def async_setup_services(hass: HomeAssistant) -> None:
    async def log_body_weight(call: ServiceCall) -> ServiceResponse:
        return await _async_log_body_weight(hass, call)

    async def get_summary(call: ServiceCall) -> ServiceResponse:
        return await _async_get_summary(hass, call)

    async def get_gyms(call: ServiceCall) -> ServiceResponse:
        return await _async_get_gyms(hass, call)

    async def set_gym(call: ServiceCall) -> ServiceResponse:
        return await _async_set_gym(hass, call)

    async def set_inventory(call: ServiceCall) -> ServiceResponse:
        return await _async_set_inventory(hass, call)

    async def list_exercises(call: ServiceCall) -> ServiceResponse:
        return await _async_list_exercises(hass, call)

    async def set_location(call: ServiceCall) -> ServiceResponse:
        return await _async_set_location(hass, call)

    hass.services.async_register(
        DOMAIN,
        SERVICE_LOG_BODY_WEIGHT,
        log_body_weight,
        schema=LOG_BODY_WEIGHT_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_GET_SUMMARY,
        get_summary,
        schema=GET_SUMMARY_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_GET_GYMS,
        get_gyms,
        schema=GET_GYMS_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_GYM,
        set_gym,
        schema=SET_GYM_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_INVENTORY,
        set_inventory,
        schema=SET_INVENTORY_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_LIST_EXERCISES,
        list_exercises,
        schema=LIST_EXERCISES_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_LOCATION,
        set_location,
        schema=SET_LOCATION_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )
