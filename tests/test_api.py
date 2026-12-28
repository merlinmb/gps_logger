from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
import json
import re
import secrets
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from influxdb_client.rest import ApiException

import pytest

from app.main import (
    Settings,
    _full_utc_days,
    _parse_extra_devices,
    _roll_up_wifi_day,
    _uncovered_intervals,
    create_app,
)

TEST_USERNAME = "gps-admin"
TEST_PASSWORD = secrets.token_urlsafe(24)
TEST_INGEST_TOKEN = secrets.token_hex(32)
TEST_SESSION_SECRET = secrets.token_hex(32)
TEST_INFLUX_TOKEN = secrets.token_hex(32)
TEST_M5_TOKEN = secrets.token_hex(32)


class FakeRecord:
    def __init__(self, values: dict[str, Any], fix_time: datetime) -> None:
        self.values = values
        self._fix_time = fix_time

    def get_time(self) -> datetime:
        return self._fix_time


class FakeTable:
    def __init__(self, records: list[FakeRecord]) -> None:
        self.records = records


class FakeInflux:
    def __init__(self) -> None:
        self.writes: list[Any] = []
        self.fail_writes = 0
        self.records = [
            FakeRecord(
                {
                    "device": "xiao-c6-01",
                    "lat": 47.6205,
                    "lon": -122.3493,
                    "alt_m": 18.2,
                    "hdop": 0.9,
                    "speed_kmh": 21.0,
                    "satellites": 8,
                    "device_tst_s": 1_764_777_600.0,
                    "device_ts": None,
                },
                datetime(2025, 12, 3, tzinfo=timezone.utc),
            ),
            FakeRecord(
                {
                    "device": "xiao-c6-01",
                    "lat": 47.6208,
                    "lon": -122.349,
                    "alt_m": 18.5,
                    "hdop": 0.8,
                    "speed_kmh": 18.0,
                    "satellites": 9,
                    "device_tst_s": 1_764_777_610.0,
                    "device_ts": None,
                },
                datetime(2025, 12, 3, 0, 0, 10, tzinfo=timezone.utc),
            ),
        ]
        self.wifi_records = [
            FakeRecord(
                {
                    "bssid": "aa:bb:cc:dd:ee:01",
                    "ssid": "Cafe",
                    "rssi": -48,
                    "channel": 6,
                    "auth": "WPA2_PSK",
                    "wifi6": True,
                    "lat": 47.6206,
                    "lon": -122.3491,
                },
                datetime(2025, 12, 3, 0, 0, 5, tzinfo=timezone.utc),
            ),
        ]
        self.queries: list[str] = []

    def write_api(self, **_kwargs: Any) -> FakeInflux:
        return self

    def query_api(self) -> FakeInflux:
        return self

    def write(self, **kwargs: Any) -> None:
        if self.fail_writes:
            self.fail_writes -= 1
            raise ApiException(status=503, reason="temporary write failure")
        self.writes.extend(kwargs["record"])

    def query(self, query: str, **_kwargs: Any) -> list[FakeTable]:
        self.queries.append(query)
        if 'r._measurement == "wifi"' in query:
            return [FakeTable(self.wifi_records)]
        records = self.records
        match = re.search(r'r\.device == "([^"]+)"', query)
        if match:
            records = [r for r in records if r.values.get("device", match[1]) == match[1]]
        if 'desc: true' in query:
            return [FakeTable(records[-1:])]
        return [FakeTable(records)]

    def close(self) -> None:
        pass


def make_client(database_path: Path) -> tuple[TestClient, FakeInflux]:
    settings = Settings(
        admin_username=TEST_USERNAME,
        admin_password=TEST_PASSWORD,
        ingest_token=TEST_INGEST_TOKEN,
        session_secret=TEST_SESSION_SECRET,
        influx_url="http://unused",
        influx_token=TEST_INFLUX_TOKEN,
        influx_org="gps-logger",
        influx_bucket="gps",
        device_id="xiao-c6-01",
        database_path=database_path,
        cookie_secure=False,
        extra_devices=(("m5-plus2-01", TEST_M5_TOKEN),),
    )
    influx = FakeInflux()
    app = create_app(settings, influx, background_jobs=False)
    return TestClient(app, follow_redirects=False), influx


def location_record(**overrides: Any) -> dict[str, Any]:
    record = {
        "_type": "location",
        "tid": "C6",
        "tst": 1_764_777_600,
        "lat": 47.6205,
        "lon": -122.3493,
        "alt": 18.2,
        "acc": 0.9,
        "vac": 21.0,
        "sat": 8,
        "ts": "2025-12-03T00:00:00Z",
    }
    record.update(overrides)
    return record


def wifi_record(**overrides: Any) -> dict[str, Any]:
    record = {
        "_type": "wifi",
        "tid": "M5",
        "tst": 1_764_777_600,
        "bssid": "AA:BB:CC:DD:EE:01",
        "ssid": "Cafe",
        "rssi": -48,
        "ch": 6,
        "auth": "WPA2_PSK",
        "lat": 47.6206,
        "lon": -122.3491,
        "alt": 18.0,
        "acc": 0.9,
    }
    record.update(overrides)
    return record


def jsonl(*records: dict[str, Any]) -> bytes:
    return ("\n".join(json.dumps(record) for record in records) + "\n").encode()


def ingest_headers(token: str = TEST_INGEST_TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/jsonl"}


def sign_in(client: TestClient) -> None:
    response = client.post(
        "/auth/login",
        json={"username": TEST_USERNAME, "password": TEST_PASSWORD},
    )
    assert response.status_code == 200
    assert response.cookies.get("gps_session")


def test_dashboard_and_read_api_require_login(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        assert client.get("/").status_code == 303
        assert client.get("/api/latest").status_code == 401
        sign_in(client)
        assert client.get("/").status_code == 200
        assert client.get("/api/latest").status_code == 200


def test_security_headers_are_applied_to_responses(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        response = client.get("/healthz")
        assert response.headers["X-Content-Type-Options"] == "nosniff"
        assert response.headers["X-Frame-Options"] == "DENY"
        assert "default-src 'self'" in response.headers["Content-Security-Policy"]
        assert "geolocation=()" in response.headers["Permissions-Policy"]


def test_login_rejects_bad_password_and_limits_retries(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        response = client.post(
            "/auth/login",
            json={"username": TEST_USERNAME, "password": "invalid"},
        )
        assert response.status_code == 401
        assert "gps_session" not in response.cookies

        for _ in range(9):
            response = client.post(
                "/auth/login",
                json={"username": TEST_USERNAME, "password": "invalid"},
            )
        assert response.status_code == 429


def test_ingestion_requires_bearer_token_and_deduplicates_retries(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    body = json.dumps([location_record()]).encode()
    with client:
        assert client.post(
            "/ingest/gps",
            content=body,
            headers={"Content-Type": "application/json"},
        ).status_code == 401

        headers = {
            "Authorization": f"Bearer {TEST_INGEST_TOKEN}",
            "Content-Type": "application/json",
        }
        first = client.post("/ingest/gps", content=body, headers=headers)
        retry = client.post("/ingest/gps", content=body, headers=headers)

        assert first.status_code == 200
        assert first.json() == {"accepted": 1, "duplicates": 0}
        assert retry.status_code == 200
        assert retry.json() == {"accepted": 0, "duplicates": 1}
        assert len(influx.writes) == 1


def test_jsonl_validation_rejects_invalid_coordinates_as_a_whole_batch(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    records = [location_record(), location_record(lat=91)]
    body = ("\n".join(json.dumps(record) for record in records) + "\n").encode()
    headers = {
        "Authorization": f"Bearer {TEST_INGEST_TOKEN}",
        "Content-Type": "application/jsonl",
    }
    with client:
        response = client.post("/ingest/gps", content=body, headers=headers)
        assert response.status_code == 400
        assert influx.writes == []


def test_jsonl_batch_accepts_distinct_fixes_with_the_same_second(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    records = [
        location_record(lat=47.6205),
        location_record(lat=47.6206, lon=-122.3494),
    ]
    body = ("\n".join(json.dumps(record) for record in records) + "\n").encode()
    headers = {
        "Authorization": f"Bearer {TEST_INGEST_TOKEN}",
        "Content-Type": "application/jsonl",
    }
    with client:
        response = client.post("/ingest/gps", content=body, headers=headers)
        assert response.status_code == 200
        assert response.json() == {"accepted": 2, "duplicates": 0}
        assert len({point._time for point in influx.writes}) == 2


def test_failed_influx_write_is_not_acknowledged_and_can_be_retried(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    influx.fail_writes = 1
    body = json.dumps([location_record()]).encode()
    headers = {
        "Authorization": f"Bearer {TEST_INGEST_TOKEN}",
        "Content-Type": "application/json",
    }
    with client:
        failed = client.post("/ingest/gps", content=body, headers=headers)
        retried = client.post("/ingest/gps", content=body, headers=headers)
        assert failed.status_code == 503
        assert retried.status_code == 200
        assert retried.json() == {"accepted": 1, "duplicates": 0}
        assert len(influx.writes) == 1


def test_track_geojson_uses_longitude_latitude_order(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        sign_in(client)
        response = client.get("/api/track")
        assert response.status_code == 200
        collection = response.json()
        route = next(feature for feature in collection["features"] if feature["geometry"]["type"] == "LineString")
        first_point = next(feature for feature in collection["features"] if feature["geometry"]["type"] == "Point")
        assert route["geometry"]["coordinates"][0] == [-122.3493, 47.6205]
        assert first_point["geometry"]["coordinates"] == [-122.3493, 47.6205]


def test_unknown_device_is_not_queryable(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        sign_in(client)
        response = client.get("/api/track?device=other-device")
        assert response.status_code == 404


def test_each_device_token_stores_points_under_its_own_device(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        c6 = client.post("/ingest/gps", content=jsonl(location_record()), headers=ingest_headers())
        m5 = client.post(
            "/ingest/gps",
            content=jsonl(location_record(tid="M5")),
            headers=ingest_headers(TEST_M5_TOKEN),
        )
        assert c6.json() == {"accepted": 1, "duplicates": 0}
        assert m5.json() == {"accepted": 1, "duplicates": 0}
        assert [point._tags["device"] for point in influx.writes] == ["xiao-c6-01", "m5-plus2-01"]


def test_wifi_records_are_stored_as_wifi_points_and_deduplicated(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    body = jsonl(wifi_record(), wifi_record(bssid="aa:bb:cc:dd:ee:02", ssid="", ax=True))
    headers = ingest_headers(TEST_M5_TOKEN)
    with client:
        first = client.post("/ingest/gps", content=body, headers=headers)
        retry = client.post("/ingest/gps", content=body, headers=headers)
        assert first.json() == {"accepted": 2, "duplicates": 0}
        assert retry.json() == {"accepted": 0, "duplicates": 2}
        assert [point._name for point in influx.writes] == ["wifi", "wifi"]
        assert influx.writes[0]._fields["bssid"] == "aa:bb:cc:dd:ee:01"
        assert influx.writes[1]._fields["wifi6"] is True
        assert influx.writes[0]._time != influx.writes[1]._time


def test_wifi_and_gps_records_sharing_a_second_do_not_collide(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        client.post("/ingest/gps", content=jsonl(location_record()), headers=ingest_headers())
        client.post("/ingest/gps", content=jsonl(wifi_record()), headers=ingest_headers())
        gps_point, wifi_point = influx.writes
        assert gps_point._time == wifi_point._time  # different measurements, no overwrite


def test_invalid_utf8_ssid_does_not_block_the_batch(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    body = jsonl(wifi_record(ssid="PLACEHOLDER")).replace(b"PLACEHOLDER", b"bad\xff")
    with client:
        response = client.post("/ingest/gps", content=body, headers=ingest_headers())
        assert response.status_code == 200
        assert influx.writes[0]._fields["ssid"] == "bad\ufffd"


@pytest.mark.parametrize(
    "override",
    [{"bssid": "not-a-mac"}, {"rssi": 5}, {"rssi": None}, {"ssid": "x" * 33}, {"_type": "beacon"}],
)
def test_invalid_wifi_records_reject_the_batch(tmp_path: Path, override: dict[str, Any]) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        response = client.post(
            "/ingest/gps",
            content=jsonl(wifi_record(), wifi_record(**override)),
            headers=ingest_headers(),
        )
        assert response.status_code == 400
        assert influx.writes == []


def test_wifi_endpoint_returns_access_points_for_the_selected_device(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        assert client.get("/api/wifi").status_code == 401
        sign_in(client)
        response = client.get("/api/wifi?device=m5-plus2-01")
        assert response.status_code == 200
        collection = response.json()
        assert collection["devices"] == ["m5-plus2-01"]
        feature = collection["features"][0]
        assert feature["geometry"]["coordinates"] == [-122.3491, 47.6206]
        assert feature["properties"]["ssid"] == "Cafe"
        assert 'r.device == "m5-plus2-01"' in influx.queries[-1]
        assert client.get("/api/wifi?device=other").status_code == 404


def test_finished_days_are_served_from_the_daily_rollup(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        sign_in(client)
        _roll_up_wifi_day(client.app.state.settings, influx, date(2025, 12, 3))
        queries_before = len(influx.queries)
        response = client.get("/api/wifi?from=2025-12-03T00:00:00Z&to=2025-12-04T00:00:00Z")
        assert response.status_code == 200
        assert len(influx.queries) == queries_before  # no Influx query for a finished day
        feature = response.json()["features"][0]
        assert feature["properties"]["ssid"] == "Cafe"
        assert feature["properties"]["device"] == "xiao-c6-01"
        assert feature["geometry"]["coordinates"] == [-122.3491, 47.6206]


def test_unfinished_days_are_read_from_influxdb(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        sign_in(client)
        queries_before = len(influx.queries)
        assert client.get("/api/wifi?from=2025-12-03T12:00:00Z&to=2025-12-03T18:00:00Z").status_code == 200
        assert len(influx.queries) == queries_before + 1
        assert 'start: time(v: "2025-12-03T12:00:00Z")' in influx.queries[-1]


def test_range_split_only_uses_the_rollup_for_whole_days() -> None:
    start = datetime(2025, 12, 1, 12, tzinfo=timezone.utc)
    stop = datetime(2025, 12, 4, 6, tzinfo=timezone.utc)
    days = _full_utc_days(start, stop)
    assert days == [date(2025, 12, 2), date(2025, 12, 3)]
    assert _uncovered_intervals(start, stop, set(days)) == [
        (start, datetime(2025, 12, 2, tzinfo=timezone.utc)),
        (datetime(2025, 12, 4, tzinfo=timezone.utc), stop),
    ]


def test_devices_and_latest_use_the_requested_device(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        sign_in(client)
        assert client.get("/api/devices").json() == {"devices": ["xiao-c6-01", "m5-plus2-01"]}
        latest = client.get("/api/latest?device=m5-plus2-01").json()
        assert latest["device"] == "m5-plus2-01"
        assert 'r.device == "m5-plus2-01"' in influx.queries[-1]
        assert client.get("/api/track?device=m5-plus2-01").status_code == 200


def test_extra_devices_setting_is_validated() -> None:
    token = "t" * 32
    assert _parse_extra_devices(f" m5-plus2-01={token} ,") == (("m5-plus2-01", token),)
    for value in ["m5", f"bad id={token}", "m5=short"]:
        with pytest.raises(RuntimeError):
            _parse_extra_devices(value)


def test_find_my_sightings_store_accuracy_instead_of_gps_quality(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    sighting = {
        "_type": "location", "tid": "7", "tst": 1_764_777_600,
        "lat": 51.4, "lon": -1.3, "source": "findmy", "acc_m": 35,
    }
    with client:
        response = client.post("/ingest/gps", content=jsonl(sighting), headers=ingest_headers(TEST_M5_TOKEN))
        assert response.json() == {"accepted": 1, "duplicates": 0}
        assert set(influx.writes[0]._fields) == {"lat", "lon", "accuracy_m", "source", "device_tst_s"}
        assert influx.writes[0]._fields["accuracy_m"] == 35.0

        for bad in ({"source": "other"}, {"acc_m": None}, {"acc_m": -1}):
            rejected = client.post(
                "/ingest/gps", content=jsonl({**sighting, **bad}), headers=ingest_headers(TEST_M5_TOKEN)
            )
            assert rejected.status_code == 400

        influx.records = [
            FakeRecord(
                {"device": "m5-plus2-01", "lat": 51.4, "lon": -1.3, "accuracy_m": 35.0, "source": "findmy"},
                datetime(2025, 12, 3, 0, minute, tzinfo=timezone.utc),
            )
            for minute in (0, 1)
        ]
        sign_in(client)
        features = client.get("/api/track").json()["features"]
        assert 'r._field == "accuracy_m"' in influx.queries[-1]
        assert 'r._field == "source"' in influx.queries[-1]
        assert [f["properties"]["source"] for f in features] == ["findmy"] * 3
        assert features[-1]["properties"]["accuracy_m"] == 35.0
        assert features[-1]["properties"]["hdop"] is None


def test_route_lines_break_at_gaps_and_between_loggers(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    # Minute, tracker ID, latitude, source. Both loggers upload with the XIAO's token.
    fixes = [
        (0, "C6", 1.0, None),
        (1, "M5", 50.0, None),
        (2, "C6", 2.0, None),
        (3, "M5", 51.0, None),
        (12, "C6", 3.0, None),  # Exactly 10 minutes: still joined.
        (23, "C6", 4.0, None),  # 11 minutes: a new line.
        (24, "C6", 5.0, None),
        (60, "C6", 6.0, None),  # Alone, so no line.
        (61, "7", 70.0, "findmy"),
        (300, "7", 71.0, "findmy"),
    ]
    influx.records = [
        FakeRecord(
            {"device": "xiao-c6-01", "tid": tid, "lat": lat, "lon": 0.0, "source": source},
            datetime(2025, 12, 3, tzinfo=timezone.utc) + timedelta(minutes=minute),
        )
        for minute, tid, lat, source in fixes
    ]
    with client:
        sign_in(client)
        features = client.get("/api/track").json()["features"]
    lines = [f for f in features if f["geometry"]["type"] == "LineString"]
    assert [([lat for _lon, lat in f["geometry"]["coordinates"]], f["properties"]["source"]) for f in lines] == [
        ([1.0, 2.0, 3.0], None),
        ([50.0, 51.0], None),
        ([4.0, 5.0], None),
        ([70.0, 71.0], "findmy"),
    ]
    points = [f["properties"] for f in features if f["geometry"]["type"] == "Point"]
    assert [point["lat"] for point in points] == [lat for _minute, _tid, lat, _source in fixes]
    assert points[1]["tid"] == "M5"


def test_read_api_without_device_covers_every_device(tmp_path: Path) -> None:
    client, influx = make_client(tmp_path / "gps.sqlite3")
    influx.records.append(
        FakeRecord(
            {
                "device": "m5-plus2-01",
                "lat": 51.4014,
                "lon": -1.3233,
                "alt_m": 90.0,
                "hdop": 1.2,
                "speed_kmh": 0.0,
                "satellites": 7,
                "device_tst_s": 1_764_777_620.0,
                "device_ts": None,
            },
            datetime(2025, 12, 3, 0, 0, 20, tzinfo=timezone.utc),
        )
    )
    with client:
        sign_in(client)
        track = client.get("/api/track").json()
        assert track["devices"] == ["xiao-c6-01", "m5-plus2-01"]
        assert 'contains(value: r.device, set: ["xiao-c6-01", "m5-plus2-01"])' in influx.queries[-1]
        routes = [f for f in track["features"] if f["geometry"]["type"] == "LineString"]
        assert [route["properties"]["device"] for route in routes] == ["xiao-c6-01"]
        latest_points = {
            f["properties"]["device"]: f["geometry"]["coordinates"]
            for f in track["features"]
            if f["geometry"]["type"] == "Point" and f["properties"]["latest"]
        }
        assert latest_points == {"xiao-c6-01": [-122.349, 47.6208], "m5-plus2-01": [-1.3233, 51.4014]}

        influx.query = lambda query, **_kwargs: [  # type: ignore[method-assign]
            FakeTable(influx.records[1:2]),
            FakeTable(influx.records[2:3]),
        ]
        latest = client.get("/api/latest").json()
        assert latest["device"] == "m5-plus2-01"
        assert [entry["device"] for entry in latest["devices"]] == ["xiao-c6-01", "m5-plus2-01"]
        assert latest["devices"][0]["fix"]["lat"] == 47.6208
        assert latest["devices"][1]["fix"]["lat"] == 51.4014


def test_static_assets_must_be_revalidated(tmp_path: Path) -> None:
    client, _influx = make_client(tmp_path / "gps.sqlite3")
    with client:
        first = client.get("/static/app.js")
        assert first.status_code == 200
        assert first.headers["cache-control"] == "no-cache"
        again = client.get("/static/app.js", headers={"if-none-match": first.headers["etag"]})
        assert again.status_code == 304
