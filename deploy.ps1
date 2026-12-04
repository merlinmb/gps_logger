[CmdletBinding()]
param(
    [string]$SshTarget = "pi@homebridge.local",
    [string]$RemoteDirectory = "/home/pi/portainer_data/gps_logger"
)

$ErrorActionPreference = "Stop"

if ($SshTarget -notmatch "^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$") {
    throw "SshTarget must be a user@host value without extra SSH options."
}
if ($RemoteDirectory -notmatch "^/[A-Za-z0-9_./-]+$" -or $RemoteDirectory -match "(^|/)\.\.(/|$)") {
    throw "RemoteDirectory must be an absolute path without parent-directory segments."
}

$projectDirectory = $PSScriptRoot
$envPath = Join-Path $projectDirectory ".env"
$examplePath = Join-Path $projectDirectory ".env.example"
$legacyDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ("gps-logger-" + [guid]::NewGuid().ToString("N"))
$sshArguments = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=10")
$scpArguments = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=10")

function Invoke-RemoteScript {
    param([string]$Script)

    $Script = $Script -replace "`r`n", "`n"
    $encodedScript = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Script))
    $remoteCommand = "echo $encodedScript | base64 -d | sh"
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & ssh.exe @sshArguments $SshTarget $remoteCommand 2>&1
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($exitCode -ne 0) {
        $output | ForEach-Object { Write-Host $_ }
        throw "Remote command failed with exit code $exitCode."
    }
    return @($output | ForEach-Object { "$_" })
}

function Copy-FromRemote {
    param(
        [string]$RemoteFile,
        [string]$LocalFile
    )

    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & scp.exe @scpArguments "${SshTarget}:$RemoteFile" $LocalFile 2>&1 | Out-Null
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($exitCode -ne 0) {
        throw "Could not copy a deployment file from Homebridge."
    }
}

function Copy-ToRemote {
    param(
        [string]$LocalFile,
        [string]$RemoteFile
    )

    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & scp.exe @scpArguments $LocalFile "${SshTarget}:$RemoteFile" 2>&1 | Out-Null
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($exitCode -ne 0) {
        throw "Could not copy a deployment file to Homebridge."
    }
}

function Read-EnvValues {
    param([string[]]$Lines)

    $values = @{}
    foreach ($line in $Lines) {
        if ($line -match "^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$") {
            $values[$matches[1]] = $matches[2].Trim()
        }
    }
    return $values
}

function Set-EnvValue {
    param(
        [System.Collections.Generic.List[string]]$Lines,
        [string]$Name,
        [string]$Value
    )

    if ($Value -match "[\r\n]") {
        throw "Invalid newline in environment variable $Name."
    }

    $pattern = "^\s*" + [regex]::Escape($Name) + "\s*="
    for ($index = 0; $index -lt $Lines.Count; $index++) {
        if ($Lines[$index] -match $pattern) {
            $Lines[$index] = "$Name=$Value"
            return
        }
    }
    $Lines.Add("$Name=$Value")
}

function New-HexSecret {
    param([int]$ByteCount = 32)

    $bytes = New-Object byte[] $ByteCount
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
        return [BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant()
    }
    finally {
        $generator.Dispose()
        [Array]::Clear($bytes, 0, $bytes.Length)
    }
}

function Protect-LocalEnvFile {
    $identity = $env:USERNAME
    if ($env:USERDOMAIN) {
        $identity = "$env:USERDOMAIN\$env:USERNAME"
    }
    & icacls.exe $envPath /inheritance:r /grant:r "${identity}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Could not restrict access to the local .env file."
    }
}

try {
    if (-not (Test-Path -LiteralPath $envPath)) {
        Copy-Item -LiteralPath $examplePath -Destination $envPath
    }

    $target = $RemoteDirectory.Replace("'", "")
    $prepareScript = @'
set -eu
target='__REMOTE_DIRECTORY__'
if [ -d "$target/.git" ]; then
    git -C "$target" pull --ff-only origin main >/dev/null
else
    mkdir -p "$(dirname "$target")"
    if [ -e "$target" ] && [ -n "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
        echo "Deployment path exists and is not an empty Git checkout." >&2
        exit 1
    fi
    git clone --branch main --single-branch https://github.com/merlinmb/gps_logger.git "$target" >/dev/null
fi
for name in gps_admin_username gps_admin_password gps_ingest_token gps_session_secret influx_admin_username influx_admin_password influx_admin_token influx_api_token; do
    if test -s "$target/secrets/$name"; then
        printf 'LEGACY:%s\n' "$name"
    fi
done
'@
    $prepareScript = $prepareScript.Replace("__REMOTE_DIRECTORY__", $target)
    $prepareOutput = Invoke-RemoteScript $prepareScript
    $legacyNames = @(
        $prepareOutput |
            Where-Object { $_ -match "^LEGACY:" } |
            ForEach-Object { $_.Substring(7) }
    )

    $envLines = [System.Collections.Generic.List[string]]::new()
    foreach ($line in [System.IO.File]::ReadAllLines($envPath)) {
        $envLines.Add($line)
    }
    $envValues = Read-EnvValues $envLines.ToArray()

    $legacyMap = @{
        gps_admin_username = "GPS_ADMIN_USERNAME"
        gps_admin_password = "GPS_ADMIN_PASSWORD"
        gps_ingest_token = "GPS_INGEST_TOKEN"
        gps_session_secret = "GPS_SESSION_SECRET"
        influx_admin_username = "INFLUX_ADMIN_USERNAME"
        influx_admin_password = "INFLUX_ADMIN_PASSWORD"
        influx_admin_token = "INFLUX_ADMIN_TOKEN"
        influx_api_token = "INFLUX_TOKEN"
    }
    if ($legacyNames.Count -gt 0) {
        New-Item -ItemType Directory -Path $legacyDirectory | Out-Null
        foreach ($name in $legacyNames) {
            $legacyFile = Join-Path $legacyDirectory $name
            Copy-FromRemote "$RemoteDirectory/secrets/$name" $legacyFile
            $key = $legacyMap[$name]
            if ([string]::IsNullOrWhiteSpace($envValues[$key])) {
                $legacyValue = [System.IO.File]::ReadAllText($legacyFile).Trim()
                Set-EnvValue $envLines $key $legacyValue
                $envValues[$key] = $legacyValue
            }
        }
    }

    $defaults = @{
        GPS_ADMIN_USERNAME = "gps-admin"
        GPS_ADMIN_PASSWORD = (New-HexSecret)
        GPS_INGEST_TOKEN = (New-HexSecret)
        GPS_EXTRA_DEVICES = "m5-plus2-01=" + (New-HexSecret)
        GPS_SESSION_SECRET = (New-HexSecret)
        GPS_BIND_ADDRESS = "192.168.1.99"
        INFLUX_ADMIN_USERNAME = "gps-influx-admin"
        INFLUX_ADMIN_PASSWORD = (New-HexSecret)
        INFLUX_ADMIN_TOKEN = (New-HexSecret)
        INFLUX_TOKEN = ""
    }
    foreach ($key in $defaults.Keys) {
        if ([string]::IsNullOrWhiteSpace($envValues[$key])) {
            if ($key -eq "INFLUX_TOKEN") {
                Set-EnvValue $envLines $key ""
                $envValues[$key] = ""
            }
            else {
                Set-EnvValue $envLines $key $defaults[$key]
                $envValues[$key] = $defaults[$key]
            }
        }
    }

    $minimumLengths = @{
        GPS_ADMIN_PASSWORD = 16
        GPS_INGEST_TOKEN = 32
        GPS_SESSION_SECRET = 32
        INFLUX_ADMIN_TOKEN = 32
        INFLUX_TOKEN = 32
    }
    foreach ($name in $legacyNames) {
        $key = $legacyMap[$name]
        if ($minimumLengths.ContainsKey($key) -and $envValues[$key].Length -lt $minimumLengths[$key]) {
            $legacyFile = Join-Path $legacyDirectory $name
            $legacyValue = [System.IO.File]::ReadAllText($legacyFile).Trim()
            Set-EnvValue $envLines $key $legacyValue
            $envValues[$key] = $legacyValue
        }
    }
    foreach ($key in $minimumLengths.Keys) {
        if ($envValues[$key].Length -lt $minimumLengths[$key]) {
            throw "$key must contain at least $($minimumLengths[$key]) characters."
        }
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($envPath, (($envLines -join "`n") + "`n"), $utf8NoBom)
    Protect-LocalEnvFile
    Copy-ToRemote $envPath "$RemoteDirectory/.env"

    $deployScript = @'
set -eu
target='__REMOTE_DIRECTORY__'
cd "$target"
chmod 600 .env
get_env() {
    awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' .env
}
data_dir=$(get_env GPS_DATA_DIR)
org=$(get_env INFLUX_ORG)
bucket=$(get_env INFLUX_BUCKET)
app_port=$(get_env GPS_APP_PORT)
bind_address=$(get_env GPS_BIND_ADDRESS)
mkdir -p "$data_dir/influxdb2" "$data_dir/influx-config" "$data_dir/state"
docker compose up -d influxdb
status=starting
for attempt in $(seq 1 36); do
    container=$(docker compose ps -q influxdb)
    if [ -n "$container" ]; then
        status=$(docker inspect --format='{{.State.Health.Status}}' "$container" 2>/dev/null || true)
    fi
    if [ "$status" = healthy ]; then
        break
    fi
    sleep 5
done
if [ "$status" != healthy ]; then
    echo "InfluxDB did not become healthy; inspect docker compose logs influxdb." >&2
    exit 1
fi

if [ -z "$(get_env INFLUX_TOKEN)" ]; then
    bucket_json=$(docker compose exec -T influxdb influx bucket list --org "$org" --name "$bucket" --json)
    bucket_id=$(printf '%s' "$bucket_json" | python3 -c 'import json,sys; items=json.load(sys.stdin); matches=[item for item in items if item.get("name") == sys.argv[1]]; print(matches[0]["id"] if len(matches) == 1 else "")' "$bucket")
    if [ -z "$bucket_id" ]; then
        echo "Could not find exactly one configured InfluxDB bucket." >&2
        exit 1
    fi
    auth_json=$(docker compose exec -T influxdb influx auth create --org "$org" --read-bucket "$bucket_id" --write-bucket "$bucket_id" --description "GPS Logger app" --json)
    printf '%s' "$auth_json" | python3 -c 'import json,pathlib,sys; value=json.load(sys.stdin); value=value[0] if isinstance(value,list) else value; token=value.get("token",""); path=pathlib.Path(".env"); lines=path.read_text().splitlines(); found=any(line.startswith("INFLUX_TOKEN=") for line in lines); lines=["INFLUX_TOKEN="+token if line.startswith("INFLUX_TOKEN=") else line for line in lines]; (path.write_text("\n".join(lines)+"\n") if token and found else sys.exit("InfluxDB did not return a scoped token or .env has no INFLUX_TOKEN setting."))'
    chmod 600 .env
fi

docker compose up -d --build --force-recreate app
status=starting
for attempt in $(seq 1 36); do
    container=$(docker compose ps -q app)
    if [ -n "$container" ]; then
        status=$(docker inspect --format='{{.State.Health.Status}}' "$container" 2>/dev/null || true)
    fi
    if [ "$status" = healthy ]; then
        break
    fi
    sleep 5
done
if [ "$status" != healthy ]; then
    echo "GPS Logger did not become healthy; inspect docker compose logs app." >&2
    docker compose ps >&2
    exit 1
fi
curl -fsS "http://$bind_address:$app_port/healthz" >/dev/null
auth_status=$(curl -sS -o /dev/null -w '%{http_code}' "http://$bind_address:$app_port/api/latest")
if [ "$auth_status" != 401 ]; then
    echo "Unauthenticated GPS API check failed." >&2
    exit 1
fi
for name in gps_admin_username gps_admin_password gps_ingest_token gps_session_secret influx_admin_username influx_admin_password influx_admin_token influx_api_token; do
    rm -f "secrets/$name"
done
rmdir secrets 2>/dev/null || true
echo "GPS Logger is healthy on $bind_address:$app_port; unauthenticated API access is rejected."
docker compose ps
'@
    $deployScript = $deployScript.Replace("__REMOTE_DIRECTORY__", $target)
    $null = Invoke-RemoteScript $deployScript

    Copy-FromRemote "$RemoteDirectory/.env" $envPath
    Protect-LocalEnvFile
    Write-Host "Deployment completed. The local .env contains the generated credentials and is excluded from Git."
}
finally {
    if (Test-Path -LiteralPath $legacyDirectory) {
        Remove-Item -LiteralPath $legacyDirectory -Recurse -Force
    }
}
