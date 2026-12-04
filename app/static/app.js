"use strict";

const rangeDurations = { "24h": 24 * 60 * 60 * 1000, "7d": 7 * 86400000, "30d": 30 * 86400000 };
const rangeButtons = [...document.querySelectorAll("[data-range]")];
const apToggle = document.querySelector("#ap-toggle");
const devicePicker = document.querySelector("#device-picker");
const deviceSelect = document.querySelector("#device-select");
const refreshButton = document.querySelector("#refresh-button");
const logoutButton = document.querySelector("#logout-button");
const trackSummary = document.querySelector("#track-summary");
const fixState = document.querySelector("#fix-state");
const fixData = document.querySelector("#fix-data");
const historyList = document.querySelector("#history-list");
const historyFixes = document.querySelector("#history-fixes");
const historyListSummary = document.querySelector("#history-list-summary");
const mapMessage = document.querySelector("#map-message");
const mapError = document.querySelector("#map-error");
const checkedAt = document.querySelector("#checked-at");
const maplibreStatus = document.querySelector("#maplibre-status");
let selectedRange = new URLSearchParams(location.search).get("range");
if (!Object.hasOwn(rangeDurations, selectedRange)) selectedRange = "24h";
let selectedDevice = new URLSearchParams(location.search).get("device");
let showAccessPoints = true;

let map;
let mapReady = false;
let fittedRoute = false;
let requestInFlight = false;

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
  selectedDevice = device;
  const url = new URL(location.href);
  url.searchParams.set("device", device);
  history.replaceState(history.state, "", url);
  fittedRoute = false;
  loadGpsData(true);
}

async function loadDevices() {
  try {
    const { devices } = await requestJson("/api/devices");
    if (!devices.includes(selectedDevice)) selectedDevice = devices[0];
    deviceSelect.replaceChildren(...devices.map((device) => new Option(device, device, false, device === selectedDevice)));
    devicePicker.hidden = devices.length < 2;
  } catch {
    selectedDevice = null;
  }
}

function setAccessPointVisibility(visible) {
  showAccessPoints = visible;
  apToggle.setAttribute("aria-pressed", String(visible));
  if (mapReady) map.setLayoutProperty("wifi-aps", "visibility", visible ? "visible" : "none");
}

function formatNumber(value, digits = 1) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value);
}

function formatTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Unknown time";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function setFix(fix) {
  if (!fix) {
    fixData.hidden = true;
    fixState.hidden = false;
    fixState.className = "fix-state fix-state--empty";
    fixState.textContent = "No GPS fix has reached the server yet.";
    return;
  }
  fixState.hidden = true;
  fixData.hidden = false;
  document.querySelector("#fix-position").textContent = `${Number(fix.lat).toFixed(6)}, ${Number(fix.lon).toFixed(6)}`;
  document.querySelector("#fix-altitude").textContent = `${formatNumber(fix.alt_m)} m`;
  document.querySelector("#fix-speed").textContent = `${formatNumber(fix.speed_kmh)} km/h`;
  document.querySelector("#fix-hdop").textContent = formatNumber(fix.hdop, 2);
  document.querySelector("#fix-satellites").textContent = String(fix.satellites);
  document.querySelector("#fix-time").textContent = formatTimestamp(fix.time);
}

function setHistory(features) {
  const points = features.filter((feature) => feature.geometry.type === "Point");
  historyFixes.replaceChildren();
  historyList.hidden = points.length === 0;
  historyListSummary.textContent = `${points.length} ${points.length === 1 ? "fix" : "fixes"} in this period`;
  for (const feature of points.slice(-10).reverse()) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const time = document.createElement("span");
    const position = document.createElement("span");
    const coordinates = feature.geometry.coordinates;
    button.type = "button";
    button.className = "history-fix";
    time.textContent = formatTimestamp(feature.properties.time);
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
  content.append(time, position);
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
  ];
  for (const text of details) {
    if (!text) continue;
    const line = document.createElement("span");
    line.textContent = text;
    content.append(line);
  }
  return content;
}

function mapDataReady(collection, accessPoints, shouldFit) {
  if (!mapReady) return;
  map.getSource("gps-track").setData(collection);
  map.getSource("wifi-aps").setData(accessPoints || { type: "FeatureCollection", features: [] });
  const pointFeatures = collection.features.filter((feature) => feature.geometry.type === "Point");
  mapMessage.hidden = true;
  mapError.hidden = true;
  if (!pointFeatures.length) {
    mapMessage.hidden = false;
    mapMessage.querySelector("h1").textContent = "No fixes in this period";
    mapMessage.querySelector("p").textContent = "Choose a wider time range to see more of the trip.";
    return;
  }
  if (shouldFit || !fittedRoute) {
    const bounds = new maplibregl.LngLatBounds();
    for (const feature of pointFeatures) bounds.extend(feature.geometry.coordinates);
    if (bounds.isEmpty()) return;
    if (pointFeatures.length === 1) {
      map.jumpTo({ center: pointFeatures[0].geometry.coordinates, zoom: 14 });
    } else {
      map.fitBounds(bounds, { padding: 64, maxZoom: 14, duration: 0 });
    }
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

    document.querySelector("#device-name").textContent = latest.device;
    setFix(latest.fix);
    showMapMessage(Boolean(latest.fix));
    const points = track.features.filter((feature) => feature.geometry.type === "Point");
    setHistory(track.features);
    const fixText = points.length
      ? `${points.length} ${points.length === 1 ? "fix" : "fixes"}`
      : "No fixes";
    const apCount = accessPoints.error ? 0 : accessPoints.features.length;
    const apText = accessPoints.error
      ? "access points unavailable"
      : `${apCount} ${apCount === 1 ? "access point" : "access points"}`;
    trackSummary.textContent = `${fixText} · ${apText} in this period`;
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
    center: [0, 0],
    zoom: 1.2,
    attributionControl: true,
    cooperativeGestures: true,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.on("load", () => {
    map.addSource("gps-track", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    map.addLayer({
      id: "gps-route",
      type: "line",
      source: "gps-track",
      filter: ["==", ["geometry-type"], "LineString"],
      paint: {
        "line-color": colorAsRgb("--color-accent"),
        "line-width": 4,
        "line-opacity": 0.9,
      },
    });
    map.addSource("wifi-aps", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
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
      id: "gps-fixes",
      type: "circle",
      source: "gps-track",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["case", ["boolean", ["get", "latest"], false], 7, 4],
        "circle-color": [
          "case",
          ["boolean", ["get", "latest"], false],
          colorAsRgb("--color-accent-2"),
          colorAsRgb("--color-accent"),
        ],
        "circle-stroke-color": colorAsRgb("--color-paper"),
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
apToggle.addEventListener("click", () => setAccessPointVisibility(!showAccessPoints));
deviceSelect.addEventListener("change", () => setSelectedDevice(deviceSelect.value));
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
