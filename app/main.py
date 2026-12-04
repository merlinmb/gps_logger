from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from influxdb_client import InfluxDBClient, Point, WritePrecision
from influxdb_client.client.exceptions import InfluxDBError
from influxdb_client.client.write_api import SYNCHRONOUS
from influxdb_client.rest import ApiException
from starlette.concurrency import run_in_threadpool
from urllib3.exceptions import HTTPError as UrllibHTTPError

logging.basicConfig(level=logging.INFO, format="%(levelname)s:     %(name)s: %(message)s")
logger = logging.getLogger("gps_logger")
PROJECT_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = Path(__file__).resolve().parent / "static"
SESSION_COOKIE = "gps_session"
UNIX_TIME_FLOOR = 1_577_836_800
NANOSECONDS = 1_000_000_000
MAX_REQUEST_BYTES = 1_048_576
MAX_RECORDS_PER_BATCH = 5_000
MAX_TRACK_DAYS = 366
MAX_TRACK_RECORDS = 10_000
MAX_WIFI_ACCESS_POINTS = 20_000
DEVICE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
BSSID_PATTERN = re.compile(r"^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$")
LOGIN_WINDOW_SECONDS = 900
MAX_LOGIN_FAILURES = 10


def _read_secret(name: str) -> str:
    file_path = os.environ.get(f"{name}_FILE")
    if file_path:
        try:
            return Path(file_path).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise RuntimeError(f"Unable to read required secret file for {name}") from exc

    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Set {name}_FILE or {name} before starting the server")
    return value


def _required_setting(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if value is None or not value.strip():
        raise RuntimeError(f"Environment variable {name} is required")
    return value.strip()


def _parse_extra_devices(value: str) -> tuple[tuple[str, str], ...]:
    devices = []
    for entry in value.split(","):
        entry = entry.strip()
        if not entry:
            continue
        device_id, separator, token = entry.partition("=")
        device_id, token = device_id.strip(), token.strip()
        if not separator or not DEVICE_ID_PATTERN.match(device_id):
            raise RuntimeError("GPS_EXTRA_DEVICES entries must look like device-id=token")
        if len(token) < 32:
            raise RuntimeError(f"The upload token for {device_id} must contain at least 32 characters")
        devices.append((device_id, token))
    return tuple(devices)


def _env_bool(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    if value.lower() not in {"true", "false"}:
        raise RuntimeError(f"{name} must be true or false")
    return value.lower() == "true"


@dataclass(frozen=True)
class Settings:
    admin_username: str
    admin_password: str
    ingest_token: str
    session_secret: str
    influx_url: str
    influx_token: str
    influx_org: str
    influx_bucket: str
    device_id: str
    database_path: Path
    cookie_secure: bool = True
    session_ttl_seconds: int = 43_200
    extra_devices: tuple[tuple[str, str], ...] = ()

    @property
    def devices(self) -> tuple[tuple[str, str], ...]:
        """(device_id, upload_token) pairs; the first is the default device."""
        return ((self.device_id, self.ingest_token),) + self.extra_devices

    @property
    def device_ids(self) -> list[str]:
        return [device_id for device_id, _token in self.devices]

    @classmethod
    def from_env(cls) -> Settings:
        admin_username = _read_secret("GPS_ADMIN_USERNAME")
        admin_password = _read_secret("GPS_ADMIN_PASSWORD")
        ingest_token = _read_secret("GPS_INGEST_TOKEN")
        session_secret = _read_secret("GPS_SESSION_SECRET")
        influx_token = _read_secret("INFLUX_TOKEN")

        if len(admin_password) < 16:
            raise RuntimeError("GPS_ADMIN_PASSWORD must contain at least 16 characters")
        if len(ingest_token) < 32:
            raise RuntimeError("GPS_INGEST_TOKEN must contain at least 32 characters")
        if len(session_secret) < 32:
            raise RuntimeError("GPS_SESSION_SECRET must contain at least 32 characters")
        if len(influx_token) < 32:
            raise RuntimeError("INFLUX_TOKEN must contain at least 32 characters")

        try:
            session_ttl_seconds = int(os.environ.get("GPS_SESSION_TTL_SECONDS", "43200"))
        except ValueError as exc:
            raise RuntimeError("GPS_SESSION_TTL_SECONDS must be an integer") from exc
        if not 300 <= session_ttl_seconds <= 86_400:
            raise RuntimeError("GPS_SESSION_TTL_SECONDS must be between 300 and 86400")

        device_id = _required_setting("GPS_DEVICE_ID", "xiao-c6-01")
        if not DEVICE_ID_PATTERN.match(device_id):
            raise RuntimeError("GPS_DEVICE_ID may only contain letters, digits, '.', '_' and '-'")
        extra_devices = _parse_extra_devices(os.environ.get("GPS_EXTRA_DEVICES", ""))
        all_ids = [device_id] + [extra_id for extra_id, _token in extra_devices]
        all_tokens = [ingest_token] + [token for _extra_id, token in extra_devices]
        if len(set(all_ids)) != len(all_ids):
            raise RuntimeError("Every GPS device needs a distinct ID")
        if len(set(all_tokens)) != len(all_tokens):
            raise RuntimeError("Every GPS device needs a distinct upload token")

        return cls(
            admin_username=admin_username,
            admin_password=admin_password,
            ingest_token=ingest_token,
            session_secret=session_secret,
            influx_url=_required_setting("INFLUX_URL", "http://influxdb:8086"),
            influx_token=influx_token,
            influx_org=_required_setting("INFLUX_ORG", "gps-logger"),
            influx_bucket=_required_setting("INFLUX_BUCKET", "gps"),
            device_id=device_id,
            database_path=Path(os.environ.get("GPS_DATABASE_PATH", "/data/gps.sqlite3")),
            cookie_secure=_env_bool("GPS_COOKIE_SECURE", True),
            session_ttl_seconds=session_ttl_seconds,
            extra_devices=extra_devices,
        )


def _connect(database_path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(database_path, timeout=10)
    connection.execute("PRAGMA busy_timeout = 10000")
    return connection


def _initialize_database(database_path: Path) -> None:
    database_path.parent.mkdir(parents=True, exist_ok=True)
    with _connect(database_path) as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS gps_dedup (
                digest TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                point_ns INTEGER NOT NULL,
                UNIQUE (device_id, point_ns)
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS login_attempts (
                ip_hash TEXT PRIMARY KEY,
                window_start INTEGER NOT NULL,
                failures INTEGER NOT NULL
            )
            """
        )


def _number(value: Any, name: str, *, default: float | None = None) -> float:
    if value is None and default is not None:
        return float(default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{name} must be finite")
    return number


def _normalize_common(record: dict[str, Any]) -> dict[str, Any]:
    tid = record.get("tid")
    if not isinstance(tid, str) or not tid.strip() or len(tid) > 32:
        raise ValueError("tid must be a non-empty string of at most 32 characters")

    tst = _number(record.get("tst"), "tst")
    if tst < 0 or tst > 9_223_372_036:
        raise ValueError("tst is outside the supported timestamp range")

    latitude = _number(record.get("lat"), "lat")
    longitude = _number(record.get("lon"), "lon")
    if not -90 <= latitude <= 90:
        raise ValueError("lat must be between -90 and 90")
    if not -180 <= longitude <= 180:
        raise ValueError("lon must be between -180 and 180")

    altitude = _number(record.get("alt"), "alt", default=0)
    hdop = _number(record.get("acc"), "acc", default=0)
    if hdop < 0:
        raise ValueError("acc cannot be negative")

    normalized: dict[str, Any] = {
        "_type": record["_type"],
        "tid": tid.strip(),
        "tst": tst,
        "lat": latitude,
        "lon": longitude,
        "alt": altitude,
        "acc": hdop,
    }
    device_ts = record.get("ts")
    if device_ts is not None:
        if not isinstance(device_ts, str) or len(device_ts) > 64:
            raise ValueError("ts must be a string of at most 64 characters")
        normalized["ts"] = device_ts
    return normalized


def _whole_number(value: Any, name: str, low: int, high: int, *, default: int | None = None) -> int:
    number = _number(value, name, default=default)
    if not number.is_integer() or not low <= number <= high:
        raise ValueError(f"{name} must be a whole number between {low} and {high}")
    return int(number)


def _normalize_location(record: dict[str, Any]) -> dict[str, Any]:
    normalized = _normalize_common(record)
    speed = _number(record.get("vac"), "vac", default=0)
    if speed < 0:
        raise ValueError("vac cannot be negative")
    normalized["vac"] = speed
    normalized["sat"] = _whole_number(record.get("sat"), "sat", 0, 128, default=0)
    return normalized


def _normalize_wifi(record: dict[str, Any]) -> dict[str, Any]:
    normalized = _normalize_common(record)
    bssid = record.get("bssid")
    if not isinstance(bssid, str) or not BSSID_PATTERN.match(bssid.lower()):
        raise ValueError("bssid must be a MAC address such as aa:bb:cc:dd:ee:ff")
    ssid = record.get("ssid", "")
    if not isinstance(ssid, str) or len(ssid) > 32:
        raise ValueError("ssid must be a string of at most 32 characters")
    auth = record.get("auth", "")
    if not isinstance(auth, str) or len(auth) > 32:
        raise ValueError("auth must be a string of at most 32 characters")
    normalized.update(
        {
            "bssid": bssid.lower(),
            "ssid": ssid,
            "rssi": _whole_number(record.get("rssi"), "rssi", -128, 0),
            "ch": _whole_number(record.get("ch"), "ch", 0, 255, default=0),
            "auth": auth,
        }
    )
    wifi6 = record.get("ax")
    if wifi6 is not None:
        if not isinstance(wifi6, bool):
            raise ValueError("ax must be true or false")
        normalized["ax"] = wifi6
    return normalized


def _normalize_record(record: Any) -> dict[str, Any]:
    if not isinstance(record, dict):
        raise ValueError("Each record must be a JSON object")
    record_type = record.get("_type")
    if record_type == "location":
        return _normalize_location(record)
    if record_type == "wifi":
        return _normalize_wifi(record)
    raise ValueError("_type must be location or wifi")


def parse_payload(content_type: str, body: bytes) -> list[dict[str, Any]]:
    # SSIDs are arbitrary bytes; replace invalid UTF-8 rather than rejecting the
    # batch, which the device would otherwise retry forever.
    text = body.decode("utf-8", errors="replace")

    media_type = content_type.split(";", 1)[0].strip().lower()
    raw_records: list[Any]
    if media_type == "application/json":
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="GPS payload is not valid JSON") from exc
        if not isinstance(payload, list):
            raise HTTPException(status_code=400, detail="JSON GPS payload must be an array")
        if len(payload) > MAX_RECORDS_PER_BATCH:
            raise HTTPException(status_code=413, detail="GPS batch contains too many records")
        raw_records = payload
    elif media_type == "application/jsonl":
        lines = text.splitlines()
        if len(lines) > MAX_RECORDS_PER_BATCH:
            raise HTTPException(status_code=413, detail="GPS batch contains too many lines")
        raw_records = []
        for line_number, line in enumerate(lines, start=1):
            if not line.strip():
                continue
            try:
                raw_records.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=f"GPS JSONL line {line_number} is not valid JSON",
                ) from exc
        if len(raw_records) > MAX_RECORDS_PER_BATCH:
            raise HTTPException(status_code=413, detail="GPS batch contains too many records")
    else:
        raise HTTPException(
            status_code=415,
            detail="Use Content-Type application/json or application/jsonl",
        )

    normalized_records = []
    for index, record in enumerate(raw_records, start=1):
        try:
            normalized_records.append(_normalize_record(record))
        except ValueError as exc:
            raise HTTPException(
                status_code=400,
                detail=f"GPS record {index} is invalid: {exc}",
            ) from exc
    return normalized_records


def _session_cookie(settings: Settings) -> str:
    expires_at = int(time.time()) + settings.session_ttl_seconds
    payload = f"{expires_at}:{secrets.token_urlsafe(18)}".encode("utf-8")
    signature = hmac.new(settings.session_secret.encode("utf-8"), payload, hashlib.sha256).digest()
    encode = lambda value: base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")
    return f"{encode(payload)}.{encode(signature)}"


def _decode_urlsafe(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _valid_session(settings: Settings, token: str | None) -> bool:
    if not token:
        return False
    try:
        payload_part, signature_part = token.split(".", 1)
        payload = _decode_urlsafe(payload_part)
        signature = _decode_urlsafe(signature_part)
        expires_text, _nonce = payload.decode("utf-8").split(":", 1)
        expires_at = int(expires_text)
    except (ValueError, UnicodeDecodeError):
        return False
    expected = hmac.new(settings.session_secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return expires_at >= int(time.time()) and hmac.compare_digest(signature, expected)


def _client_ip_hash(request: Request, settings: Settings) -> str:
    address = request.client.host if request.client else "unknown"
    return hmac.new(
        settings.session_secret.encode("utf-8"),
        address.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _login_failures(database_path: Path, ip_hash: str, now: int) -> int:
    with _connect(database_path) as connection:
        row = connection.execute(
            "SELECT window_start, failures FROM login_attempts WHERE ip_hash = ?",
            (ip_hash,),
        ).fetchone()
        if row is None:
            return 0
        window_start, failures = row
        if now - window_start >= LOGIN_WINDOW_SECONDS:
            connection.execute("DELETE FROM login_attempts WHERE ip_hash = ?", (ip_hash,))
            return 0
        return failures


def _record_login_failure(database_path: Path, ip_hash: str, now: int) -> int:
    with _connect(database_path) as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT window_start, failures FROM login_attempts WHERE ip_hash = ?",
            (ip_hash,),
        ).fetchone()
        if row is None or now - row[0] >= LOGIN_WINDOW_SECONDS:
            window_start, failures = now, 1
        else:
            window_start, failures = row[0], row[1] + 1
        connection.execute(
            """
            INSERT INTO login_attempts (ip_hash, window_start, failures)
            VALUES (?, ?, ?)
            ON CONFLICT(ip_hash) DO UPDATE SET
                window_start = excluded.window_start,
                failures = excluded.failures
            """,
            (ip_hash, window_start, failures),
        )
        return failures


def _clear_login_failures(database_path: Path, ip_hash: str) -> None:
    with _connect(database_path) as connection:
        connection.execute("DELETE FROM login_attempts WHERE ip_hash = ?", (ip_hash,))


def _point_digest(device_id: str, record: dict[str, Any]) -> str:
    canonical = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(f"{device_id}\0{canonical}".encode("utf-8")).hexdigest()


def _series_key(device_id: str, record: dict[str, Any]) -> str:
    # GPS fixes keep the bare device ID so existing deduplication rows stay valid.
    return device_id if record["_type"] == "location" else f"{device_id}#wifi"


def _point_timestamp(
    connection: sqlite3.Connection,
    series_key: str,
    record: dict[str, Any],
    ingestion_time_ns: int,
) -> int:
    if record["tst"] >= UNIX_TIME_FLOOR:
        event_second = int(record["tst"])
    else:
        event_second = ingestion_time_ns // NANOSECONDS
    second_start = event_second * NANOSECONDS
    second_end = second_start + NANOSECONDS
    row = connection.execute(
        """
        SELECT MAX(point_ns) FROM gps_dedup
        WHERE device_id = ? AND point_ns >= ? AND point_ns < ?
        """,
        (series_key, second_start, second_end),
    ).fetchone()
    point_ns = second_start if row is None or row[0] is None else row[0] + 1
    if point_ns >= second_end:
        raise HTTPException(status_code=503, detail="Too many records share one timestamp")
    return point_ns


def _influx_point(device_id: str, record: dict[str, Any], point_ns: int) -> Point:
    if record["_type"] == "wifi":
        return _wifi_point(device_id, record, point_ns)
    point = (
        Point("gps")
        .tag("device", device_id)
        .tag("tid", record["tid"])
        .field("lat", record["lat"])
        .field("lon", record["lon"])
        .field("alt_m", record["alt"])
        .field("hdop", record["acc"])
        .field("speed_kmh", record["vac"])
        .field("satellites", record["sat"])
        .field("device_tst_s", record["tst"])
        .time(point_ns, WritePrecision.NS)
    )
    if "ts" in record:
        point.field("device_ts", record["ts"])
    return point


def _wifi_point(device_id: str, record: dict[str, Any], point_ns: int) -> Point:
    # BSSID is a field, not a tag, to keep series cardinality low while wardriving.
    point = (
        Point("wifi")
        .tag("device", device_id)
        .tag("tid", record["tid"])
        .field("bssid", record["bssid"])
        .field("ssid", record["ssid"])
        .field("rssi", record["rssi"])
        .field("channel", record["ch"])
        .field("auth", record["auth"])
        .field("lat", record["lat"])
        .field("lon", record["lon"])
        .field("alt_m", record["alt"])
        .field("hdop", record["acc"])
        .field("device_tst_s", record["tst"])
        .time(point_ns, WritePrecision.NS)
    )
    if "ts" in record:
        point.field("device_ts", record["ts"])
    if "ax" in record:
        point.field("wifi6", record["ax"])
    return point


def _flux_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=True)


def _device_filter(device_ids: list[str]) -> str:
    if len(device_ids) == 1:
        return f"r.device == {_flux_string(device_ids[0])}"
    return f"contains(value: r.device, set: [{', '.join(map(_flux_string, device_ids))}])"


def _flux_base(settings: Settings, device_ids: list[str]) -> str:
    return (
        f'from(bucket: {_flux_string(settings.influx_bucket)})\n'
        '|> range(start: 0)\n'
        '|> filter(fn: (r) => r._measurement == "gps" and '
        f'{_device_filter(device_ids)})\n'
        '|> filter(fn: (r) => r._field == "lat" or r._field == "lon" or '
        'r._field == "alt_m" or r._field == "hdop" or r._field == "speed_kmh" or '
        'r._field == "satellites" or r._field == "device_tst_s" or r._field == "device_ts")\n'
        '|> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")'
    )


def _record_time(record: Any) -> str:
    point_time = record.get_time()
    if not isinstance(point_time, datetime):
        raise HTTPException(status_code=502, detail="InfluxDB returned a point without a timestamp")
    if point_time.tzinfo is None:
        point_time = point_time.replace(tzinfo=timezone.utc)
    return point_time.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _fix_from_record(record: Any) -> dict[str, Any]:
    values = record.values
    return {
        "time": _record_time(record),
        "device": values.get("device"),
        "lat": values.get("lat"),
        "lon": values.get("lon"),
        "alt_m": values.get("alt_m"),
        "hdop": values.get("hdop"),
        "speed_kmh": values.get("speed_kmh"),
        "satellites": values.get("satellites"),
        "device_tst_s": values.get("device_tst_s"),
        "device_ts": values.get("device_ts"),
    }


def _access_point_from_record(record: Any) -> dict[str, Any]:
    values = record.values
    return {
        "time": _record_time(record),
        "device": values.get("device"),
        "bssid": values.get("bssid"),
        "ssid": values.get("ssid"),
        "rssi": values.get("rssi"),
        "channel": values.get("channel"),
        "auth": values.get("auth"),
        "wifi6": values.get("wifi6"),
        "lat": values.get("lat"),
        "lon": values.get("lon"),
    }


async def _query_fixes(request: Request, flux: str) -> list[dict[str, Any]]:
    return await _query_records(request, flux, _fix_from_record)


async def _query_records(request: Request, flux: str, convert: Any) -> list[dict[str, Any]]:
    settings: Settings = request.app.state.settings
    try:
        tables = await run_in_threadpool(
            request.app.state.query_api.query,
            query=flux,
            org=settings.influx_org,
        )
    except (InfluxDBError, ApiException, UrllibHTTPError) as exc:
        logger.exception("InfluxDB query failed")
        raise HTTPException(status_code=503, detail="GPS history is temporarily unavailable") from exc
    return [convert(record) for table in tables for record in table.records]


async def _read_limited_body(
    request: Request,
    max_bytes: int = MAX_REQUEST_BYTES,
) -> bytes:
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > max_bytes:
                raise HTTPException(status_code=413, detail="Request is too large")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header") from exc

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > max_bytes:
            raise HTTPException(status_code=413, detail="Request is too large")
        body.extend(chunk)
    return bytes(body)


def _parse_login_body(content_type: str, raw_body: bytes) -> tuple[str, str]:
    media_type = content_type.split(";", 1)[0].strip().lower()
    try:
        if media_type == "application/json":
            body = json.loads(raw_body)
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="Login body must be an object")
            username = body.get("username", "")
            password = body.get("password", "")
        elif media_type == "application/x-www-form-urlencoded":
            values = parse_qs(raw_body.decode("utf-8"), keep_blank_values=True)
            username = values.get("username", [""])[0]
            password = values.get("password", [""])[0]
        else:
            raise HTTPException(status_code=415, detail="Use a supported login form")
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=400, detail="Login body is not valid") from exc
    if not isinstance(username, str) or not isinstance(password, str):
        raise HTTPException(status_code=400, detail="Username and password must be text")
    if len(username) > 256 or len(password) > 256:
        raise HTTPException(status_code=400, detail="Username or password is too long")
    return username, password


def _device_for_token(settings: Settings, authorization: str) -> str | None:
    scheme, separator, supplied_token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not separator:
        return None
    supplied = supplied_token.strip().encode("utf-8")
    matched = None
    for device_id, token in settings.devices:
        # Compare against every token so timing does not reveal which one matched.
        if hmac.compare_digest(supplied, token.encode("utf-8")):
            matched = device_id
    return matched


def _resolve_devices(settings: Settings, device: str | None) -> list[str]:
    """No device means every configured device."""
    if device is None:
        return settings.device_ids
    if device not in settings.device_ids:
        raise HTTPException(status_code=404, detail="GPS device was not found")
    return [device]


def _time_range(from_time: str | None, to_time: str | None) -> tuple[str, str]:
    now = datetime.now(timezone.utc)
    start = _parse_time(from_time, now - timedelta(days=7), "from")
    stop = _parse_time(to_time, now, "to")
    if stop <= start:
        raise HTTPException(status_code=422, detail="to must be later than from")
    if stop - start > timedelta(days=MAX_TRACK_DAYS):
        raise HTTPException(
            status_code=422,
            detail=f"Track range cannot exceed {MAX_TRACK_DAYS} days",
        )
    return (
        start.isoformat().replace("+00:00", "Z"),
        stop.isoformat().replace("+00:00", "Z"),
    )


def create_app(
    settings: Settings | None = None,
    influx_client: Any | None = None,
) -> FastAPI:
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        active_settings = settings or Settings.from_env()
        _initialize_database(active_settings.database_path)
        client = influx_client or InfluxDBClient(
            url=active_settings.influx_url,
            token=active_settings.influx_token,
            org=active_settings.influx_org,
            timeout=10_000,
        )
        application.state.settings = active_settings
        application.state.influx_client = client
        application.state.write_api = client.write_api(write_options=SYNCHRONOUS)
        application.state.query_api = client.query_api()
        try:
            yield
        finally:
            client.close()

    application = FastAPI(
        title="GPS Logger",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    @application.middleware("http")
    async def security_headers(request: Request, call_next: Any) -> Response:
        response = await call_next(request)
        if request.url.path.startswith("/static/"):
            # Revalidate (cheap 304s via ETag) so a CDN or browser never pairs
            # a fresh page with a stale script or stylesheet after a deploy.
            response.headers.setdefault("Cache-Control", "no-cache")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault(
            "Permissions-Policy",
            "camera=(), microphone=(), geolocation=()",
        )
        response.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; base-uri 'self'; object-src 'none'; "
            "frame-ancestors 'none'; form-action 'self'; "
            "script-src 'self' https://unpkg.com; "
            "style-src 'self' 'unsafe-inline' https://unpkg.com; "
            "img-src 'self' data: blob: https://*.openfreemap.org; "
            "connect-src 'self' https://unpkg.com https://tiles.openfreemap.org https://*.openfreemap.org; "
            "font-src 'self' data: https://*.openfreemap.org; worker-src 'self' blob:",
        )
        if request.url.scheme == "https":
            response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
        return response

    @application.get("/healthz", include_in_schema=False)
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @application.get("/login", include_in_schema=False)
    async def login_page(request: Request) -> Response:
        active_settings: Settings = request.app.state.settings
        if _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            return RedirectResponse("/", status_code=303)
        return FileResponse(STATIC_DIR / "login.html", headers={"Cache-Control": "no-store"})

    @application.get("/", include_in_schema=False)
    async def dashboard(request: Request) -> Response:
        active_settings: Settings = request.app.state.settings
        if not _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            return RedirectResponse("/login", status_code=303)
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store"})

    @application.post("/auth/login")
    async def authenticate(request: Request) -> JSONResponse:
        active_settings: Settings = request.app.state.settings
        raw_body = await _read_limited_body(request, max_bytes=4096)
        username, password = _parse_login_body(request.headers.get("content-type", ""), raw_body)
        ip_hash = _client_ip_hash(request, active_settings)
        now = int(time.time())
        failures = _login_failures(active_settings.database_path, ip_hash, now)
        if failures >= MAX_LOGIN_FAILURES:
            response = JSONResponse(
                {"detail": "Too many sign-in attempts. Try again in 15 minutes."},
                status_code=429,
                headers={"Retry-After": str(LOGIN_WINDOW_SECONDS)},
            )
            response.headers["Cache-Control"] = "no-store"
            return response

        username_ok = hmac.compare_digest(
            username.encode("utf-8"),
            active_settings.admin_username.encode("utf-8"),
        )
        password_ok = hmac.compare_digest(
            password.encode("utf-8"),
            active_settings.admin_password.encode("utf-8"),
        )
        if not username_ok or not password_ok:
            failures = _record_login_failure(active_settings.database_path, ip_hash, now)
            if failures >= MAX_LOGIN_FAILURES:
                response = JSONResponse(
                    {"detail": "Too many sign-in attempts. Try again in 15 minutes."},
                    status_code=429,
                    headers={"Retry-After": str(LOGIN_WINDOW_SECONDS)},
                )
            else:
                response = JSONResponse(
                    {"detail": "Username or password is incorrect."},
                    status_code=401,
                )
            response.headers["Cache-Control"] = "no-store"
            return response

        _clear_login_failures(active_settings.database_path, ip_hash)
        response = JSONResponse({"ok": True})
        response.set_cookie(
            SESSION_COOKIE,
            _session_cookie(active_settings),
            max_age=active_settings.session_ttl_seconds,
            httponly=True,
            secure=active_settings.cookie_secure,
            samesite="lax",
            path="/",
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    @application.post("/auth/logout")
    async def logout(request: Request) -> JSONResponse:
        active_settings: Settings = request.app.state.settings
        response = JSONResponse({"ok": True})
        response.delete_cookie(
            SESSION_COOKIE,
            httponly=True,
            secure=active_settings.cookie_secure,
            samesite="lax",
            path="/",
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    @application.get("/api/devices")
    async def devices(request: Request) -> dict[str, Any]:
        active_settings: Settings = request.app.state.settings
        if not _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            raise HTTPException(status_code=401, detail="Sign in to view GPS data")
        return {"devices": active_settings.device_ids}

    @application.get("/api/latest")
    async def latest(request: Request, device: str | None = None) -> dict[str, Any]:
        active_settings: Settings = request.app.state.settings
        if not _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            raise HTTPException(status_code=401, detail="Sign in to view GPS data")
        device_ids = _resolve_devices(active_settings, device)
        # Influx keeps one table per series, so this yields the newest fix of each.
        query = (
            _flux_base(active_settings, device_ids)
            + '\n|> sort(columns: ["_time"], desc: true)\n|> limit(n: 1)'
        )
        newest: dict[str, dict[str, Any]] = {}
        for fix in await _query_fixes(request, query):
            fix["device"] = fix["device"] or device_ids[0]
            current = newest.get(fix["device"])
            if current is None or fix["time"] > current["time"]:
                newest[fix["device"]] = fix
        overall = max(newest.values(), key=lambda fix: fix["time"], default=None)
        return {
            "device": overall["device"] if overall else device_ids[0],
            "fix": overall,
            "devices": [{"device": device_id, "fix": newest.get(device_id)} for device_id in device_ids],
        }

    @application.get("/api/track")
    async def track(
        request: Request,
        from_time: str | None = Query(default=None, alias="from"),
        to_time: str | None = Query(default=None, alias="to"),
        device: str | None = None,
    ) -> dict[str, Any]:
        active_settings: Settings = request.app.state.settings
        if not _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            raise HTTPException(status_code=401, detail="Sign in to view GPS data")
        device_ids = _resolve_devices(active_settings, device)
        start_text, stop_text = _time_range(from_time, to_time)
        query = (
            f'from(bucket: {_flux_string(active_settings.influx_bucket)})\n'
            f'|> range(start: time(v: {_flux_string(start_text)}), '
            f'stop: time(v: {_flux_string(stop_text)}))\n'
            '|> filter(fn: (r) => r._measurement == "gps" and '
            f'{_device_filter(device_ids)})\n'
            '|> filter(fn: (r) => r._field == "lat" or r._field == "lon" or '
            'r._field == "alt_m" or r._field == "hdop" or r._field == "speed_kmh" or '
            'r._field == "satellites" or r._field == "device_tst_s" or r._field == "device_ts")\n'
            '|> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")\n'
            '|> group()\n'
            '|> sort(columns: ["_time"], desc: false)\n'
            f"|> limit(n: {MAX_TRACK_RECORDS + 1})"
        )
        fixes = await _query_fixes(request, query)
        if len(fixes) > MAX_TRACK_RECORDS:
            raise HTTPException(
                status_code=422,
                detail="This range contains too many fixes. Choose a shorter period.",
            )

        by_device: dict[str, list[dict[str, Any]]] = {}
        for fix in fixes:
            fix["device"] = fix["device"] or device_ids[0]
            by_device.setdefault(fix["device"], []).append(fix)

        features: list[dict[str, Any]] = []
        for device_id, device_fixes in by_device.items():
            coordinates = [[fix["lon"], fix["lat"]] for fix in device_fixes]
            if len(coordinates) > 1:
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "LineString", "coordinates": coordinates},
                        "properties": {"kind": "route", "device": device_id},
                    }
                )
            for index, fix in enumerate(device_fixes):
                properties = dict(fix)
                properties.update({"kind": "fix", "latest": index == len(device_fixes) - 1})
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Point",
                            "coordinates": [fix["lon"], fix["lat"]],
                        },
                        "properties": properties,
                    }
                )
        return {
            "type": "FeatureCollection",
            "devices": device_ids,
            "features": features,
        }

    @application.get("/api/wifi")
    async def wifi(
        request: Request,
        from_time: str | None = Query(default=None, alias="from"),
        to_time: str | None = Query(default=None, alias="to"),
        device: str | None = None,
    ) -> dict[str, Any]:
        active_settings: Settings = request.app.state.settings
        if not _valid_session(active_settings, request.cookies.get(SESSION_COOKIE)):
            raise HTTPException(status_code=401, detail="Sign in to view GPS data")
        device_ids = _resolve_devices(active_settings, device)
        start_text, stop_text = _time_range(from_time, to_time)
        # One feature per BSSID, placed at its strongest-signal observation,
        # which is the best single estimate of where the access point is.
        query = (
            f'from(bucket: {_flux_string(active_settings.influx_bucket)})\n'
            f'|> range(start: time(v: {_flux_string(start_text)}), '
            f'stop: time(v: {_flux_string(stop_text)}))\n'
            '|> filter(fn: (r) => r._measurement == "wifi" and '
            f'{_device_filter(device_ids)})\n'
            '|> filter(fn: (r) => r._field == "bssid" or r._field == "ssid" or '
            'r._field == "rssi" or r._field == "channel" or r._field == "auth" or '
            'r._field == "wifi6" or r._field == "lat" or r._field == "lon")\n'
            '|> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")\n'
            '|> group(columns: ["bssid"])\n'
            '|> max(column: "rssi")\n'
            '|> group()\n'
            f"|> limit(n: {MAX_WIFI_ACCESS_POINTS + 1})"
        )
        access_points = await _query_records(request, query, _access_point_from_record)
        if len(access_points) > MAX_WIFI_ACCESS_POINTS:
            raise HTTPException(
                status_code=422,
                detail="This range contains too many access points. Choose a shorter period.",
            )
        features = [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [ap["lon"], ap["lat"]]},
                "properties": {**ap, "kind": "access_point"},
            }
            for ap in access_points
            if ap["lat"] is not None and ap["lon"] is not None
        ]
        return {"type": "FeatureCollection", "devices": device_ids, "features": features}

    @application.post("/ingest/gps")
    async def ingest_gps(request: Request) -> JSONResponse:
        active_settings: Settings = request.app.state.settings
        device_id = _device_for_token(active_settings, request.headers.get("authorization", ""))
        if device_id is None:
            raise HTTPException(status_code=401, detail="A valid GPS bearer token is required")

        body = await _read_limited_body(request)
        records = parse_payload(request.headers.get("content-type", ""), body)
        database_path = active_settings.database_path
        connection = _connect(database_path)
        points: list[Point] = []
        duplicates = 0
        try:
            connection.execute("BEGIN IMMEDIATE")
            ingestion_time_ns = time.time_ns()
            for record in records:
                digest = _point_digest(device_id, record)
                existing = connection.execute(
                    "SELECT 1 FROM gps_dedup WHERE digest = ?",
                    (digest,),
                ).fetchone()
                if existing:
                    duplicates += 1
                    continue
                series_key = _series_key(device_id, record)
                point_ns = _point_timestamp(
                    connection,
                    series_key,
                    record,
                    ingestion_time_ns,
                )
                connection.execute(
                    "INSERT INTO gps_dedup (digest, device_id, point_ns) VALUES (?, ?, ?)",
                    (digest, series_key, point_ns),
                )
                points.append(_influx_point(device_id, record, point_ns))

            if points:
                try:
                    await run_in_threadpool(
                        request.app.state.write_api.write,
                        bucket=active_settings.influx_bucket,
                        org=active_settings.influx_org,
                        record=points,
                        write_precision=WritePrecision.NS,
                    )
                except (InfluxDBError, ApiException, UrllibHTTPError) as exc:
                    logger.exception("InfluxDB batch write failed for %s", device_id)
                    raise HTTPException(
                        status_code=503,
                        detail="GPS batch was not stored. The device should retry.",
                    ) from exc
            connection.commit()
        finally:
            connection.close()

        logger.info(
            "Ingested %d new and %d duplicate records from %s",
            len(points),
            duplicates,
            device_id,
        )
        response = JSONResponse(
            {
                "accepted": len(points),
                "duplicates": duplicates,
            }
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    application.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    return application


def _parse_time(value: str | None, default: datetime, field: str) -> datetime:
    if value is None:
        return default
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"{field} must be an ISO-8601 timestamp with a timezone",
        ) from exc
    if parsed.tzinfo is None:
        raise HTTPException(
            status_code=422,
            detail=f"{field} must include a timezone",
        )
    return parsed.astimezone(timezone.utc)


app = create_app()
