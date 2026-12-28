"use strict";

const rangeDurations = { "24h": 24 * 60 * 60 * 1000, "7d": 7 * 86400000, "30d": 30 * 86400000 };
// A silence longer than this starts a new trip.
const tripGapMs = 10 * 60 * 1000;
// Playback gives every fix the same screen time, so gaps between trips are skipped.
const playbackMsPerFix = 100;
const playbackMinMs = 10_000;
const playbackMaxMs = 60_000;
const timelineBuckets = 48;
const rangeButtons = [...document.querySelectorAll("[data-range]")];
const layersButton = document.querySelector("#layers-button");
const layersMenu = document.querySelector("#layers-menu");
const apToggle = document.querySelector("#ap-toggle");
const gpsToggle = document.querySelector("#gps-toggle");
const tagToggle = document.querySelector("#tag-toggle");
const devicePicker = document.querySelector("#device-picker");
const deviceSelect = document.querySelector("#device-select");
const heatmapToggles = [...document.querySelectorAll("[data-heatmap]")];
const heatmapLegend = document.querySelector("#heatmap-legend");
const refreshButton = document.querySelector("#refresh-button");
const logoutButton = document.querySelector("#logout-button");
const trackSummary = document.querySelector("#track-summary");
const statFixes = document.querySelector("#stat-fixes");
const statDistance = document.querySelector("#stat-distance");
const statDuration = document.querySelector("#stat-duration");
const statAccessPoints = document.querySelector("#stat-access-points");
const detailsPanel = document.querySelector("#details-panel");
const sheetToggle = document.querySelector("#sheet-toggle");
const tabs = [...document.querySelectorAll("[data-tab]")];
const panels = [...document.querySelectorAll("[data-panel]")];
const deviceFixes = document.querySelector("#device-fixes");
const fixState = document.querySelector("#fix-state");
const tripList = document.querySelector("#trip-list");
const tripsState = document.querySelector("#trips-state");
const apSearch = document.querySelector("#ap-search");
const apState = document.querySelector("#ap-state");
const apList = document.querySelector("#ap-list");
const historyFixes = document.querySelector("#history-fixes");
const historyCount = document.querySelector("#history-count");
const timeline = document.querySelector("#timeline");
const timelineBars = document.querySelector("#timeline-bars");
const timelineScale = document.querySelector("#timeline-scale");
const timelineStart = document.querySelector("#timeline-start");
const timelineEnd = document.querySelector("#timeline-end");
const timelineAll = document.querySelector("#timeline-all");
const playbackToggle = document.querySelector("#playback-toggle");
const playbackScrub = document.querySelector("#playback-scrub");
const playbackTime = document.querySelector("#playback-time");
const mapMessage = document.querySelector("#map-message");
const mapError = document.querySelector("#map-error");
const checkedAt = document.querySelector("#checked-at");
const maplibreStatus = document.querySelector("#maplibre-status");
let selectedRange = new URLSearchParams(location.search).get("range");
if (!Object.hasOwn(rangeDurations, selectedRange)) selectedRange = "24h";
// null means every device.
let selectedDevice = new URLSearchParams(location.search).get("device");
let deviceIds = [];
let showAccessPoints = true;
let showGps = true;
let showTags = true;
const heatmapModes = new Set();
const heatmapLayers = { gps: "heat-gps", ap: "heat-ap", signal: "heat-signal", tag: "heat-tag" };
const heatmapScales = { gps: ["Few", "Many"], ap: ["Few", "Many"], signal: ["Weak", "Strong"], tag: ["Few", "Many"] };
const heatmapNames = { gps: "GPS", ap: "AP density", signal: "AP signal", tag: "Find My" };
// Newbury, UK: shown until the first fixes arrive.
const defaultCenter = [-1.3233, 51.4014];
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

let map;
let mapReady = false;
let fittedRoute = false;
let requestInFlight = false;
let trackPoints = [];
let trips = [];
let activeTrip = null;
let accessPoints = [];
let accessPointError = "";
// The last /api/wifi response, reused by refreshes that skip access points.
let lastWifi = null;
let accessPointsLoadedAt = null;
// Fixes per device, oldest first, for playback, each with its time in ms.
let playbackFixes = new Map();
// Times of every fix from all devices, oldest first; the playhead steps through these.
let playbackTimes = [];
let playbackDurationMs = playbackMinMs;
let playhead = 1;
let playbackActive = false;
let playing = false;
let lastTick = 0;

function colorAsRgb(tokenName) {
  const token = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
  const match = token.match(/^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)(?:\s*\/[^)]*)?\)$/i);
  if (!match) throw new Error(`Unexpected map color token: ${tokenName}`);
  const lightness = Number(match[1]) / 100;
  const chroma = Number(match[2]);
  const hue = (Number(match[3]) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3);
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const channels = linear.map((channel) => {
    const srgb = channel <= 0.0031308 ? 12.92 * channel : 1.055 * Math.pow(channel, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, srgb)) * 255);
  });
  return `rgb(${channels.join(", ")})`;
}

function formatNumber(value, digits = 1) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value);
}

function formatTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Unknown time";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function formatClock(value) {
  return new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(value);
}

function formatAxisTime(date) {
  const options = selectedRange === "24h" ? { timeStyle: "short" } : { dateStyle: "medium" };
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function formatDayHeading(date) {
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(date);
}

function formatDuration(milliseconds) {
  const minutes = Math.round(milliseconds / 60000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

function formatRelative(value) {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000);
  for (const [unit, size] of [["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (Math.abs(seconds) >= size) return relativeFormat.format(Math.round(seconds / size), unit);
  }
  return relativeFormat.format(0, "second");
}

function signalQuality(hdop) {
  const value = Number(hdop);
  if (!Number.isFinite(value)) return { label: "Unknown", tone: "unknown" };
  if (value <= 1) return { label: "Good", tone: "good" };
  if (value <= 2) return { label: "Fair", tone: "fair" };
  return { label: "Poor", tone: "poor" };
}

function signalPercent(rssi) {
  // -95 dBm is the weakest useful signal, -35 dBm is close to full strength.
  return Math.round(Math.min(100, Math.max(0, ((Number(rssi) + 95) / 60) * 100)));
}

function distanceKm(from, to) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRadians(to[1] - from[1]);
  const dLon = toRadians(to[0] - from[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(from[1])) * Math.cos(toRadians(to[1])) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function statList(items) {
  const list = document.createElement("dl");
  list.className = "stat-list";
  for (const [label, value] of items) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = value;
    row.append(term, detail);
    list.append(row);
  }
  return list;
}

function setSelectedRange(range, updateHistory = true) {
  if (!Object.hasOwn(rangeDurations, range)) return;
  selectedRange = range;
  for (const button of rangeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.range === range));
  }
  if (updateHistory) {
    const url = new URL(location.href);
    url.searchParams.set("range", range);
    history.pushState({ range }, "", url);
  }
  loadGpsData(true);
}

function setSelectedDevice(device) {
  selectedDevice = device || null;
  const url = new URL(location.href);
  if (selectedDevice) url.searchParams.set("device", selectedDevice);
  else url.searchParams.delete("device");
  history.replaceState(history.state, "", url);
  fittedRoute = false;
  loadGpsData(true);
}

async function loadDevices() {
  try {
    const { devices } = await requestJson("/api/devices");
    deviceIds = devices;
    if (!devices.includes(selectedDevice)) selectedDevice = null;
    deviceSelect.replaceChildren(
      new Option("All devices", "", false, selectedDevice === null),
      ...devices.map((device) => new Option(device, device, false, device === selectedDevice)),
    );
    devicePicker.hidden = devices.length < 2;
  } catch {
    selectedDevice = null;
  }
}

function setLayersOpen(open) {
  layersMenu.hidden = !open;
  layersButton.setAttribute("aria-expanded", String(open));
}

function setAccessPointVisibility(visible) {
  showAccessPoints = visible;
  apToggle.checked = visible;
  if (!mapReady) return;
  for (const layer of ["wifi-aps", "wifi-ap-labels"]) {
    map.setLayoutProperty(layer, "visibility", visible ? "visible" : "none");
  }
}

// Find My sightings come from passing Apple devices, not from the tracker's GPS receiver.
function isSighting(properties) {
  return properties.source === "findmy";
}

function setGpsVisibility(visible) {
  showGps = visible;
  gpsToggle.checked = visible;
  if (!mapReady) return;
  for (const layer of ["gps-route", "gps-fixes"]) {
    map.setLayoutProperty(layer, "visibility", visible ? "visible" : "none");
  }
  updatePlaybackLayers(playheadTime(playhead));
}

function setTagVisibility(visible) {
  showTags = visible;
  tagToggle.checked = visible;
  if (!mapReady) return;
  for (const layer of ["tag-route", "tag-sightings"]) {
    map.setLayoutProperty(layer, "visibility", visible ? "visible" : "none");
  }
  updatePlaybackLayers(playheadTime(playhead));
}

function setHeatmap(mode, visible) {
  if (!Object.hasOwn(heatmapLayers, mode)) return;
  if (visible) heatmapModes.add(mode);
  else heatmapModes.delete(mode);
  heatmapLegend.hidden = heatmapModes.size === 0;
  heatmapLegend.replaceChildren();
  for (const key of Object.keys(heatmapLayers)) {
    if (!heatmapModes.has(key)) continue;
    const [low, high] = heatmapScales[key];
    const name = document.createElement("span");
    name.className = "legend__name";
    name.textContent = heatmapNames[key];
    const ramp = document.createElement("span");
    ramp.className = "legend__ramp";
    ramp.dataset.mode = key;
    ramp.setAttribute("aria-hidden", "true");
    const lowLabel = document.createElement("span");
    lowLabel.textContent = low;
    const highLabel = document.createElement("span");
    highLabel.textContent = high;
    heatmapLegend.append(name, lowLabel, ramp, highLabel);
  }
  if (!mapReady) return;
  map.setLayoutProperty(heatmapLayers[mode], "visibility", visible ? "visible" : "none");
}

function setTab(name) {
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of panels) panel.hidden = panel.dataset.panel !== name;
}

function deviceColor(device) {
  const colors = [colorAsRgb("--color-accent"), colorAsRgb("--color-success"), "rgb(214, 112, 196)", "rgb(72, 196, 196)"];
  return colors[Math.max(0, deviceIds.indexOf(device)) % colors.length];
}

function deviceColorExpression() {
  if (!deviceIds.length) return deviceColor(null);
  return ["match", ["get", "device"], ...deviceIds.flatMap((device) => [device, deviceColor(device)]), deviceColor(null)];
}

function setLatestFixes(entries) {
  deviceFixes.replaceChildren();
  fixState.hidden = entries.some((entry) => entry.fix);
  if (!fixState.hidden) {
    fixState.className = "fix-state fix-state--empty";
    fixState.textContent = "No GPS fix has reached the server yet.";
  }
  for (const { device, fix } of entries) {
    const card = document.createElement("section");
    card.className = "device-fix";
    const head = document.createElement("div");
    head.className = "device-fix__head";
    const heading = document.createElement("h2");
    heading.className = "device-fix__name";
    const swatch = document.createElement("span");
    swatch.className = "device-swatch";
    swatch.setAttribute("aria-hidden", "true");
    swatch.style.background = deviceColor(device);
    heading.append(swatch, device);
    head.append(heading);
    const status = document.createElement("p");
    status.className = "device-fix__status";
    card.append(head, status);
    if (!fix) {
      status.textContent = "No fix has reached the server yet.";
      deviceFixes.append(card);
      continue;
    }
    const sighting = isSighting(fix);
    const quality = signalQuality(fix.hdop);
    const badge = document.createElement("span");
    if (sighting) {
      badge.className = "badge badge--unknown";
      badge.textContent = "Find My";
      badge.title = "Seen by a passing Apple device";
    } else {
      badge.className = `badge badge--${quality.tone}`;
      badge.textContent = quality.tone === "unknown" ? "Unknown fix" : `${quality.label} fix`;
      badge.title = `HDOP ${formatNumber(fix.hdop, 2)}`;
    }
    head.append(badge);
    status.textContent = `${sighting ? "Last seen" : "Last fix"} ${formatRelative(fix.time)}`;
    const list = document.createElement("dl");
    list.className = "fix-data";
    const rows = [
      ["fix-data__wide", "Position", `${Number(fix.lat).toFixed(6)}, ${Number(fix.lon).toFixed(6)}`],
      ...(sighting
        ? [["fix-data__wide", "Accuracy", `Within about ${formatNumber(fix.accuracy_m, 0)} m`]]
        : [
          ["", "Altitude", `${formatNumber(fix.alt_m)} m`],
          ["", "Speed", `${formatNumber(fix.speed_kmh)} km/h`],
          ["", "HDOP", formatNumber(fix.hdop, 2)],
          ["", "Satellites", String(fix.satellites)],
        ]),
      ["fix-data__wide", "Recorded", formatTimestamp(fix.time)],
    ];
    for (const [className, label, value] of rows) {
      const row = document.createElement("div");
      if (className) row.className = className;
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = label;
      detail.textContent = value;
      row.append(term, detail);
      list.append(row);
    }
    const show = document.createElement("button");
    show.type = "button";
    show.className = "button button--quiet device-fix__show";
    show.textContent = "Show on map";
    show.addEventListener("click", () => {
      if (mapReady) map.jumpTo({ center: [fix.lon, fix.lat], zoom: Math.max(map.getZoom(), 15) });
    });
    card.append(list, show);
    deviceFixes.append(card);
  }
}

// Two loggers can share a device's token, so the tracker ID keeps their tracks apart.
function loggerKey(properties) {
  return JSON.stringify([properties.device, properties.tid]);
}

function buildTrips(points) {
  // Fixes arrive oldest first, so each logger's list is already in time order.
  const byLogger = new Map();
  for (const feature of points) {
    // Sightings are too sparse and imprecise to give a trip, distance or speed.
    if (isSighting(feature.properties)) continue;
    const key = loggerKey(feature.properties);
    if (!byLogger.has(key)) byLogger.set(key, []);
    byLogger.get(key).push(feature);
  }
  const built = [];
  for (const fixes of byLogger.values()) {
    const { device } = fixes[0].properties;
    let current = [];
    for (const fix of fixes) {
      const last = current[current.length - 1];
      if (last && new Date(fix.properties.time) - new Date(last.properties.time) > tripGapMs) {
        built.push(summarizeTrip(device, current));
        current = [];
      }
      current.push(fix);
    }
    if (current.length) built.push(summarizeTrip(device, current));
  }
  return built.sort((a, b) => b.end - a.end);
}

function summarizeTrip(device, fixes) {
  let distance = 0;
  let topSpeed = 0;
  fixes.forEach((fix, index) => {
    if (index) distance += distanceKm(fixes[index - 1].geometry.coordinates, fix.geometry.coordinates);
    topSpeed = Math.max(topSpeed, Number(fix.properties.speed_kmh) || 0);
  });
  return {
    device,
    fixes,
    distance,
    topSpeed,
    start: new Date(fixes[0].properties.time),
    end: new Date(fixes[fixes.length - 1].properties.time),
  };
}

function setTrips(points) {
  trips = buildTrips(points);
  activeTrip = null;
  tripList.replaceChildren();
  tripsState.textContent = trips.length
    ? "A trip ends after the logger is silent for more than 10 minutes."
    : points.some((feature) => isSighting(feature.properties))
      ? "No trips in this period. Find My sightings are listed under Fixes."
      : "No trips in this period.";
  let dayKey = null;
  let dayList = null;
  for (const trip of trips) {
    const key = trip.start.toDateString();
    if (key !== dayKey) {
      dayKey = key;
      const heading = document.createElement("h3");
      heading.className = "day-heading";
      heading.textContent = formatDayHeading(trip.start);
      dayList = document.createElement("ol");
      dayList.className = "day-list";
      tripList.append(heading, dayList);
    }
    const item = document.createElement("li");
    const button = document.createElement("button");
    const title = document.createElement("span");
    title.className = "trip__title";
    const time = document.createElement("span");
    time.textContent = `${formatClock(trip.start)} to ${formatClock(trip.end)}`;
    title.append(time);
    if (deviceIds.length > 1) {
      const device = document.createElement("span");
      device.className = "trip__device";
      device.textContent = trip.device;
      title.append(device);
    }
    button.type = "button";
    button.className = "trip";
    button.setAttribute("aria-pressed", "false");
    button.append(
      title,
      statList([
        ["Distance", `${formatNumber(trip.distance)} km`],
        ["Duration", formatDuration(trip.end - trip.start)],
        ["Top speed", `${formatNumber(trip.topSpeed)} km/h`],
        ["Fixes", formatNumber(trip.fixes.length, 0)],
      ]),
    );
    button.addEventListener("click", () => selectTrip(trip, button));
    item.append(button);
    dayList.append(item);
  }
}

function selectTrip(trip, button) {
  activeTrip = trip;
  for (const other of tripList.querySelectorAll(".trip")) {
    other.setAttribute("aria-pressed", String(other === button));
  }
  if (mapReady) fitToPoints(trip.fixes, 400);
}

function setStats(points) {
  statFixes.textContent = formatNumber(points.length, 0);
  statDistance.textContent = `${formatNumber(trips.reduce((sum, trip) => sum + trip.distance, 0))} km`;
  statDuration.textContent = formatDuration(trips.reduce((sum, trip) => sum + (trip.end - trip.start), 0));
}

function setHistory(points) {
  historyFixes.replaceChildren();
  const recent = points.slice(-50).reverse();
  historyCount.textContent = !points.length
    ? "No fixes in this period"
    : points.length > recent.length
      ? `Latest ${recent.length} of ${points.length}`
      : `${points.length} in this period`;
  let dayKey = null;
  let dayList = null;
  for (const feature of recent) {
    const date = new Date(feature.properties.time);
    if (date.toDateString() !== dayKey) {
      dayKey = date.toDateString();
      const heading = document.createElement("h3");
      heading.className = "day-heading";
      heading.textContent = formatDayHeading(date);
      dayList = document.createElement("ol");
      dayList.className = "day-list";
      historyFixes.append(heading, dayList);
    }
    const item = document.createElement("li");
    const button = document.createElement("button");
    const time = document.createElement("span");
    const position = document.createElement("span");
    const coordinates = feature.geometry.coordinates;
    button.type = "button";
    button.className = "history-fix";
    time.textContent = selectedDevice
      ? formatClock(date)
      : `${formatClock(date)} ${feature.properties.device}`;
    position.textContent = `${Number(coordinates[1]).toFixed(5)}, ${Number(coordinates[0]).toFixed(5)}`;
    button.append(time, position);
    button.addEventListener("click", () => {
      if (!mapReady) return;
      map.jumpTo({ center: coordinates, zoom: Math.max(map.getZoom(), 14) });
      new maplibregl.Popup({ closeButton: true, maxWidth: "280px" })
        .setLngLat(coordinates)
        .setDOMContent(popupContent(feature.properties))
        .addTo(map);
    });
    item.append(button);
    dayList.append(item);
  }
}

function renderAccessPoints() {
  const query = apSearch.value.trim().toLowerCase();
  const matches = accessPoints
    .filter((feature) => {
      const { ssid, bssid } = feature.properties;
      return !query || (ssid || "").toLowerCase().includes(query) || bssid.includes(query);
    })
    .sort((a, b) => b.properties.rssi - a.properties.rssi);
  apList.replaceChildren();
  statAccessPoints.textContent = accessPointError ? "Unavailable" : formatNumber(accessPoints.length, 0);
  if (accessPointError) {
    apState.textContent = `Access points are unavailable: ${accessPointError}`;
    return;
  }
  const count = query
    ? `${matches.length} of ${accessPoints.length} match`
    : `${accessPoints.length} ${accessPoints.length === 1 ? "access point" : "access points"} in this period`;
  apState.textContent = accessPointsLoadedAt ? `${count}, loaded ${formatClock(accessPointsLoadedAt)}` : count;
  for (const feature of matches) {
    const properties = feature.properties;
    const item = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("span");
    const dbm = document.createElement("span");
    const meta = document.createElement("span");
    const signal = document.createElement("span");
    const level = document.createElement("span");
    button.type = "button";
    button.className = "ap-row";
    name.className = "ap-row__name";
    name.textContent = properties.ssid || "Hidden network";
    dbm.className = "ap-row__dbm";
    dbm.textContent = `${properties.rssi} dBm`;
    meta.className = "ap-row__meta";
    meta.textContent = [
      properties.bssid,
      `channel ${properties.channel}`,
      properties.auth || "Security unknown",
      properties.wifi6 ? "Wi-Fi 6" : "",
    ].filter(Boolean).join(", ");
    signal.className = "signal";
    signal.setAttribute("aria-hidden", "true");
    level.style.width = `${signalPercent(properties.rssi)}%`;
    signal.append(level);
    button.append(name, dbm, meta, signal);
    button.addEventListener("click", () => showAccessPoint(feature));
    item.append(button);
    apList.append(item);
  }
}

function showAccessPoint(feature) {
  if (!mapReady) return;
  const coordinates = feature.geometry.coordinates;
  map.jumpTo({ center: coordinates, zoom: Math.max(map.getZoom(), 15) });
  new maplibregl.Popup({ closeButton: true, maxWidth: "280px" })
    .setLngLat(coordinates)
    .setDOMContent(accessPointPopupContent(feature.properties))
    .addTo(map);
}

function fitToPoints(features, duration = 0) {
  const bounds = new maplibregl.LngLatBounds();
  for (const feature of features) bounds.extend(feature.geometry.coordinates);
  if (bounds.isEmpty()) return;
  if (features.length === 1) {
    map.jumpTo({ center: features[0].geometry.coordinates, zoom: 14 });
  } else {
    map.fitBounds(bounds, { padding: 64, maxZoom: 14, duration });
  }
}

function setTimeline(points, start, stop) {
  timelineBars.replaceChildren();
  timeline.hidden = points.length === 0;
  if (!points.length) return;
  const bucketMs = (stop - start) / timelineBuckets;
  const buckets = Array.from({ length: timelineBuckets }, () => []);
  for (const feature of points) {
    const index = Math.floor((new Date(feature.properties.time) - start) / bucketMs);
    buckets[Math.min(timelineBuckets - 1, Math.max(0, index))].push(feature);
  }
  const busiest = Math.max(...buckets.map((bucket) => bucket.length));
  buckets.forEach((bucket, index) => {
    const bar = document.createElement("button");
    const fill = document.createElement("span");
    const bucketStart = new Date(start.getTime() + index * bucketMs);
    bar.type = "button";
    bar.className = "timeline__bar";
    bar.disabled = bucket.length === 0;
    bar.title = `${formatTimestamp(bucketStart)}, ${bucket.length} ${bucket.length === 1 ? "fix" : "fixes"}`;
    bar.setAttribute("aria-label", bar.title);
    fill.style.height = bucket.length ? `max(2px, ${(bucket.length / busiest) * 100}%)` : "0";
    bar.append(fill);
    bar.addEventListener("click", () => {
      if (mapReady) fitToPoints(bucket, 400);
    });
    timelineBars.append(bar);
  });
  const minutes = bucketMs / 60000;
  timelineScale.textContent = minutes >= 120
    ? `Each bar ${formatNumber(minutes / 60)} h`
    : `Each bar ${formatNumber(minutes, 0)} min`;
  timelineStart.textContent = formatAxisTime(start);
  timelineEnd.textContent = formatAxisTime(stop);
}

function preparePlayback(points) {
  playbackFixes = new Map();
  for (const feature of points) {
    const key = loggerKey(feature.properties);
    if (!playbackFixes.has(key)) playbackFixes.set(key, []);
    playbackFixes.get(key).push({
      device: feature.properties.device,
      time: new Date(feature.properties.time).getTime(),
      coordinates: feature.geometry.coordinates,
      sighting: isSighting(feature.properties),
    });
  }
  playbackTimes = [...playbackFixes.values()].flat().map((fix) => fix.time).sort((a, b) => a - b);
  playbackDurationMs = Math.min(playbackMaxMs, Math.max(playbackMinMs, playbackTimes.length * playbackMsPerFix));
  playbackActive = false;
  stopPlayback();
  playhead = 1;
  playbackToggle.disabled = !points.length;
  playbackScrub.disabled = !points.length;
  playbackScrub.value = "1000";
  playbackTime.textContent = "";
  updatePlaybackLayers(playheadTime(1));
}

// The time at a playhead position: each step between consecutive fixes gets the same share.
function playheadTime(value) {
  if (!playbackTimes.length) return 0;
  const position = value * (playbackTimes.length - 1);
  const index = Math.floor(position);
  if (index >= playbackTimes.length - 1) return playbackTimes[playbackTimes.length - 1];
  return playbackTimes[index] + (playbackTimes[index + 1] - playbackTimes[index]) * (position - index);
}

function lastIndexAtOrBefore(fixes, time) {
  let low = 0;
  let high = fixes.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (fixes[middle].time <= time) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

function updatePlaybackLayers(time) {
  if (!mapReady) return;
  const trails = [];
  const heads = [];
  for (const fixes of playbackFixes.values()) {
    // A tag's trail joins every sighting, as they are often hours apart.
    const { device, sighting } = fixes[0];
    if (!(sighting ? showTags : showGps)) continue;
    const index = lastIndexAtOrBefore(fixes, time);
    if (index < 0) continue;
    const fix = fixes[index];
    const next = fixes[index + 1];
    let head = fix.coordinates;
    // Glide between fixes of one trip; jump between trips and between sightings.
    if (!sighting && next && next.time - fix.time <= tripGapMs && next.time > fix.time) {
      const fraction = (time - fix.time) / (next.time - fix.time);
      head = fix.coordinates.map((value, axis) => value + (next.coordinates[axis] - value) * fraction);
    }
    heads.push({ type: "Feature", geometry: { type: "Point", coordinates: head }, properties: { device } });
    // One line per trip, so the trail does not cut straight across gaps.
    const segments = [[]];
    for (let i = 0; i <= index; i += 1) {
      if (!sighting && i > 0 && fixes[i].time - fixes[i - 1].time > tripGapMs) segments.push([]);
      segments[segments.length - 1].push(fixes[i].coordinates);
    }
    if (head !== fix.coordinates) segments[segments.length - 1].push(head);
    const lines = segments.filter((segment) => segment.length > 1);
    if (lines.length) {
      trails.push({
        type: "Feature",
        geometry: { type: "MultiLineString", coordinates: lines },
        properties: { device },
      });
    }
  }
  map.getSource("playback-trail").setData({ type: "FeatureCollection", features: trails });
  map.getSource("playback-head").setData({ type: "FeatureCollection", features: heads });
  for (const layer of ["playback-trail", "playback-head"]) {
    map.setLayoutProperty(layer, "visibility", playbackActive ? "visible" : "none");
  }
}

function updatePlaybackToggle() {
  playbackToggle.textContent = playing ? "Pause" : playbackActive && playhead >= 1 ? "Replay" : "Play";
}

function setPlayhead(value) {
  playhead = Math.min(1, Math.max(0, value));
  const time = playheadTime(playhead);
  playbackScrub.value = String(Math.round(playhead * 1000));
  playbackTime.textContent = formatTimestamp(new Date(time));
  updatePlaybackToggle();
  updatePlaybackLayers(time);
}

function stopPlayback() {
  playing = false;
  updatePlaybackToggle();
}

function togglePlayback() {
  if (playing) {
    stopPlayback();
    return;
  }
  playbackActive = true;
  if (playhead >= 1) setPlayhead(0);
  playing = true;
  lastTick = performance.now();
  updatePlaybackToggle();
  requestAnimationFrame(stepPlayback);
}

function stepPlayback(now) {
  if (!playing) return;
  setPlayhead(playhead + (now - lastTick) / playbackDurationMs);
  lastTick = now;
  if (playhead >= 1) {
    stopPlayback();
    return;
  }
  requestAnimationFrame(stepPlayback);
}

function showWholeTrack() {
  stopPlayback();
  playbackActive = false;
  if (mapReady) {
    updatePlaybackLayers(playheadTime(playhead));
    fitToPoints(trackPoints, 400);
  }
}

function popupContent(properties) {
  const content = document.createElement("div");
  content.className = "map-popup";
  const time = document.createElement("strong");
  time.textContent = formatTimestamp(properties.time);
  const position = document.createElement("span");
  position.textContent = `${Number(properties.lat ?? 0).toFixed(6)}, ${Number(properties.lon ?? 0).toFixed(6)}`;
  const device = document.createElement("span");
  device.textContent = properties.device || "";
  content.append(time, position, device);
  if (isSighting(properties)) {
    const accuracy = document.createElement("span");
    accuracy.textContent = `Find My, within about ${formatNumber(properties.accuracy_m, 0)} m`;
    content.append(accuracy);
  }
  return content;
}

function accessPointPopupContent(properties) {
  const content = document.createElement("div");
  content.className = "map-popup";
  const name = document.createElement("strong");
  name.textContent = properties.ssid || "Hidden network";
  content.append(name);
  const details = [
    properties.bssid,
    `${properties.rssi} dBm, channel ${properties.channel}${properties.wifi6 ? ", Wi-Fi 6" : ""}`,
    properties.auth,
    `Strongest ${formatTimestamp(properties.time)}`,
    properties.device ? `Seen by ${properties.device}` : "",
  ];
  for (const text of details) {
    if (!text) continue;
    const line = document.createElement("span");
    line.textContent = text;
    content.append(line);
  }
  return content;
}

function mapDataReady(collection, wifiCollection, shouldFit) {
  if (!mapReady) return;
  map.getSource("gps-track").setData(collection);
  map.getSource("wifi-aps").setData(wifiCollection || { type: "FeatureCollection", features: [] });
  const pointFeatures = collection.features.filter((feature) => feature.geometry.type === "Point");
  trackPoints = pointFeatures;
  mapMessage.hidden = true;
  mapError.hidden = true;
  if (!pointFeatures.length) {
    mapMessage.hidden = false;
    mapMessage.querySelector("h1").textContent = "No fixes in this period";
    mapMessage.querySelector("p").textContent = "Choose a wider time range to see more of the trip.";
    return;
  }
  if (shouldFit || !fittedRoute) {
    fitToPoints(pointFeatures);
    fittedRoute = true;
  }
}

function showMapMessage(hasFix) {
  if (hasFix) return;
  mapMessage.hidden = false;
  mapMessage.querySelector("h1").textContent = "Waiting for the first fix";
  mapMessage.querySelector("p").textContent = "The map will centre on your logger when it sends a location.";
}

async function requestJson(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
  });
  if (response.status === 401) {
    window.location.replace("/login");
    throw new Error("Your session expired. Sign in again.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.detail || "The server could not complete the request.");
  return result;
}

async function loadGpsData(fitRoute = false, { includeAccessPoints = true } = {}) {
  if (requestInFlight) return;
  requestInFlight = true;
  refreshButton.disabled = true;
  refreshButton.setAttribute("aria-busy", "true");
  mapError.hidden = true;
  trackSummary.textContent = "Loading track";
  try {
    const stop = new Date();
    const start = new Date(stop.getTime() - rangeDurations[selectedRange]);
    const query = new URLSearchParams({ from: start.toISOString(), to: stop.toISOString() });
    if (selectedDevice) query.set("device", selectedDevice);
    const deviceQuery = selectedDevice ? `?${new URLSearchParams({ device: selectedDevice })}` : "";
    // Access points are optional: a failure there must not hide the track.
    // Automatic refreshes skip them: the Wi-Fi query is slow and the last result still applies.
    const wifiRequest = includeAccessPoints
      ? requestJson(`/api/wifi?${query.toString()}`).catch((error) => ({ error }))
      : Promise.resolve(lastWifi || { features: [] });
    const [latest, track, wifi] = await Promise.all([
      requestJson(`/api/latest${deviceQuery}`),
      requestJson(`/api/track?${query.toString()}`),
      wifiRequest,
    ]);
    if (includeAccessPoints) {
      lastWifi = wifi;
      accessPointsLoadedAt = stop;
    }

    const points = track.features.filter((feature) => feature.geometry.type === "Point");
    setLatestFixes(latest.devices || [{ device: latest.device, fix: latest.fix }]);
    showMapMessage(Boolean(latest.fix));
    setHistory(points);
    setTrips(points);
    setStats(points);
    setTimeline(points, start, stop);
    preparePlayback(points);
    accessPoints = wifi.error ? [] : wifi.features;
    accessPointError = wifi.error ? wifi.error.message : "";
    renderAccessPoints();
    trackSummary.textContent = points.length ? "" : "No fixes in this period";
    mapDataReady(track, wifi.error ? null : wifi, fitRoute);
    if (!latest.fix) showMapMessage(false);
    checkedAt.textContent = `Checked ${formatClock(stop)}`;
  } catch (error) {
    if (error.message !== "Your session expired. Sign in again.") {
      trackSummary.textContent = "Track unavailable";
      mapError.hidden = false;
      fixState.hidden = false;
      fixState.className = "fix-state fix-state--error";
      fixState.textContent = error.message || "GPS data could not be loaded.";
    }
  } finally {
    requestInFlight = false;
    refreshButton.disabled = false;
    refreshButton.removeAttribute("aria-busy");
  }
}

function initializeMap() {
  if (!window.maplibregl) {
    mapError.hidden = false;
    maplibreStatus.textContent = "The map library did not load. Check the network and retry.";
    loadGpsData(false);
    return;
  }

  map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/dark",
    center: defaultCenter,
    zoom: 11,
    attributionControl: true,
    cooperativeGestures: true,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.on("load", () => {
    const empty = { type: "FeatureCollection", features: [] };
    map.addSource("gps-track", { type: "geojson", data: empty });
    map.addSource("wifi-aps", { type: "geojson", data: empty });
    map.addSource("playback-trail", { type: "geojson", data: empty });
    map.addSource("playback-head", { type: "geojson", data: empty });
    const heatmapPaint = (weight, color, color2, top) => ({
      "heatmap-weight": weight,
      "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 8, 14, 13, 28, 16, 48],
      "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 8, 1, 16, 2.5],
      "heatmap-opacity": 0.8,
      "heatmap-color": [
        "interpolate", ["linear"], ["heatmap-density"],
        0, "rgba(0, 0, 0, 0)",
        0.1, colorAsRgb(color).replace("rgb(", "rgba(").replace(")", ", 0.5)"),
        0.3, colorAsRgb(color),
        0.6, colorAsRgb(color2),
        1, top,
      ],
    });
    const heatmapSources = {
      gps: ["gps-track", 1, "--color-heat-gps", "--color-heat-gps-2", "rgb(226, 242, 255)"],
      ap: ["wifi-aps", 1, "--color-accent", "--color-accent-2", "rgb(255, 244, 222)"],
      tag: ["gps-track", 1, "--color-heat-tag", "--color-heat-tag-2", "rgb(255, 232, 252)"],
      // Stronger signals (closer to the access point) weigh more.
      signal: [
        "wifi-aps",
        ["interpolate", ["linear"], ["coalesce", ["get", "rssi"], -100], -95, 0, -40, 1],
        "--color-accent", "--color-accent-2", "rgb(255, 244, 222)",
      ],
    };
    const fromTag = ["==", ["get", "source"], "findmy"];
    const pointFilter = ["==", ["geometry-type"], "Point"];
    const lineFilter = ["==", ["geometry-type"], "LineString"];
    for (const [key, [source, weight, ...colors]] of Object.entries(heatmapSources)) {
      map.addLayer({
        id: heatmapLayers[key],
        type: "heatmap",
        source,
        filter: ["all", pointFilter, key === "tag" ? fromTag : ["!", fromTag]],
        layout: { visibility: heatmapModes.has(key) ? "visible" : "none" },
        paint: heatmapPaint(weight, ...colors),
      });
    }
    map.addLayer({
      id: "tag-route",
      type: "line",
      source: "gps-track",
      filter: ["all", lineFilter, fromTag],
      layout: { visibility: showTags ? "visible" : "none" },
      paint: {
        "line-color": deviceColorExpression(),
        "line-width": 2,
        "line-opacity": 0.7,
        "line-dasharray": [2, 2],
      },
    });
    map.addLayer({
      id: "gps-route",
      type: "line",
      source: "gps-track",
      filter: ["all", lineFilter, ["!", fromTag]],
      layout: { visibility: showGps ? "visible" : "none" },
      paint: {
        "line-color": deviceColorExpression(),
        "line-width": 4,
        "line-opacity": 0.9,
      },
    });
    map.addLayer({
      id: "wifi-aps",
      type: "circle",
      source: "wifi-aps",
      layout: { visibility: showAccessPoints ? "visible" : "none" },
      paint: {
        "circle-radius": 4,
        "circle-color": colorAsRgb("--color-success"),
        "circle-opacity": 0.85,
        "circle-stroke-color": colorAsRgb("--color-paper"),
        "circle-stroke-width": 1,
      },
    });
    map.addLayer({
      id: "wifi-ap-labels",
      type: "symbol",
      source: "wifi-aps",
      minzoom: 14,
      layout: {
        visibility: showAccessPoints ? "visible" : "none",
        "text-field": ["case", ["==", ["coalesce", ["get", "ssid"], ""], ""], "(hidden)", ["get", "ssid"]],
        "text-font": ["Noto Sans Regular"],
        "text-size": 11,
        "text-offset": [0, 0.9],
        "text-anchor": "top",
        "text-optional": true,
        // Strongest signals are placed first, so they keep their name when labels collide.
        "symbol-sort-key": ["*", -1, ["coalesce", ["get", "rssi"], -100]],
      },
      paint: {
        "text-color": colorAsRgb("--color-paper"),
        "text-halo-color": colorAsRgb("--color-ink"),
        "text-halo-width": 1.5,
      },
    });
    map.addLayer({
      id: "tag-sightings",
      type: "circle",
      source: "gps-track",
      filter: ["all", pointFilter, fromTag],
      layout: { visibility: showTags ? "visible" : "none" },
      paint: {
        "circle-radius": ["case", ["boolean", ["get", "latest"], false], 8, 5],
        "circle-color": deviceColorExpression(),
        "circle-opacity": 0.35,
        "circle-stroke-color": deviceColorExpression(),
        "circle-stroke-width": 2,
      },
    });
    map.addLayer({
      id: "gps-fixes",
      type: "circle",
      source: "gps-track",
      filter: ["all", pointFilter, ["!", fromTag]],
      layout: { visibility: showGps ? "visible" : "none" },
      paint: {
        "circle-radius": ["case", ["boolean", ["get", "latest"], false], 7, 4],
        "circle-color": deviceColorExpression(),
        "circle-stroke-color": [
          "case",
          ["boolean", ["get", "latest"], false],
          colorAsRgb("--color-ink"),
          colorAsRgb("--color-paper"),
        ],
        "circle-stroke-width": 2,
      },
    });
    map.addLayer({
      id: "playback-trail",
      type: "line",
      source: "playback-trail",
      layout: { visibility: "none", "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": colorAsRgb("--color-paper"),
        "line-width": 3,
        "line-opacity": 0.95,
      },
    });
    map.addLayer({
      id: "playback-head",
      type: "circle",
      source: "playback-head",
      layout: { visibility: "none" },
      paint: {
        "circle-radius": 7,
        "circle-color": colorAsRgb("--color-accent"),
        "circle-stroke-color": colorAsRgb("--color-ink"),
        "circle-stroke-width": 2,
      },
    });
    mapReady = true;
    loadGpsData(false);
  });
  map.on("click", ["gps-fixes", "tag-sightings"], (event) => {
    const feature = event.features && event.features[0];
    if (!feature) return;
    new maplibregl.Popup({ closeButton: true, maxWidth: "280px" })
      .setLngLat(feature.geometry.coordinates)
      .setDOMContent(popupContent(feature.properties))
      .addTo(map);
  });
  map.on("click", "wifi-aps", (event) => {
    const feature = event.features && event.features[0];
    if (!feature) return;
    new maplibregl.Popup({ closeButton: true, maxWidth: "280px" })
      .setLngLat(feature.geometry.coordinates)
      .setDOMContent(accessPointPopupContent(feature.properties))
      .addTo(map);
  });
  for (const layer of ["gps-fixes", "tag-sightings", "wifi-aps"]) {
    map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
  }
  map.on("error", (event) => {
    if (event.error && !mapReady) {
      mapError.hidden = false;
      maplibreStatus.textContent = "Map tiles could not be loaded. Check the network connection.";
    }
  });
}

rangeButtons.forEach((button) => {
  button.setAttribute("aria-pressed", String(button.dataset.range === selectedRange));
  button.addEventListener("click", () => setSelectedRange(button.dataset.range));
});
refreshButton.addEventListener("click", () => loadGpsData(false));
layersButton.addEventListener("click", () => setLayersOpen(layersMenu.hidden));
document.addEventListener("click", (event) => {
  if (!layersMenu.hidden && !event.target.closest(".layers")) setLayersOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !layersMenu.hidden) {
    setLayersOpen(false);
    layersButton.focus();
  }
});
apToggle.addEventListener("change", () => setAccessPointVisibility(apToggle.checked));
gpsToggle.addEventListener("change", () => setGpsVisibility(gpsToggle.checked));
tagToggle.addEventListener("change", () => setTagVisibility(tagToggle.checked));
deviceSelect.addEventListener("change", () => setSelectedDevice(deviceSelect.value));
for (const toggle of heatmapToggles) {
  toggle.addEventListener("change", () => setHeatmap(toggle.dataset.heatmap, toggle.checked));
}
for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => setTab(tab.dataset.tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const offset = event.key === "ArrowRight" ? 1 : tabs.length - 1;
    const next = tabs[(index + offset) % tabs.length];
    next.focus();
    setTab(next.dataset.tab);
  });
}
sheetToggle.addEventListener("click", () => {
  const open = !detailsPanel.classList.contains("is-open");
  detailsPanel.classList.toggle("is-open", open);
  sheetToggle.setAttribute("aria-expanded", String(open));
  sheetToggle.textContent = open ? "Hide details" : "Show details";
});
timelineAll.addEventListener("click", showWholeTrack);
playbackToggle.addEventListener("click", togglePlayback);
playbackScrub.addEventListener("input", () => {
  stopPlayback();
  playbackActive = true;
  setPlayhead(Number(playbackScrub.value) / 1000);
});
apSearch.addEventListener("input", renderAccessPoints);
logoutButton.addEventListener("click", async () => {
  logoutButton.disabled = true;
  try {
    await requestJson("/auth/logout", { method: "POST" });
    window.location.replace("/login");
  } catch {
    logoutButton.disabled = false;
    mapError.hidden = false;
  }
});
window.addEventListener("popstate", () => {
  const range = new URLSearchParams(location.search).get("range") || "24h";
  setSelectedRange(Object.hasOwn(rangeDurations, range) ? range : "24h", false);
});
window.setInterval(() => {
  if (!document.hidden) loadGpsData(false, { includeAccessPoints: false });
}, 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !requestInFlight) loadGpsData(false, { includeAccessPoints: false });
});

setTab("now");
setAccessPointVisibility(apToggle.checked);
setGpsVisibility(gpsToggle.checked);
setTagVisibility(tagToggle.checked);
for (const toggle of heatmapToggles) setHeatmap(toggle.dataset.heatmap, toggle.checked);
loadDevices().then(initializeMap);
