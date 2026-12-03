# GPS Logger

A private, self-hosted GPS map for the XIAO ESP32-C6 logger. The browser uses
MapLibre with the OpenFreeMap dark style. FastAPI validates and stores uploads
in InfluxDB; the map never connects to InfluxDB directly.

## Services and data

- Nginx terminates HTTPS and proxies requests to the app through a loopback-only
  host port.
- The API accepts OwnTracks-style JSON Lines and JSON arrays at
  `POST /ingest/gps`.
- InfluxDB 2.x is reachable only on the private Compose network.
- A SQLite database stores upload deduplication keys and short-lived,
  one-way-hashed login rate-limit keys.
- Persistent data lives below `/home/pi/portainer_data/gps_logger`:
  `influxdb2`, `influx-config`, and `state`.

The configured `GPS_DEVICE_ID` is the server-assigned device identity. It is
not derived from the payload's `tid`, which is not unique across trackers.
Give every tracker a distinct identity and upload token before adding more
devices.

## Public deployment on the Raspberry Pi

Public access requires a real DNS name, an HTTPS virtual host in Nginx, and
router forwarding for TCP ports 80 and 443. `homebridge.local` is not a
public DNS name. Do not expose the API or InfluxDB ports directly, and do not
use plain HTTP for public access.

Copy this project to `/home/pi/portainer_data/gps_logger` on
`pi@homebridge.local`, then run the following there:

```sh
cd /home/pi/portainer_data/gps_logger
cp .env.example .env
```

Edit `.env` to keep `GPS_DATA_DIR=/home/pi/portainer_data/gps_logger`, set
`GPS_APP_PORT` to an unused port, and set `PUID`/`PGID` to the values from
`id -u pi` and `id -g pi`. The app port is bound to `127.0.0.1` only. Create
secret files before starting Compose. Use a unique random token for device
ingestion and a different random value for the session-signing secret:

```sh
mkdir -p secrets
printf '%s\n' 'gps-admin' > secrets/gps_admin_username
openssl rand -base64 32 > secrets/gps_admin_password
openssl rand -hex 32 > secrets/gps_ingest_token
openssl rand -hex 32 > secrets/gps_session_secret
printf '%s\n' 'gps-influx-admin' > secrets/influx_admin_username
openssl rand -base64 32 > secrets/influx_admin_password
openssl rand -hex 32 > secrets/influx_admin_token
touch secrets/influx_api_token
chmod 600 secrets/*
mkdir -p influxdb2 influx-config state
```

Set a memorable, unique admin password instead of leaving the generated value
as an unknown random string. Store it in a password manager and keep the
`secrets/` directory readable only by the server administrator. Never commit
`.env` or `secrets/`.

Start InfluxDB first, then create an API token restricted to the GPS bucket.
The InfluxDB operator token stays inside the database container and is not
given to the web API:

```sh
docker compose up -d influxdb
docker compose exec influxdb influx bucket list --org gps-logger --name gps
```

Copy the bucket ID from the output, then create a token that can only read and
write that bucket:

```sh
docker compose exec influxdb influx auth create \
  --org gps-logger \
  --read-bucket <bucket-id> \
  --write-bucket <bucket-id>
```

Save the generated token in `secrets/influx_api_token`, then start the app:

```sh
chmod 600 secrets/influx_api_token
docker compose up -d --build app
```

Check startup with `docker compose ps` and `docker compose logs app influxdb`.
In the HTTPS server block for `gps.mgbeets.com`, proxy requests to the
loopback-only app port and preserve the original client address and scheme:

```nginx
location / {
    client_max_body_size 2m;
    proxy_pass http://127.0.0.1:8765;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

The host Nginx owns public ports 80 and 443; the Compose app port must remain
loopback-only. The map uses OpenFreeMap's public tile service; map requests go
directly from the browser to that service.

If configuring this in Portainer, deploy the Compose project from this
directory, provide the `.env` values, and ensure the secret files and
persistent directories exist on the host first. Configure the app with the
bucket-scoped `influx_api_token`, never the InfluxDB operator token.

## Device configuration

Set the logger's endpoint URL to:

```text
https://gps.mgbeets.com/ingest/gps
```

Set the payload format to `owntracks` (JSON Lines) or `json`, and set the
bearer token to the exact contents of `secrets/gps_ingest_token`. The token
is mandatory. A request is acknowledged only after the whole valid batch has
been written to InfluxDB. Repeated uploads are deduplicated durably.

The firmware currently accepts HTTPS without validating the certificate.
Keep the device on a trusted network until certificate verification is added
to the firmware.

## Browser and API

- `GET /api/latest` returns the latest fix for the configured device.
- `GET /api/track?from=<ISO-time>&to=<ISO-time>` returns a GeoJSON
  `FeatureCollection` for the requested interval, ordered by time. Point
  coordinates are `[longitude, latitude]`.
- Both read endpoints require a signed, HTTP-only, secure, same-site session
  cookie created by a valid username and password login.
- Failed login attempts are rate-limited per client address. GPS reads are
  never served to unauthenticated users.
- `POST /ingest/gps` requires `Authorization: Bearer <GPS_INGEST_TOKEN>`.
- The request limit is 1 MiB and 5,000 records. Invalid records reject the
  entire batch; the device can safely retry it.
- GPS `acc` is stored and labelled as HDOP, not metres. GPS `vac` is stored
  and labelled as km/h.
- Valid Unix `tst` values determine event time. Smaller uptime values use
  server ingestion time; the original device time is retained as a field.
  Distinct fixes sharing a second receive stable nanosecond offsets, while
  retries reuse the persisted point timestamp.

InfluxDB and the API's deduplication database are stored on disk, but this
does not replace backups. Back up `influxdb2`, `influx-config`, and `state`
with the services stopped or with a consistent database snapshot.

## Local checks

```sh
python -m pip install -r requirements-dev.txt
python -m pytest
```

Deployment validation on the host:

```sh
docker compose config --quiet
docker compose up -d --build
```
