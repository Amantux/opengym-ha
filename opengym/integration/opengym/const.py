"""Constants for the openGym integration (wire names follow docs/contract.md §7/§9)."""

from __future__ import annotations

from datetime import timedelta

DOMAIN = "opengym"

CONF_HOST = "host"
CONF_PORT = "port"
CONF_TOKEN = "token"
# Add-on entries only: the Supervisor slug of the add-on whose discovery created
# the entry. Later discoveries from any other add-on are refused.
CONF_ADDON_SLUG = "addon_slug"
# Entry options: profile id -> the entity ids whose readings go with that
# profile's Coach requests (coach_llm.py). Empty unless the user picks some.
CONF_COACH_CONTEXT = "coach_context"
# Entry option: the AI Task entity the Coach asks when the first one gives no
# answer (coach_llm.py). Unset unless the user picks one.
CONF_COACH_BACKUP = "coach_backup"
# Entry options for the shared-device assistant API (assist.py), all keyed by
# profile id and empty unless the owner sets them: the profiles a shared device
# may act for by name, voice device id -> the one profile that device acts for,
# and profile id -> that profile's optional PIN (4 to 8 digits).
CONF_SHARED_PROFILES = "shared_profiles"
CONF_SHARED_DEVICES = "shared_devices"
CONF_SHARED_PINS = "shared_pins"
# Entry options for the inventory model (inventory.py, docs/contract.md §9): the
# location rows, the equipment rows, and the one current location — kept in the
# options alone, written through set_location (location.py).
CONF_LOCATIONS = "locations"
CONF_EQUIPMENT = "equipment"
CONF_CURRENT_LOCATION = "current_location"


# The add-on's gateway port: ingress port and the integration's direct port.
DEFAULT_PORT = 8099
# Hassio-discovered entries share one fixed unique id, so a re-fired discovery
# (every add-on boot) updates the entry instead of offering a second one.
ADDON_UNIQUE_ID = "opengym_addon"

SCAN_INTERVAL = timedelta(seconds=60)

PATH_SUMMARY = "/ha/v1/summary"
PATH_PROFILES = "/ha/v1/profiles"
PATH_BODYWEIGHT = "/ha/v1/profiles/{profile_id}/bodyweight"
PATH_GYMS = "/ha/v1/profiles/{profile_id}/gyms"
PATH_GYM = "/ha/v1/profiles/{profile_id}/gym"
PATH_LLM_POLL = "/ha/v1/llm/poll"
PATH_LLM_RESULT = "/ha/v1/llm/result"
PATH_CALENDAR = "/ha/v1/calendar"
PATH_TRAINING = "/ha/v1/training"
# The exercise catalogue: fetched on demand rather than polled, and failing loudly
# while the pinned api serves no such route (docs/contract.md §7).
PATH_EXERCISES = "/ha/v1/exercises"

EVENT_WORKOUT_COMPLETED = "opengym_workout_completed"
EVENT_PERSONAL_RECORD = "opengym_personal_record"
EVENT_LOCATION_ENTERED = "opengym_location_entered"

SERVICE_LOG_BODY_WEIGHT = "log_body_weight"
SERVICE_GET_SUMMARY = "get_summary"
SERVICE_GET_GYMS = "get_gyms"
SERVICE_SET_GYM = "set_gym"
SERVICE_SET_INVENTORY = "set_inventory"
SERVICE_LIST_EXERCISES = "list_exercises"
SERVICE_SET_LOCATION = "set_location"

ATTR_PROFILE = "profile"
ATTR_WEIGHT = "weight"
ATTR_UNIT = "unit"
ATTR_DATE = "date"
ATTR_CONFIG_ENTRY_ID = "config_entry_id"
ATTR_GYM = "gym"
ATTR_LOCATION = "location"

UNIT_KG = "kg"
UNIT_LB = "lb"
