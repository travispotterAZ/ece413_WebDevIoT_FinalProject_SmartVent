# SmartVent File Descriptions

What each significant file in the repository does.

## Node firmware (nRF52840)

| File | Purpose |
|---|---|
| `firmware/node/node.ino` | Firmware for one sensor node; R1 and R2 run the same sketch with a different `NODE_ID`. Reads the SHT31 over I²C and checks each measurement's CRC. Applies the automatic rule: open above the threshold, close more than 0.5 °C below it, otherwise hold. Drives the vent LED (off = closed, dimmed with PWM = half open, full = open). Advertises the Nordic UART Service over BLE and sends a 16-byte binary status packet with the node ID, mode, vent state, temperature, humidity and threshold. Handles commands from the gateway (`OPEN`, `CLOSE`, `HALF_OPEN`, `AUTO`, `SET <threshold>`, `PING`). `PING` flashes the LED three times without blocking sampling or BLE. |

## Gateway firmware (ESP32-S3)

| File | Purpose |
|---|---|
| `firmware/gateway/gateway.ino` | Gateway firmware. A separate FreeRTOS task scans for nodes named `R1` and `R2`, connects to each over BLE and relays commands to them, so a missing node never blocks the cloud connection. The main loop keeps Wi-Fi up and waits for network (NTP) time, because TLS certificate checks need the correct time. It then connects to AWS IoT Core over MQTT/TLS on port 8883 and subscribes to `smartvent/+/command`. Each node's binary status packet is turned into JSON and published to that node's own topic, `smartvent/R1/status` or `smartvent/R2/status`. Commands are accepted only when the node named in the JSON matches the topic, and are forwarded over BLE only to that node. Wi-Fi and MQTT reconnect automatically, and the BLE scan restarts whenever a node drops. |
| `firmware/gateway/secrets.example.h` | Template for `secrets.h`: Wi-Fi name and password, AWS IoT endpoint, client ID, Amazon root CA, device certificate and private key. Copy it to `secrets.h` and fill it in. `secrets.h` is in `.gitignore` and is never committed. |

## Cloud backend (AWS Lambda, Node.js)

Each function sits behind an API Gateway HTTP API route protected by a Cognito JWT authorizer, so every request needs a logged-in user.

| File | Purpose |
|---|---|
| `lambda/devices/index.mjs` | `POST /devices` registers a node to the logged-in user. It checks the node ID format and name length and refuses a node that is already registered (`409`). `GET /devices` lists the user's nodes, with names and saved thresholds. |
| `lambda/get-readings/index.mjs` | `GET /readings/{node}` returns the newest readings for a node (`limit` 1–100, default 20), after checking that the user owns the node (`403` otherwise). The readings are written to DynamoDB by the AWS IoT rule. |
| `lambda/send-command/index.mjs` | `POST /commands/{node}` and `PUT /devices/{node}/settings`. Checks ownership and validates the command (`OPEN`, `CLOSE`, `HALF_OPEN`, `AUTO`, `PING`) or the threshold (0–50 °C). Saves a new threshold. Publishes the message to that node's own topic, `smartvent/{node}/command`, so a command for one node never reaches another. Returns `202`, meaning the command was published; the device confirms it later in its status. |

## Web application

| File | Purpose |
|---|---|
| `web/index.html` | Home page: the application, sensors and outputs, what is controlled automatically, a diagram of how the nodes, gateway, AWS services and web app connect, how data and commands flow, and the team with each member's contributions. |
| `web/register.html` | Account creation in two steps: sign up, then enter the code Cognito emails. |
| `web/login.html` | Login form. |
| `web/dashboard.html` | Dashboard page (login required): node cards, connection banner and the Add node form. |
| `web/references.html` | Libraries, services, external code, course material and AI tools used, with links. |
| `web/css/styles.css` | All styles. Mobile first, with layout added for tablets (768px) and desktops (1024px). |
| `web/favicon.svg` | Site icon. |
| `web/js/config.js` | Region, API URL and Cognito IDs. None of these are secret. |
| `web/js/auth.js` | Wraps `amazon-cognito-identity-js`: sign up, confirm, log in, log out, session refresh and current user. Allows only safe pages for the post-login redirect, and turns Cognito errors into readable messages. |
| `web/js/api.js` | Calls the API with the user's ID token. Turns failures into `ApiError` messages that can be shown to the user, and sends the user to login when the session has expired. |
| `web/js/nav.js` | Builds the navigation bar on every page. Dashboard and Log out appear only when logged in; Log in and Register only when logged out. |
| `web/js/login.js` | Login page logic: validation, error messages, redirect after login. |
| `web/js/register.js` | Registration page logic: password rules matching the Cognito policy, confirmation code, resend code. |
| `web/js/dashboard.js` | Dashboard logic. Polls readings every 3 seconds and pauses while the tab is hidden. Builds one card per node with readings, mode, vent, threshold, last update, online/offline status and the five most recent readings. Sends commands and threshold changes, then waits up to 15 seconds for the node's own report to confirm the change before showing it. Also handles the Add node form and connection errors. |

## Tools

| File | Purpose |
|---|---|
| `tools/gateway_simulator.py` | Stands in for the gateway and both nodes. Connects to AWS IoT Core with the gateway's certificate and topics, publishes statuses and answers commands with the same automatic rule as the firmware. Used to build and test the cloud and web app before the hardware was ready. |
| `tools/deploy_web.sh` | Deploys `web/`: zips it, uploads it to the private S3 deploy bucket, and tells the EC2 server through AWS Systems Manager to install it. |
| `tools/ec2-user-data.sh` | First-boot setup for the EC2 web server: installs nginx with security headers and the `smartvent-deploy` script used by `deploy_web.sh`. |
| `tools/build_report.py` | Builds the PDF report `docs/SmartVent_Report.pdf` from `docs/report/REPORT.md`. Run `uv run --with reportlab python tools/build_report.py`. |

## Documentation and configuration

| File | Purpose |
|---|---|
| `README.md` | Project overview, links, login for grading, architecture, message format, API, tests, setup, team, lessons, challenges, AI use and references. |
| `docs/SmartVent_Report.pdf` | The project report: implementation, file descriptions, results, lessons learned, challenges, team contributions and references. |
| `docs/report/REPORT.md` | Source text of the PDF report. Edit this, then rebuild the PDF. |
| `docs/AWS_DEPLOYMENT.md` | Description of every AWS component (IoT Core, IoT rule, DynamoDB, Cognito, Lambda, API Gateway, EC2 and S3) and how they work together. |
| `docs/WEB_PLAN.md` | Web application design: pages, authentication, dashboard behaviour, command confirmation, errors and test checklist. |
| `docs/FILE_DESCRIPTIONS.md` | This file. |
| `.gitignore` | Keeps secrets (`secrets.h`, certificates, keys, `.env`) and `node_modules/` out of the repository. |
