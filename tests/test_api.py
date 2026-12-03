from __future__ import annotations

from datetime import datetime, timezone
import json
import secrets
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from influxdb_client.rest import ApiException

from app.main import Settings, create_app

TEST_USERNAME = "gps-admin"
TEST_PASSWORD = secrets.token_urlsafe(24)
TEST_INGEST_TOKEN = secrets.token_hex(32)
TEST_SESSION_SECRET = secrets.token_hex(32)
TEST_INFLUX_TOKEN = secrets.token_hex(32)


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
        if 'desc: true' in query:
            return [FakeTable(self.records[-1:])]
        return [FakeTable(self.records)]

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
    )
    influx = FakeInflux()
    app = create_app(settings, influx)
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
