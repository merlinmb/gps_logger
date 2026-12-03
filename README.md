# GPS Logger

A private, self-hosted GPS map for the XIAO ESP32-C6 logger. The browser uses
MapLibre with the OpenFreeMap dark style. FastAPI validates and stores uploads
in InfluxDB; the map never connects to InfluxDB directly.

## Services and data

- Nginx terminates HTTPS and proxies requests to the app through its
  Homebridge LAN address.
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
router forwarding for TCP ports 80 and 443 to Nginx. `homebridge.local` is not
a public DNS name. InfluxDB is not exposed. The app listens on the configured
Homebridge LAN address for the reverse proxy; do not forward its port 8765
from the router or use it as a public endpoint.

Run deployment from this repository on Windows PowerShell:

```powershell
.\deploy.ps1
```

The script creates a local `.env` from `.env.example` when needed, generates
missing credentials, and copies that ignored file to
`pi@homebridge.local:/home/pi/portainer_data/gps_logger`. It updates the Pi's
checkout from the latest `main`, starts InfluxDB, creates a GPS-bucket-scoped
API token on first setup, then rebuilds and recreates the app container. It
copies the completed `.env` back to this machine without printing its values.
On the existing deployment, it first migrates the values from the legacy
`secrets/` files into `.env`; after a healthy deployment those old files are
removed.

Keep the local `.env` in a password manager or another protected backup.
It contains the admin password, device upload token, InfluxDB credentials,
and session secret. `.env` and `secrets/` are excluded from Git; the script
restricts the local file to your Windows account and sets the Pi copy to
mode `600`. Do not share or commit it. Changing the InfluxDB admin token in
`.env` does not rotate the token of an already initialized database; keep
the generated value backed up.

To deploy to a different SSH host or location:

```powershell
.\deploy.ps1 -SshTarget pi@homebridge.local -RemoteDirectory /home/pi/portainer_data/gps_logger
```

After deployment, check the services with
`ssh pi@homebridge.local "cd /home/pi/portainer_data/gps_logger && docker compose ps"`.
In Nginx Proxy Manager, set the Forward Hostname/IP to `192.168.1.99`, the
Forward Port to `8765`, and the scheme to `http` for both GPS hostnames. The
Pi address must match `GPS_BIND_ADDRESS` in `.env`. Preserve the original
client address and HTTPS scheme in forwarded headers. A plain Nginx location
block would use:
In the HTTPS server block for `gps.mgbeets.com`, proxy requests to the
loopback-only app port and preserve the original client address and scheme:

```nginx
location / {
    client_max_body_size 2m;
    proxy_pass http://192.168.1.99:8765;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

The host Nginx owns public ports 80 and 443; keep router port forwarding
limited to those ports. The map uses OpenFreeMap's public tile service; map
requests go directly from the browser to that service.

## Device configuration

Set the logger's endpoint URL to:

```text
https://gps.mgbeets.com/ingest/gps
```

Do not use the bare host URL: `/` serves the web app, while `/ingest/gps` is the
authenticated GPS upload endpoint.

Set the payload format to `owntracks` (JSON Lines) or `json`, and set the
bearer token to the value of `GPS_INGEST_TOKEN` in the local `.env`. The token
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

Deployment validation on the host (the deploy script handles these steps):

```sh
docker compose --env-file .env config --quiet
docker compose up -d --build --force-recreate app
```
