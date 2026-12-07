"use strict";

const rangeDurations = { "24h": 24 * 60 * 60 * 1000, "7d": 7 * 86400000, "30d": 30 * 86400000 };
const rangeButtons = [...document.querySelectorAll("[data-range]")];
const apToggle = document.querySelector("#ap-toggle");
const devicePicker = document.querySelector("#device-picker");
const deviceSelect = document.querySelector("#device-select");
const heatmapSelect = document.querySelector("#heatmap-select");
const deviceFixes = document.querySelector("#device-fixes");
const refreshButton = document.querySelector("#refresh-button");
const logoutButton = document.querySelector("#logout-button");
const trackSummary = document.querySelector("#track-summary");
const fixState = document.querySelector("#fix-state");
const historyList = document.querySelector("#history-list");
const historyFixes = document.querySelector("#history-fixes");
const historyCount = document.querySelector("#history-count");
const timeline = document.querySelector("#timeline");
const timelineBars = document.querySelector("#timeline-bars");
const timelineScale = document.querySelector("#timeline-scale");
const timelineStart = document.querySelector("#timeline-start");
const timelineEnd = document.querySelector("#timeline-end");
const timelineAll = document.querySelector("#timeline-all");
const timelineBuckets = 48;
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
let heatmapMode = "off";
const heatmapLayers = { gps: "heat-gps", ap: "heat-ap", signal: "heat-signal" };
// Newbury, UK: shown until the first fixes arrive.
const defaultCenter = [-1.3233, 51.4014];

let map;
let mapReady = false;
let fittedRoute = false;
let requestInFlight = false;
let trackPoints = [];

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

function setAccessPointVisibility(visible) {
  showAccessPoints = visible;
  apToggle.setAttribute("aria-pressed", String(visible));
  if (!mapReady) return;
  for (const layer of ["wifi-aps", "wifi-ap-labels"]) {
    map.setLayoutProperty(layer, "visibility", visible ? "visible" : "none");
  }
}

function setHeatmap(mode) {
  heatmapMode = Object.hasOwn(heatmapLayers, mode) ? mode : "off";
  if (!mapReady) return;
  for (const [key, layer] of Object.entries(heatmapLayers)) {
    map.setLayoutProperty(layer, "visibility", key === heatmapMode ? "visible" : "none");
  }
}

function deviceColor(device) {
  const colors = [colorAsRgb("--color-accent"), colorAsRgb("--color-accent-2"), "rgb(214, 112, 196)", "rgb(72, 196, 196)"];
  return colors[Math.max(0, deviceIds.indexOf(device)) % colors.length];
}

function deviceColorExpression() {
  if (!deviceIds.length) return deviceColor(null);
  return ["match", ["get", "device"], ...deviceIds.flatMap((device) => [device, deviceColor(device)]), deviceColor(null)];
}

function formatNumber(value, digits = 1) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value);
}

function formatTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Unknown time";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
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
    const heading = document.createElement("h2");
    heading.className = "device-fix__name";
    const swatch = document.createElement("span");
    swatch.className = "device-swatch";
    swatch.setAttribute("aria-hidden", "true");
    swatch.style.background = deviceColor(device);
    heading.append(swatch, device);
    card.append(heading);
    if (!fix) {
      const empty = document.createElement("p");
      empty.className = "device-fix__empty";
      empty.textContent = "No fix has reached the server yet.";
      card.append(empty);
      deviceFixes.append(card);
      continue;
    }
    const list = document.createElement("dl");
    list.className = "fix-data";
    const rows = [
      ["fix-data__position", "Position", `${Number(fix.lat).toFixed(6)}, ${Number(fix.lon).toFixed(6)}`],
      ["", "Altitude", `${formatNumber(fix.alt_m)} m`],
      ["", "Speed", `${formatNumber(fix.speed_kmh)} km/h`],
      ["", "HDOP", formatNumber(fix.hdop, 2)],
      ["", "Satellites", String(fix.satellites)],
      ["fix-data__time", "Recorded", formatTimestamp(fix.time)],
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

function setHistory(features) {
  const points = features.filter((feature) => feature.geometry.type === "Point");
  historyFixes.replaceChildren();
  historyList.hidden = points.length === 0;
  historyCount.textContent = points.length > 10 ? `Latest 10 of ${points.length}` : `${points.length} in this period`;
  for (const feature of points.slice(-10).reverse()) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const time = document.createElement("span");
    const position = document.createElement("span");
    const coordinates = feature.geometry.coordinates;
    button.type = "button";
    button.className = "history-fix";
    time.textContent = selectedDevice
      ? formatTimestamp(feature.properties.time)
      : `${formatTimestamp(feature.properties.time)} · ${feature.properties.device}`;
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
    historyFixes.append(item);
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
    `${properties.rssi} dBm · channel ${properties.channel}${properties.wifi6 ? " · Wi-Fi 6" : ""}`,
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
    bar.title = `${formatTimestamp(bucketStart)} · ${bucket.length} ${bucket.length === 1 ? "fix" : "fixes"}`;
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

function formatAxisTime(date) {
  const options = selectedRange === "24h" ? { timeStyle: "short" } : { dateStyle: "medium" };
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function mapDataReady(collection, accessPoints, shouldFit) {
  if (!mapReady) return;
  map.getSource("gps-track").setData(collection);
  map.getSource("wifi-aps").setData(accessPoints || { type: "FeatureCollection", features: [] });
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

async function loadGpsData(fitRoute = false) {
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
    const [latest, track, accessPoints] = await Promise.all([
      requestJson(`/api/latest${deviceQuery}`),
      requestJson(`/api/track?${query.toString()}`),
      requestJson(`/api/wifi?${query.toString()}`).catch((error) => ({ error })),
    ]);

    setLatestFixes(latest.devices || [{ device: latest.device, fix: latest.fix }]);
    showMapMessage(Boolean(latest.fix));
    const points = track.features.filter((feature) => feature.geometry.type === "Point");
    setHistory(track.features);
    setTimeline(points, start, stop);
    const fixText = points.length
      ? `${points.length} ${points.length === 1 ? "fix" : "fixes"}`
      : "No fixes";
    const apCount = accessPoints.error ? 0 : accessPoints.features.length;
    const apText = accessPoints.error
      ? `access points unavailable: ${accessPoints.error.message}`
      : `${apCount} ${apCount === 1 ? "access point" : "access points"}`;
    trackSummary.textContent = `${fixText} · ${apText}`;
    mapDataReady(track, accessPoints.error ? null : accessPoints, fitRoute);
    if (!latest.fix) showMapMessage(false);
    checkedAt.textContent = `Checked ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(stop)}`;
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
    map.addSource("gps-track", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    map.addSource("wifi-aps", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    const heatmapPaint = (weight) => ({
      "heatmap-weight": weight,
      "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 8, 14, 13, 28, 16, 48],
      "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 8, 1, 16, 2.5],
      "heatmap-opacity": 0.8,
      "heatmap-color": [
        "interpolate", ["linear"], ["heatmap-density"],
        0, "rgba(0, 0, 0, 0)",
        0.1, colorAsRgb("--color-accent").replace("rgb(", "rgba(").replace(")", ", 0.5)"),
        0.3, colorAsRgb("--color-accent"),
        0.6, colorAsRgb("--color-accent-2"),
        1, "rgb(255, 244, 222)",
      ],
    });
    const heatmapSources = {
      gps: ["gps-track", 1],
      ap: ["wifi-aps", 1],
      // Stronger signals (closer to the access point) weigh more.
      signal: ["wifi-aps", ["interpolate", ["linear"], ["coalesce", ["get", "rssi"], -100], -95, 0, -40, 1]],
    };
    for (const [key, [source, weight]] of Object.entries(heatmapSources)) {
      map.addLayer({
        id: heatmapLayers[key],
        type: "heatmap",
        source,
        filter: ["==", ["geometry-type"], "Point"],
        layout: { visibility: key === heatmapMode ? "visible" : "none" },
        paint: heatmapPaint(weight),
      });
    }
    map.addLayer({
      id: "gps-route",
      type: "line",
      source: "gps-track",
      filter: ["==", ["geometry-type"], "LineString"],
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
        "text-color": colorAsRgb("--color-ink"),
        "text-halo-color": colorAsRgb("--color-paper"),
        "text-halo-width": 1.5,
      },
    });
    map.addLayer({
      id: "gps-fixes",
      type: "circle",
      source: "gps-track",
      filter: ["==", ["geometry-type"], "Point"],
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
    mapReady = true;
    loadGpsData(false);
  });
  map.on("click", "gps-fixes", (event) => {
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
  for (const layer of ["gps-fixes", "wifi-aps"]) {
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
timelineAll.addEventListener("click", () => {
  if (mapReady) fitToPoints(trackPoints, 400);
});
apToggle.addEventListener("click", () => setAccessPointVisibility(!showAccessPoints));
deviceSelect.addEventListener("change", () => setSelectedDevice(deviceSelect.value));
heatmapSelect.addEventListener("change", () => setHeatmap(heatmapSelect.value));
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
  if (!document.hidden) loadGpsData(false);
}, 30_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !requestInFlight) loadGpsData(false);
});

loadDevices().then(initializeMap);
