"""The wire names in const.py are the integration's contract surface.

contract.md §7/§9 fix the names the gateway serves, the services HA
registers, the event integrations fire, and the keys of a config entry —
they are what users' automations, YAML and the add-on discovery talk
through, so a rename is a breaking change even though every module keeps
importing the constant. The harness-driven modules exercise the names only
through the constants themselves (both sides move together), so nothing
pinned the literal values; this module does, and being pure (no Home
Assistant import) it runs in an environment without the harness — the
bare `pytest` at the repo root, see the root conftest.py.
"""

from __future__ import annotations

from datetime import timedelta

from custom_components.opengym.const import (
    ADDON_UNIQUE_ID,
    ATTR_CONFIG_ENTRY_ID,
    ATTR_DATE,
    ATTR_PROFILE,
    ATTR_UNIT,
    ATTR_WEIGHT,
    CONF_ADDON_SLUG,
    CONF_HOST,
    CONF_PORT,
    CONF_TOKEN,
    DEFAULT_PORT,
    DOMAIN,
    EVENT_WORKOUT_COMPLETED,
    PATH_BODYWEIGHT,
    PATH_SUMMARY,
    SCAN_INTERVAL,
    SERVICE_GET_SUMMARY,
    SERVICE_LOG_BODY_WEIGHT,
    UNIT_KG,
    UNIT_LB,
)


def test_domain_and_config_entry_wire_names():
    # contract §8: discovery advertises {"service": "opengym", ...}.
    assert DOMAIN == "opengym"
    # contract §9: manual entries {"host", "port", "token"}; an add-on
    # (hassio) entry also carries "addon_slug".
    assert (CONF_HOST, CONF_PORT, CONF_TOKEN, CONF_ADDON_SLUG) == (
        "host",
        "port",
        "token",
        "addon_slug",
    )


def test_unique_ids_and_gateway_port():
    # contract §9: the Hassio flow's unique id.
    assert ADDON_UNIQUE_ID == "opengym_addon"
    # contract §1/§8: the add-on's gateway port (GATEWAY_PORT=8099, and the
    # discovery config's "port").
    assert DEFAULT_PORT == 8099


def test_poll_interval_and_api_paths():
    # contract §9: polls GET /ha/v1/summary every 60 s.
    assert SCAN_INTERVAL == timedelta(seconds=60)
    # contract §7: the two integration API paths (/ha/v1/summary and the
    # per-profile body-weight POST).
    assert PATH_SUMMARY == "/ha/v1/summary"
    assert PATH_BODYWEIGHT == "/ha/v1/profiles/{profile_id}/bodyweight"


def test_event_and_service_names():
    # contract §9: the event fired on a new last_workout, and the two
    # services (opengym.log_body_weight, opengym.get_summary).
    assert EVENT_WORKOUT_COMPLETED == "opengym_workout_completed"
    assert (SERVICE_LOG_BODY_WEIGHT, SERVICE_GET_SUMMARY) == ("log_body_weight", "get_summary")


def test_attribute_and_unit_names():
    # contract §7/§9: the service-call attribute keys and the two units
    # log_body_weight accepts (nothing is inferred from HA's unit system).
    assert (ATTR_PROFILE, ATTR_WEIGHT, ATTR_UNIT, ATTR_DATE, ATTR_CONFIG_ENTRY_ID) == (
        "profile",
        "weight",
        "unit",
        "date",
        "config_entry_id",
    )
    assert (UNIT_KG, UNIT_LB) == ("kg", "lb")
