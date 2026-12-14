"""Independent reference cases for geographic distance and DC linear algebra."""
import math
from datetime import datetime

import pytest
from fastapi import HTTPException

from app.admin_network import _in_bounds, haversine_km
from app import flows
from app.flows import _solve


def test_haversine_one_degree_at_equator_matches_reference_distance():
    assert haversine_km(0, 0, 0, 1) == pytest.approx(111.1949266, abs=1e-6)


def test_haversine_is_symmetric_and_zero_for_the_same_point():
    assert haversine_km(42.1, 9.1, 42.1, 9.1) == 0
    assert haversine_km(42.1, 9.1, 42.7, 8.9) == pytest.approx(haversine_km(42.7, 8.9, 42.1, 9.1))


def test_wgs84_position_in_corsica_is_accepted():
    assert _in_bounds(42.1, 9.1) is None


@pytest.mark.parametrize(("lat", "lon"), [(9.1, 42.1), (float("nan"), 9.1), (42.1, float("inf"))])
def test_swapped_or_non_finite_wgs84_coordinates_are_rejected(lat, lon):
    with pytest.raises(HTTPException) as exc:
        _in_bounds(lat, lon)
    assert exc.value.status_code == 400


def test_dc_solver_matches_three_bus_reduced_laplacian_reference():
    # A three-bus chain with unit susceptance on each branch and bus 0 as slack.
    angles = _solve([[2.0, -1.0], [-1.0, 2.0]], [1.0, 0.0])
    assert angles == pytest.approx([2 / 3, 1 / 3], abs=1e-12)
    assert [2 * angles[0] - angles[1], -angles[0] + 2 * angles[1]] == pytest.approx([1.0, 0.0])


def test_dc_solver_is_scale_invariant_for_small_finite_coefficients():
    angles = _solve([[2e-15, -1e-15], [-1e-15, 2e-15]], [1e-15, 0.0])
    assert angles == pytest.approx([2 / 3, 1 / 3], abs=1e-12)


@pytest.mark.parametrize(
    ("matrix", "rhs"),
    [
        ([[1.0, 1.0], [2.0, 2.0]], [1.0, 3.0]),  # inconsistent singular system
        ([[1.0, 1.0], [2.0, 2.0]], [1.0, 2.0]),  # consistent but non-unique system
        ([[0.0, 0.0], [0.0, 0.0]], [0.0, 0.0]),
    ],
)
def test_dc_solver_rejects_singular_systems(matrix, rhs):
    with pytest.raises(ValueError, match="singulière"):
        _solve(matrix, rhs)


def test_dc_solver_rejects_mismatched_dimensions():
    with pytest.raises(ValueError, match="carrée"):
        _solve([[1.0, 0.0]], [1.0])


def test_dc_solver_rejects_non_finite_coefficients():
    with pytest.raises(ValueError, match="non finie"):
        _solve([[math.nan]], [1.0])


def _two_bus_state(source_mw=20.0, line_from="S", line_to="L"):
    return {
        "substations": [
            {"id": "S", "active": True, "is_source": True, "kind": "centrale", "source_mw": source_mw,
             "load_mw": 0.0, "transfo_cap_mw": None},
            {"id": "L", "active": True, "is_source": False, "kind": "poste", "source_mw": 0.0,
             "load_mw": 5.0, "transfo_cap_mw": None},
        ],
        "lines": [{"id": "SL", "status": "en_service", "from_id": line_from, "to_id": line_to,
                   "length_km": 10.0, "reactance_ohm_per_km": 0.1, "usable_mw": 100.0}],
    }


def _use_flat_profiles(monkeypatch):
    monkeypatch.setattr(flows, "settings", lambda: {"analysis": {
        "reactance_ohm_per_km": 0.1,
        "hour_profile": [1.0] * 24,
        "month_profile": [1.0] * 12,
        "weekly_load_continuous": True,
        "import_dispatch_pct": 85,
    }})


@pytest.mark.parametrize(("line_from", "line_to", "expected"), [("S", "L", 5.0), ("L", "S", -5.0)])
def test_two_bus_dc_flow_matches_injection_and_line_orientation(monkeypatch, line_from, line_to, expected):
    _use_flat_profiles(monkeypatch)
    result = flows.compute_flows(_two_bus_state(line_from=line_from, line_to=line_to), datetime(2026, 1, 1))
    assert result["lines"]["SL"] == expected
    assert result["substations"]["S"]["gen_mw"] == 5.0
    assert result["substations"]["L"]["served_mw"] == 5.0


def test_dc_flow_reports_supply_deficit_without_violating_balance(monkeypatch):
    _use_flat_profiles(monkeypatch)
    result = flows.compute_flows(_two_bus_state(source_mw=2.0), datetime(2026, 1, 1))
    assert result["lines"]["SL"] == 2.0
    assert result["substations"]["L"]["served_mw"] == 2.0
    assert result["deficits"] == [{"nodes": ["S", "L"], "deficit_mw": 3.0}]
