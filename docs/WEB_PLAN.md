# SmartVent Web Development Plan

Owner: Travis Potter. Due Monday, December 14, 11:59 PM. Target: feature complete Saturday, December 12.

The AWS backend is built and tested (see [AWS_DEPLOYMENT.md](AWS_DEPLOYMENT.md)), so the web app can be built against the live API before the hardware is ready.

## Stack

- Plain HTML, CSS and JavaScript (no build step, no framework). Served locally with VS Code Live Server while developing, then by nginx on EC2.
- `amazon-cognito-identity-js`, loaded from a CDN with a pinned version, for sign-up, confirmation, login, logout and token refresh. It signs in with SRP, so the password itself is never sent.
- Chart.js for reading history, only if time allows. A table of recent readings comes first.

## Configuration

`web/js/config.js` holds the values below. None of them are secret: they are already visible to any browser that loads the site, and the API checks every request with Cognito. Commit this file.

| Setting | Value |
|---|---|
| Region | `us-east-2` |
| API URL | `https://gre3e61g17.execute-api.us-east-2.amazonaws.com` |
| User pool ID | `us-east-2_eot9JPYUh` |
| App client ID | `7e3hepmet3q7ten8ft4sel12i7` |

CORS allows the EC2 site `http://16.58.139.138`, plus `http://localhost:5500`, `http://127.0.0.1:5500` and `http://localhost:8080` for local work.

## Files

```
web/
  index.html          Project and team page (home)
  register.html       Sign up, then enter the emailed confirmation code
  login.html          Log in
  dashboard.html      Add nodes, view and control each node (login required)
  references.html     APIs, libraries, external code and AI tools, with links
  css/styles.css      All styles, mobile first
  js/config.js        Settings above
  js/auth.js          Cognito wrapper: signUp, confirm, resendCode, signIn, signOut, getIdToken
  js/api.js           fetch wrapper: adds the token, parses JSON, turns errors into messages (ApiError)
  js/nav.js           Shared navigation bar; shows Dashboard and Log out only when signed in
  js/register.js      Register page: sign-up form, then the confirmation-code step
  js/login.js         Login page, including the link to the code step for unconfirmed accounts
  js/dashboard.js     Polling, node cards, commands and confirmation
  favicon.svg         Site icon
```

Status (12/8): layout, navigation, register, login, logout and the full dashboard are built and browser-tested against the live API with `tools/gateway_simulator.py` standing in for the hardware. The home page (project, hardware, automatic rule, architecture diagram, data and command paths, team) and the references page are also built. Still to fill in: the teammate's name and contributions on the home page, and the firmware libraries and the teammate's AI tool use on the references page (marked TODO in the HTML).

Every page loads `config.js`, `auth.js` and `nav.js`, and has the same navigation bar: Home, Dashboard, References, then Log in / Register or Log out.

## Authentication

- **Register:** email and password (at least 8 characters, with upper case, lower case and a number). Cognito emails a 6-digit code. The page then shows a code field and a "Resend code" button. After confirming, go to the login page.
- **Log in:** on success, go to the dashboard. Cognito keeps the session in `localStorage`.
- **Every API call:** `getIdToken()` calls the library's `getSession()`, which refreshes the 60-minute ID token automatically while the 7-day refresh token is valid. Send it as `Authorization: Bearer <ID token>`.
- **Protected page:** `dashboard.html` checks for a session on load and goes to `login.html` if there is none.
- **Log out:** `signOut()` clears the stored session, then go to the home page.
- **Limit:** Cognito's built-in email sender allows about 50 emails a day. That is enough for the class, but don't make many throwaway accounts while testing.

## API used by the dashboard

| Call | When |
|---|---|
| `GET /devices` | On load and after adding a node |
| `POST /devices` `{"node","name"}` | Add node form |
| `GET /readings/{node}?limit=10` | Every 3 seconds, for each node |
| `POST /commands/{node}` `{"command"}` | Open, Half open, Close, Auto buttons |
| `PUT /devices/{node}/settings` `{"threshold_c"}` | Threshold Save button |

With two nodes this is about one request per second per open dashboard, well under the API limit of 10 per second. Polling pauses while the browser tab is hidden.

## Dashboard

One card per registered node, in node order:

- Name and node ID
- Temperature (°C) and humidity (%), from the newest reading
- Mode (`AUTO` or `MANUAL`) and vent state (`OPEN`, `HALF_OPEN`, `CLOSED`), as reported by the device, with a small LED-style indicator: off, dim or bright
- Threshold the device reports, plus the saved threshold if they differ ("saved 26.5 °C, device still using 27.0 °C")
- Last update time, and an "Offline" badge if the newest reading is more than 30 seconds old
- Buttons: Open, Half open, Close, Auto
- Threshold input (0 to 50 °C, step 0.5) with Save
- Status line for the last command: Sending, Waiting for device, Confirmed, or Device did not confirm
- Recent history: the last 10 readings in a small table

Plus an **Add node** form (node ID and optional name). A node with no readings yet shows "No data received yet", not an error.

Device names are shown with `textContent`, never `innerHTML`, so a name cannot inject script into the page.

## Command confirmation

The dashboard only ever shows what the device reports. Pressing a button never changes the displayed state.

1. Disable that card's buttons and show "Sending".
2. On `202`, remember the `recorded_at` of the newest reading already shown, and show "Waiting for device".
3. On each poll, look for a reading with a later `recorded_at` that matches:

| Command | Confirmed when the newer reading has |
|---|---|
| Open | `mode` MANUAL and `vent` OPEN |
| Half open | `mode` MANUAL and `vent` HALF_OPEN |
| Close | `mode` MANUAL and `vent` CLOSED |
| Auto | `mode` AUTO |
| Save threshold | `threshold_c` equal to the new value |

4. Show "Confirmed" and re-enable the buttons. If nothing matches within 15 seconds, show "Device did not confirm" and re-enable them. Nodes report at least every 5 seconds, so 15 seconds allows for about three reports.

`recorded_at` is set by AWS when a reading arrives, so this comparison never uses the browser's clock. The 15-second timeout does use the browser's clock, but only to measure elapsed time, so a wrong computer clock doesn't matter. Only the Offline badge compares a reading's time with the browser's clock; if the computer's clock is badly off it could be wrong, which is acceptable for the demo.

## Errors

| Situation | What the user sees |
|---|---|
| `401` | Session expired: go to the login page |
| `403` | "This node is not registered to your account" |
| `409` on Add node | "Node R1 is already registered" |
| `400` | The API's error message, for example the threshold range |
| `5xx` or network failure | A banner: "Can't reach the server. Retrying…". Polling continues, and the banner clears when a request succeeds. |
| Command fails to send | The card's status line shows "Could not send command" with the reason. The displayed state does not change. |

## Project and references pages

- **Home (`index.html`):**
  - what SmartVent does and why
  - the two SHT31 sensors and the LED vent outputs, and the automatic rule
  - an architecture diagram covering both nodes, the gateway, IoT Core, DynamoDB, Lambda, API Gateway, Cognito, EC2 and the browser, drawn as inline SVG or an image
  - each team member and what they built
- **References (`references.html`):**
  - `amazon-cognito-identity-js`, Chart.js if used, the AWS SDK for JavaScript v3, PubSubClient or whatever MQTT library the firmware uses, and the BLE and SHT31 libraries
  - lecture code used as a starting point
  - AI tools and how they were used
  - each with a link

## Responsive design

- Viewport meta tag on every page.
- Mobile first: one column below 768 px, two columns of node cards from 768 px up.
- The navigation bar collapses to a menu button on phones.
- Buttons are at least 44 px tall so they are easy to tap.
- Test at about 375 px, 768 px and 1280 px wide with the browser's device toolbar, and on a real phone once on EC2.

## Deployment

1. Develop locally with Live Server (`http://127.0.0.1:5500/web/`).
2. Deployed to EC2 (step 7 in the AWS doc): http://16.58.139.138/. Redeploy with `bash tools/deploy_web.sh`.
3. `http://16.58.139.138` is in the API's CORS origins.
4. Login, the dashboard and commands were tested on the EC2 site on 12/8. The site is plain HTTP, but Cognito and the API are called over HTTPS, so credentials and tokens are not sent in clear text.

## Schedule

| Day | Goal |
|---|---|
| Tue 12/8 | ~~Message format, repository~~ Done. ~~AWS backend and API, tested~~ Done ahead of schedule. |
| Wed 12/9 | Shared layout, navigation, CSS, register, confirm, login and logout |
| Thu 12/10 | Dashboard: node cards, polling, add node, commands with confirmation, errors |
| Fri 12/11 | Home and references pages, responsive pass, deploy to EC2 |
| Sat 12/12 | Test with real hardware from the teammate, fix issues |
| Sun 12/13 | Pitch video, demo video, documentation |
| Mon 12/14 | Final checks and submission |

Optional, only if everything above is done by Friday: the AI Device Assistant (+5 extra credit). It would be a read-only chat that fetches the user's readings first, then asks an LLM.

## Test checklist

- [ ] Register, confirm, log in, log out
- [ ] Dashboard redirects to login when signed out
- [ ] Add R1 and R2; adding R1 again shows "already registered"
- [ ] Both nodes update separately
- [ ] A command to R1 does not change R2
- [ ] Manual commands work, and Auto restores sensor control
- [ ] Changing the threshold changes behavior
- [ ] Status shows "Waiting for device" until the device confirms, and "Device did not confirm" when it doesn't
- [ ] Requests without a token are rejected
- [ ] A second account cannot read or control your nodes
- [ ] Errors show when the network or gateway is off, and clear when it returns
- [ ] Layout works on phone, tablet and desktop
