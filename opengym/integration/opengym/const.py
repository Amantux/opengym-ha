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
# Inventory lives in the config entry options (docs/contract.md §9.1), never in
# entry.data: `locations` and `equipment` are lists of the rows inventory.py
# normalizes.
CONF_LOCATIONS = "locations"
CONF_EQUIPMENT = "equipment"

# Closed sets a row's kind / load_scheme / unit must belong to (contract §9.1).
EQUIPMENT_KINDS = frozenset({"machine", "cable", "freeweight", "bodyweight", "cardio"})
LOAD_SCHEMES = frozenset({"selectorized", "plate_loaded", "freeweight", "bodyweight"})

# The add-on's gateway port: ingress port and the integration's direct port.
DEFAULT_PORT = 8099
# Hassio-discovered entries share one fixed unique id, so a re-fired discovery
# (every add-on boot) updates the entry instead of offering a second one.
ADDON_UNIQUE_ID = "opengym_addon"

SCAN_INTERVAL = timedelta(seconds=60)

PATH_SUMMARY = "/ha/v1/summary"
PATH_BODYWEIGHT = "/ha/v1/profiles/{profile_id}/bodyweight"
PATH_EXERCISES = "/ha/v1/exercises"

EVENT_WORKOUT_COMPLETED = "opengym_workout_completed"

SERVICE_LOG_BODY_WEIGHT = "log_body_weight"
SERVICE_GET_SUMMARY = "get_summary"
SERVICE_SET_INVENTORY = "set_inventory"
SERVICE_LIST_EXERCISES = "list_exercises"
SERVICE_SET_LOCATION = "set_location"

ATTR_PROFILE = "profile"
ATTR_LOCATION = "location"
ATTR_WEIGHT = "weight"
ATTR_UNIT = "unit"
ATTR_DATE = "date"
ATTR_CONFIG_ENTRY_ID = "config_entry_id"

UNIT_KG = "kg"
UNIT_LB = "lb"
UNITS = frozenset({UNIT_KG, UNIT_LB})
