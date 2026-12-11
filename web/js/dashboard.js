// SmartVent dashboard: one card per registered node, kept up to date by
// polling the API, with controls that wait for the device to confirm.
//
// Key rule: the card only ever shows what the device last reported. Pressing a
// button never changes the displayed mode or vent state by itself; the change
// appears when a new reading from the node arrives (see checkPending).

import { requireLogin } from "./auth.js";
import {
  listDevices,
  addDevice,
  getReadings,
  sendCommand,
  saveThreshold,
} from "./api.js";

const POLL_INTERVAL_MS = 3000; // how often readings are refreshed
const OFFLINE_AFTER_MS = 30000; // no reading for this long = node offline
const CONFIRM_TIMEOUT_MS = 15000; // how long to wait for the device to confirm
const HISTORY_ROWS = 10; // readings fetched per poll (also used to confirm commands)
const HISTORY_SHOWN = 5; // rows shown in the Recent readings table
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

const LABELS = {
  mode: { AUTO: "Automatic", MANUAL: "Manual" },
  vent: { OPEN: "Open", HALF_OPEN: "Half open", CLOSED: "Closed" },
};

// The control buttons, and what the device must report to confirm each one.
// State buttons are highlighted when the device reports that state; isAction
// buttons are not. PING is an action: the node flashes its LED and reports,
// but a report doesn't prove the flash happened (nodes report every 2 s
// anyway), so its message only says the node is online. See doneText.
const COMMANDS = [
  { command: "OPEN", label: "Open", confirmed: (r) => r.mode === "MANUAL" && r.vent === "OPEN" },
  { command: "HALF_OPEN", label: "Half open", confirmed: (r) => r.mode === "MANUAL" && r.vent === "HALF_OPEN" },
  { command: "CLOSE", label: "Close", confirmed: (r) => r.mode === "MANUAL" && r.vent === "CLOSED" },
  { command: "AUTO", label: "Auto", confirmed: (r) => r.mode === "AUTO" },
  {
    command: "PING", label: "Ping (flash LED)", confirmed: () => true, isAction: true,
    doneText: (time) => `sent; node online (reported at ${time}). Check that its LED flashed three times.`,
  },
];

const grid = document.getElementById("node-grid");
const emptyState = document.getElementById("empty-state");
const banner = document.getElementById("connection-banner");
const addForm = document.getElementById("add-node-form");
const addMessage = document.getElementById("add-node-message");

// node ID -> { device, readings, savedThreshold, pending, el }
//   pending: the command waiting for confirmation, or null
//   el:      references to the card's elements, so updates don't rebuild it
const nodes = new Map();
let pollTimer = null;

// ---------- Small helpers ----------

// Creates an element with an optional class and text.
function make(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatNumber(value, unit) {
  return typeof value === "number" ? `${value.toFixed(1)} ${unit}` : "—";
}

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function formatAgo(ms) {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}

function sameThreshold(a, b) {
  return typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 0.05;
}

// Shows a message box; type is "error", "success" or "info".
function showMessage(box, text, type) {
  box.className = `message message-${type}`;
  box.textContent = text;
}

// ---------- Building a card ----------

// Builds the card for one node and returns references to its parts.
function buildCard(node) {
  const card = make("article", "card node-card");
  card.dataset.node = node;

  // Header: name, node ID and online status
  const header = make("div", "node-header");
  const title = make("div");
  const name = make("h2", "node-name");
  const id = make("span", "node-id", node);
  title.append(name, id);
  const status = make("span", "badge");
  header.append(title, status);

  // Temperature and humidity
  const measures = make("div", "measures");
  const temp = make("div", "measure");
  const tempValue = make("span", "measure-value", "—");
  temp.append(tempValue, make("span", "measure-label", "Temperature"));
  const hum = make("div", "measure");
  const humValue = make("span", "measure-value", "—");
  hum.append(humValue, make("span", "measure-label", "Humidity"));
  measures.append(temp, hum);

  // Reported mode, vent state (with an LED-style indicator) and threshold
  const state = make("dl", "state-list");
  const modeValue = make("dd", null, "—");
  const ventLed = make("span", "led led-unknown");
  ventLed.setAttribute("aria-hidden", "true");
  const ventText = make("span", null, "—");
  const ventValue = make("dd");
  ventValue.append(ventLed, ventText);
  const thresholdValue = make("dd", null, "—");
  const updatedValue = make("dd", null, "—");
  state.append(
    make("dt", null, "Mode"), modeValue,
    make("dt", null, "Vent"), ventValue,
    make("dt", null, "Threshold"), thresholdValue,
    make("dt", null, "Last update"), updatedValue
  );

  // Vent control buttons
  const controls = make("div", "controls");
  const buttons = COMMANDS.map(({ command, label, isAction }) => {
    const button = make("button", isAction ? "button button-secondary button-action" : "button button-secondary", label);
    button.type = "button";
    button.dataset.command = command;
    button.addEventListener("click", () => onCommand(node, command));
    controls.append(button);
    return button;
  });

  // Threshold form
  const thresholdForm = make("form", "threshold-form");
  thresholdForm.noValidate = true; // onSaveThreshold shows its own clearer message
  const inputId = `threshold-${node}`;
  const label = make("label", null, "Automatic threshold (°C)");
  label.htmlFor = inputId;
  const input = make("input");
  Object.assign(input, { id: inputId, type: "number", min: "0", max: "50", step: "0.5", required: true });
  const save = make("button", "button", "Save");
  save.type = "submit";
  const row = make("div", "threshold-row");
  row.append(input, save);
  thresholdForm.append(label, row);
  thresholdForm.addEventListener("submit", (event) => {
    event.preventDefault();
    onSaveThreshold(node, input);
  });

  // Status of the last command
  const commandStatus = make("p", "command-status");
  commandStatus.setAttribute("role", "status");
  commandStatus.setAttribute("aria-live", "polite");

  // Message for problems loading this node's data
  const cardError = make("p", "message message-error");

  // Recent history
  const history = make("section", "history");
  history.append(make("h4", null, "Recent readings"));
  const table = make("table");
  const head = make("tr");
  for (const h of ["Time", "Temp", "Humidity", "Vent", "Mode"]) head.append(make("th", null, h));
  const thead = make("thead");
  thead.append(head);
  const tbody = make("tbody");
  table.append(thead, tbody);
  const tableWrap = make("div", "table-wrap");
  tableWrap.append(table);
  history.append(tableWrap);

  card.append(header, cardError, measures, state, controls, thresholdForm, commandStatus, history);

  return {
    card, name, status, tempValue, humValue, modeValue, ventLed, ventText,
    thresholdValue, updatedValue, buttons, input, save, commandStatus, cardError, tbody,
  };
}

// ---------- Updating a card from the latest data ----------

function renderNode(node) {
  const n = nodes.get(node);
  const { el } = n;
  const latest = n.readings[0];

  el.name.textContent = n.device.name || node; // textContent: names can't inject HTML

  if (!latest) {
    el.status.className = "badge badge-muted";
    el.status.textContent = "No data yet";
    el.tempValue.textContent = "—";
    el.humValue.textContent = "—";
    el.modeValue.textContent = "—";
    el.ventText.textContent = "—";
    el.ventLed.className = "led led-unknown";
    el.updatedValue.textContent = "No data received yet";
  } else {
    const offline = Date.now() - latest.recorded_at > OFFLINE_AFTER_MS;
    el.status.className = offline ? "badge badge-offline" : "badge badge-online";
    el.status.textContent = offline ? "Offline" : "Online";

    el.tempValue.textContent = formatNumber(latest.temperature_c, "°C");
    el.humValue.textContent = formatNumber(latest.humidity_pct, "%");
    el.modeValue.textContent = LABELS.mode[latest.mode] ?? latest.mode ?? "—";
    el.ventText.textContent = LABELS.vent[latest.vent] ?? latest.vent ?? "—";
    // The indicator mirrors the node's LED: off, dim or full brightness.
    const ledState = { OPEN: "on", HALF_OPEN: "dim", CLOSED: "off" }[latest.vent] ?? "unknown";
    el.ventLed.className = `led led-${ledState}`;
    el.updatedValue.textContent = `${formatTime(latest.recorded_at)} (${formatAgo(latest.recorded_at)})`;

    // Highlight the button that matches the device's reported state.
    for (const button of el.buttons) {
      const spec = COMMANDS.find((c) => c.command === button.dataset.command);
      if (spec.isAction) continue;
      button.setAttribute("aria-pressed", String(spec.confirmed(latest)));
    }
  }

  // Threshold the device reports, and the saved setting if the device hasn't
  // picked it up yet.
  const reported = latest?.threshold_c;
  let thresholdText = formatNumber(reported, "°C");
  if (typeof n.savedThreshold === "number" && !sameThreshold(reported, n.savedThreshold)) {
    thresholdText = typeof reported === "number"
      ? `${formatNumber(reported, "°C")} (saved ${formatNumber(n.savedThreshold, "°C")}, not yet applied by device)`
      : `Saved ${formatNumber(n.savedThreshold, "°C")}`;
  }
  el.thresholdValue.textContent = thresholdText;
  // Fill the input once, without overwriting what the user is typing. Prefer
  // the threshold the device reports, since that is the one in effect.
  if (el.input.value === "" && document.activeElement !== el.input) {
    const value = reported ?? n.savedThreshold;
    if (typeof value === "number") el.input.value = value;
  }

  // History table
  const rows = n.readings.slice(0, HISTORY_SHOWN).map((r) => {
    const tr = make("tr");
    tr.append(
      make("td", null, formatTime(r.recorded_at)),
      make("td", null, formatNumber(r.temperature_c, "°C")),
      make("td", null, formatNumber(r.humidity_pct, "%")),
      make("td", null, LABELS.vent[r.vent] ?? r.vent ?? "—"),
      make("td", null, LABELS.mode[r.mode] ?? r.mode ?? "—")
    );
    return tr;
  });
  if (rows.length === 0) {
    const tr = make("tr");
    const td = make("td", "muted", "No readings yet");
    td.colSpan = 5;
    tr.append(td);
    rows.push(tr);
  }
  el.tbody.replaceChildren(...rows);
}

// Enables or disables a card's controls (while a command is waiting).
function setControlsBusy(node, busy) {
  const { el } = nodes.get(node);
  for (const button of el.buttons) button.disabled = busy;
  el.save.disabled = busy;
}

function setCommandStatus(node, text, type) {
  const { el } = nodes.get(node);
  el.commandStatus.className = `command-status${type ? ` command-status-${type}` : ""}`;
  el.commandStatus.textContent = text;
}

// ---------- Commands and confirmation ----------

// Starts tracking a command. "since" is the recorded_at of the newest reading
// already shown; only a reading newer than that can confirm the command. Both
// times come from AWS, so the browser's clock doesn't affect this check.
function startPending(node, label, confirmed, doneText) {
  const n = nodes.get(node);
  n.pending = {
    label,
    confirmed,
    doneText: doneText ?? ((time) => `confirmed by device at ${time}.`),
    since: n.readings[0]?.recorded_at ?? 0,
    startedAt: performance.now(), // elapsed time only, for the timeout
  };
  setControlsBusy(node, true);
  setCommandStatus(node, `${label}: sending…`, "pending");
}

// Called after each poll: confirms or times out the waiting command.
function checkPending(node) {
  const n = nodes.get(node);
  const p = n.pending;
  if (!p || p.sending) return;

  const match = n.readings.find((r) => r.recorded_at > p.since && p.confirmed(r));
  if (match) {
    n.pending = null;
    setControlsBusy(node, false);
    setCommandStatus(node, `${p.label}: ${p.doneText(formatTime(match.recorded_at))}`, "ok");
  } else if (performance.now() - p.startedAt > CONFIRM_TIMEOUT_MS) {
    n.pending = null;
    setControlsBusy(node, false);
    setCommandStatus(node, `${p.label}: device did not confirm. Check that the node and gateway are online.`, "error");
  }
}

async function onCommand(node, command) {
  const { label, confirmed, doneText } = COMMANDS.find((c) => c.command === command);
  startPending(node, label, confirmed, doneText);
  const n = nodes.get(node);
  n.pending.sending = true;
  try {
    await sendCommand(node, command);
    n.pending.sending = false;
    setCommandStatus(node, `${label}: waiting for device…`, "pending");
  } catch (err) {
    n.pending = null;
    setControlsBusy(node, false);
    setCommandStatus(node, `${label}: could not send command. ${err.message}`, "error");
  }
}

async function onSaveThreshold(node, input) {
  const value = Number(input.value);
  if (input.value === "" || !Number.isFinite(value) || value < 0 || value > 50) {
    setCommandStatus(node, "Enter a threshold from 0 to 50 °C.", "error");
    return;
  }
  const label = `Threshold ${value.toFixed(1)} °C`;
  startPending(node, label, (r) => sameThreshold(r.threshold_c, value));
  const n = nodes.get(node);
  n.pending.sending = true;
  try {
    const result = await saveThreshold(node, value);
    n.savedThreshold = result.threshold_c;
    n.pending.sending = false;
    setCommandStatus(node, `${label}: saved, waiting for device…`, "pending");
    renderNode(node);
  } catch (err) {
    n.pending = null;
    setControlsBusy(node, false);
    setCommandStatus(node, `${label}: could not save. ${err.message}`, "error");
  }
}

// ---------- Loading and polling ----------

// Adds a card for a device if it doesn't have one yet.
function ensureNode(device) {
  if (nodes.has(device.node)) return;
  const el = buildCard(device.node);
  nodes.set(device.node, {
    device,
    readings: [],
    savedThreshold: device.threshold_c,
    pending: null,
    el,
  });
  // Keep cards in node order (R1 before R2).
  const after = [...nodes.keys()].sort().find((k) => k > device.node && nodes.get(k).el.card.isConnected);
  grid.insertBefore(el.card, after ? nodes.get(after).el.card : null);
  renderNode(device.node);
}

function updateEmptyState() {
  emptyState.hidden = nodes.size > 0;
}

// Fetches the latest readings for every node. Returns true if all succeeded.
async function refreshAll() {
  const results = await Promise.allSettled(
    [...nodes.keys()].map(async (node) => {
      const n = nodes.get(node);
      try {
        const data = await getReadings(node, HISTORY_ROWS);
        n.readings = data.readings ?? [];
        if (typeof data.threshold_c === "number" && !n.pending) n.savedThreshold = data.threshold_c;
        n.el.cardError.textContent = "";
      } catch (err) {
        // A temporary failure is reported once in the banner; anything else
        // (such as 403) is specific to this node, so it goes on the card.
        if (!err.isTemporary) n.el.cardError.textContent = err.message;
        throw err;
      } finally {
        renderNode(node);
        checkPending(node);
      }
    })
  );

  const temporaryFailure = results.find((r) => r.status === "rejected" && r.reason?.isTemporary);
  if (temporaryFailure) {
    banner.textContent = `${temporaryFailure.reason.message} Retrying…`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
  return !temporaryFailure;
}

// Polls on a timer, waiting for each round to finish before scheduling the
// next so slow responses never pile up. Polling pauses while the tab is hidden.
// If a refresh is requested while one is running (for example, a node was just
// added), one more round runs right after instead of starting a second loop.
let pollInFlight = false;
let pollAgain = false;

async function pollLoop() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  if (pollInFlight) {
    pollAgain = true;
    return;
  }
  pollInFlight = true;
  try {
    await refreshAll();
  } finally {
    pollInFlight = false;
  }
  if (pollAgain) {
    pollAgain = false;
    return pollLoop();
  }
  pollTimer = setTimeout(pollLoop, POLL_INTERVAL_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollLoop(); // refresh immediately when the tab returns
  else clearTimeout(pollTimer);
});

// ---------- Add node ----------

addForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const node = addForm.node.value.trim();
  const name = addForm.name.value.trim();
  if (!NODE_ID_PATTERN.test(node)) {
    showMessage(addMessage, "Node ID must be 1-32 letters, digits, '-' or '_', for example R1.", "error");
    return;
  }

  const button = addForm.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const device = await addDevice(node, name);
    ensureNode(device);
    updateEmptyState();
    addForm.reset();
    showMessage(addMessage, `Added ${device.name} (${device.node}).`, "success");
    pollLoop(); // load its readings right away
  } catch (err) {
    showMessage(addMessage, err.message, "error");
  } finally {
    button.disabled = false;
  }
});

// ---------- Start ----------

async function start() {
  await requireLogin(); // redirects to login.html if not logged in
  const loading = document.getElementById("loading");
  try {
    const devices = await listDevices();
    devices.forEach(ensureNode);
    loading.hidden = true;
    updateEmptyState();
    pollLoop();
  } catch (err) {
    showMessage(loading, `Couldn't load your nodes. ${err.message}`, "error");
    // Try again shortly; the page recovers by itself when the network returns.
    setTimeout(start, 5000);
  }
}

start();
