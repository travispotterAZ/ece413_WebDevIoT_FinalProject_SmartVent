// Calls to the SmartVent API (API Gateway + Lambda).
//
// Every request carries the user's Cognito ID token. Failures are thrown as
// ApiError with a message ready to show the user, so pages don't have to know
// about HTTP status codes.

import { CONFIG } from "./config.js";
import { getIdToken, signOut } from "./auth.js";

export class ApiError extends Error {
  // status is the HTTP status, or 0 if the server couldn't be reached.
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }

  // True for problems that may fix themselves (network down, server error),
  // as opposed to a request the API rejected.
  get isTemporary() {
    return this.status === 0 || this.status >= 500;
  }
}

// Sends the user to the login page and returns to the current page afterwards.
function goToLogin() {
  signOut();
  const page = location.pathname.split("/").pop() || "index.html";
  location.replace(`login.html?next=${encodeURIComponent(page)}`);
}

// Makes an authenticated request and returns the parsed JSON response.
async function request(method, path, body) {
  const token = await getIdToken(); // refreshes the token if it has expired
  if (!token) {
    goToLogin();
    throw new ApiError(401, "Your session has ended. Please log in again.");
  }

  const options = {
    method,
    headers: { Authorization: `Bearer ${token}` },
  };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(CONFIG.apiUrl + path, options);
  } catch {
    // fetch only throws when no response arrived at all.
    throw new ApiError(0, "Can't reach the server. Check your internet connection.");
  }

  let data = {};
  try {
    data = await response.json();
  } catch {
    // Some error responses have no JSON body; fall back to the status below.
  }

  if (response.status === 401) {
    // The token was rejected (for example, the account was deleted).
    goToLogin();
    throw new ApiError(401, "Your session has ended. Please log in again.");
  }
  if (!response.ok) {
    const message =
      data.error ||
      (response.status >= 500
        ? "The server had a problem. Please try again."
        : `Request failed (${response.status}).`);
    throw new ApiError(response.status, message);
  }
  return data;
}

// The path segment for a node ID. IDs are validated by the API, but encoding
// keeps an odd value from changing the URL path.
function nodePath(node) {
  return encodeURIComponent(node);
}

// GET /devices -> [{node, name, threshold_c}]
export async function listDevices() {
  const data = await request("GET", "/devices");
  return data.devices ?? [];
}

// POST /devices -> {node, name, threshold_c}
export function addDevice(node, name) {
  return request("POST", "/devices", { node, name });
}

// GET /readings/{node} -> {node, name, threshold_c, readings: [...newest first]}
export function getReadings(node, limit = 10) {
  return request("GET", `/readings/${nodePath(node)}?limit=${limit}`);
}

// POST /commands/{node}; command is OPEN, CLOSE, HALF_OPEN, AUTO or PING (flash LED).
export function sendCommand(node, command) {
  return request("POST", `/commands/${nodePath(node)}`, { command });
}

// PUT /devices/{node}/settings
export function saveThreshold(node, thresholdC) {
  return request("PUT", `/devices/${nodePath(node)}/settings`, { threshold_c: thresholdC });
}
