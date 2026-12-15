# SmartVent: Final Project Report

ECE 413 Web Development and IoT, Fall 2026. *Make It Smart: Sense, Connect, Control.*

Team: Travis Potter, Josh Dokken, Andrew Kostick

| Item | Value |
|---|---|
| Web application | http://16.58.139.138/ |
| Login for grading | Email `travispotter@arizona.edu`, password `Ece413Final` |
| Source code | https://github.com/travispotterAZ/ece413_WebDevIoT_FinalProject_SmartVent |
| Pitch video | [[TODO: add link]] |
| Demonstration video | [[TODO: add link]] |

<!-- toc -->

<!-- pagebreak -->

## 1. Project overview

SmartVent monitors temperature and humidity in two rooms and opens or closes each room's vent. Each room has an nRF52840 sensor node with an SHT31 temperature and humidity sensor and an LED that shows the vent position. The nodes send their readings over Bluetooth Low Energy (BLE) to an ESP32-S3 gateway, which publishes them to AWS IoT Core over MQTT with TLS. AWS stores the readings and makes them available to a web application.

Each vent runs automatically: it opens when the room is warmer than a threshold the user sets, and closes when the room cools back down. From the web dashboard a user can watch both rooms, change each room's threshold, take manual control of a vent (open, half open or closed), return it to automatic control, or flash a node's LED to find it.

This report is the project's user manual and implementation record. Sections 2 and 3 describe how the system was built, Section 4 shows the results, and Sections 5 to 8 cover lessons learned, challenges, team contributions and references.

## 2. Project implementation

### 2.1 System architecture

```
nRF52840 node R1 --BLE--\
                         ESP32-S3 gateway --MQTT/TLS--> AWS IoT Core --rule--> DynamoDB
nRF52840 node R2 --BLE--/        ^                           ^                    |
                                 |______ command topic ______|                    v
                                                             |___ Lambda <--> API Gateway
                                                                                  ^
                                                  Browser (web app served by EC2) |
                                                  Login: Amazon Cognito
```

| Layer | Hardware or service | Job |
|---|---|---|
| Sensing and control | 2 x nRF52840 with SHT31 and LED | Measure the room, run the automatic rule, drive the vent LED |
| Gateway | ESP32-S3 | Link both nodes over BLE to AWS IoT Core over Wi-Fi |
| Messaging | AWS IoT Core | MQTT broker with one status and one command topic per node |
| Storage | AWS IoT rule, DynamoDB | Store every status message; store each user's nodes |
| API | API Gateway, Lambda | HTTPS endpoints for readings, node registration and commands |
| Accounts | Amazon Cognito | Registration, login and login tokens |
| Web | EC2 with nginx | Serve the website |

### 2.2 Sensor nodes (nRF52840)

Both nodes run the same firmware (`firmware/node/node.ino`). The only difference is the node ID, `R1` or `R2`, set before flashing.

- **Sensing:** every 2 seconds the node asks the SHT31 for a high-repeatability measurement over I2C (address `0x44`). It checks the CRC byte that follows each value and converts the raw values to degrees Celsius and percent relative humidity using the formulas in the Sensirion datasheet. A failed read is reported on the serial monitor and skipped.
- **Automatic control:** in automatic mode the vent opens when the temperature is above the threshold (default 25 °C) and closes when it is more than 0.5 °C below it. Between those two points the vent stays as it is, so it does not flicker open and closed around the threshold.
- **Manual control:** an `OPEN`, `CLOSE` or `HALF_OPEN` command switches the node to manual mode and sets the vent. `AUTO` switches back to automatic mode and applies the rule immediately. `SET` changes the threshold.
- **Output:** the vent position is shown on the LED with PWM: off for closed, 25% brightness for half open and full brightness for open. `PING` flashes the LED three times without pausing sensing or BLE, then restores the normal brightness.
- **Reporting:** after each reading and after each command the node sends its status to the gateway, so a command is confirmed within moments.

### 2.3 Circuits

Each sensor node is an nRF52840 development board with an SHT31 temperature and humidity sensor and one LED, wired the same way on a breadboard. The gateway is an ESP32-S3 development board; it needs no external parts, is powered over USB and uses its built-in BLE and Wi-Fi radios.

| Part | Quantity | Used for |
|---|---|---|
| nRF52840 development board | 2 | Sensor nodes R1 and R2 |
| ESP32-S3 development board | 1 | Gateway |
| SHT31 temperature and humidity sensor | 2 | One per node, on I2C |
| LED | 2 | Vent position, one per node |
| 1 kΩ resistor | 2 | LED current limiting, one per node |

Wiring for each node:

| Connection | nRF52840 pin | Notes |
|---|---|---|
| SHT31 VIN | Switched VCC (enabled by P0.13) | The firmware turns sensor power on at startup |
| SHT31 GND | GND | |
| SHT31 SDA | P0.06 (pad 006) | I2C data, sensor address 0x44 |
| SHT31 SCL | P0.08 (pad 008) | I2C clock |
| Vent LED anode | Pad 017 through a 1 kΩ resistor | PWM output: off, 25% or full brightness |
| Vent LED cathode | GND | |

With a 3.3 V output, the 1 kΩ resistor limits the LED current to about 1.5 mA for the red LED, and less for the blue one. That is bright enough to show the vent position and well within the pin's limits.

![Figure 1. Wiring of one sensor node: SHT31 on I2C (SDA on pad 006, SCL on pad 008) and the vent LED on pad 017 through a 1 kΩ resistor.](images/node-wiring-diagram.jpg)

### 2.4 ESP32-S3 gateway

The gateway firmware (`firmware/gateway/gateway.ino`) runs two jobs side by side:

- **BLE task:** a separate FreeRTOS task scans every 3 seconds for any node that is not connected, connects to devices named `R1` and `R2` that advertise the Nordic UART Service, and relays queued commands to them. Running BLE in its own task means a missing node never stalls the cloud connection.
- **Cloud loop:** the main loop keeps Wi-Fi connected, waits for network (NTP) time because TLS certificate checks need the correct date, then connects to AWS IoT Core on port 8883 with its device certificate and subscribes to `smartvent/+/command`. It publishes each node's newest reading as JSON to that node's status topic.
- **Reconnection:** Wi-Fi reconnects automatically (failed attempts are retried every 15 seconds), MQTT is retried every 5 seconds, and a dropped node is found again by the next BLE scan. Readings and commands older than 5 seconds are discarded rather than sent late.

### 2.5 BLE communication

Nodes and gateway use the Nordic UART Service (NUS): the node notifies status on the TX characteristic, and the gateway writes commands to the RX characteristic.

**Status, node to gateway:** one 16-byte binary packet, which fits in a single BLE notification.

| Bytes | Content |
|---|---|
| 0 | Format version (1) |
| 1 | Room digit: `'1'` for R1, `'2'` for R2 |
| 2 | Mode: 0 automatic, 1 manual |
| 3 | Vent: 0 closed, 1 open, 2 half open |
| 4-7 | Temperature, °C (float) |
| 8-11 | Humidity, % (float) |
| 12-15 | Threshold, °C (float) |

The gateway rejects a packet with the wrong length or version, a room digit that does not match the node it came from, or values that are out of range or not finite. It then builds the JSON status published to AWS:

```json
{"node":"R1","temperature_c":28.2,"humidity_pct":44.1,"mode":"AUTO","vent":"OPEN","threshold_c":27.0}
```

**Commands, gateway to node:** one text line per command, such as `R1 OPEN` or `R1 SET 26.5`, written in pieces of at most 20 bytes. The node ignores any line that does not start with its own ID.

### 2.6 AWS services

| Service | Name | What it does |
|---|---|---|
| AWS IoT Core | Thing `smartvent-gateway` | MQTT broker. The gateway authenticates with an X.509 certificate; policy `SmartVentGatewayPolicy` lets it connect only as `smartvent-gateway`, publish only to `smartvent/*/status` and subscribe only to `smartvent/*/command`. |
| AWS IoT rule | `smartvent_store_readings` | `SELECT temperature_c, humidity_pct, mode, vent, threshold_c, topic(2) AS node, timestamp() AS recorded_at FROM 'smartvent/+/status'`, written to DynamoDB. The node ID comes from the topic. |
| DynamoDB | `SmartVentReadings` | One item per status message, keyed by `node` and `recorded_at` (ms). |
| DynamoDB | `SmartVentDevices` | One item per registered node: owner, name and threshold. Keyed by `node`, so a node can belong to only one user; index `userId-index` lists a user's nodes. |
| Lambda (Node.js) | `SmartVentDevices`, `SmartVentGetReadings`, `SmartVentSendCommand` | The API's logic. Each function has its own IAM role with only the permissions it needs. |
| API Gateway | HTTP API `SmartVentApi` | Five HTTPS routes, all protected by a Cognito JWT authorizer, with CORS and throttling (10 requests/s). |
| Cognito | User pool `SmartVentUsers`, app client `SmartVentWeb` | Accounts with verified email addresses, SRP login and tokens. |
| EC2, S3 | Instance `smartvent-web`, private deploy bucket | nginx serves the website at a fixed Elastic IP; the site is deployed from S3 through Systems Manager. |

A full description of each component is in `docs/AWS_DEPLOYMENT.md`.

### 2.7 API

Base URL: `https://gre3e61g17.execute-api.us-east-2.amazonaws.com`. Every route requires the header `Authorization: Bearer <Cognito ID token>`.

| Route | Request | Success response |
|---|---|---|
| `POST /devices` | `{"node":"R1","name":"Bedroom"}` | `201 {"node":"R1","name":"Bedroom"}` |
| `GET /devices` | none | `200 {"devices":[{"node":"R1","name":"Bedroom","threshold_c":27.0}]}` |
| `GET /readings/{node}?limit=20` | `limit` 1-100, default 20 | `200 {"node":"R1","readings":[...]}`, newest first |
| `PUT /devices/{node}/settings` | `{"threshold_c":26.5}` (0-50) | `202 {"message":"Settings sent"}` |
| `POST /commands/{node}` | `{"command":"OPEN"}`: `OPEN`, `CLOSE`, `HALF_OPEN`, `AUTO` or `PING` | `202 {"message":"Command published"}` |

Each reading has `node`, `recorded_at` (ms), `temperature_c`, `humidity_pct`, `mode`, `vent` and `threshold_c`. Errors return `{"error":"..."}` with `400` (bad input), `403` (not your node), `409` (node already registered) or `500`; API Gateway returns `401` for a missing or invalid token. A `202` means the command was published, not that the device carried it out.

### 2.8 Authentication and access control

- Users register with an email address and password on the website. Cognito emails a verification code that the user enters to confirm the account. Passwords need at least 8 characters with uppercase, lowercase and a number.
- Login uses Cognito's SRP protocol through the `amazon-cognito-identity-js` library, so the password itself is never sent. The browser keeps a 60-minute ID token and a 7-day refresh token, and refreshes the ID token automatically.
- Every API call carries the ID token. API Gateway's JWT authorizer rejects requests without a valid token before any Lambda function runs.
- Each Lambda function takes the user ID from the verified token, never from the request, and checks that the user owns the node before reading or commanding it. One user can therefore never see or control another user's node.
- The device certificate and Wi-Fi password live only in the gateway's `secrets.h`, which is excluded from the repository by `.gitignore`.

### 2.9 Web application

The website is plain HTML, CSS and JavaScript served by nginx on EC2. All calls to Cognito and the API use HTTPS.

- **Pages:** Home (the application, hardware, automatic control, system diagram and team), Register, Log in, Dashboard and References. The navigation bar shows Dashboard and Log out only when logged in.
- **Dashboard:** one card per registered node showing temperature, humidity, mode, vent state, threshold, last update time, an online/offline badge (offline after 30 seconds without a reading) and the five most recent readings. Buttons send Open, Half open, Close, Auto and Ping; a field changes the automatic threshold; a form adds a new node by ID and name.
- **Reported state only:** pressing a button never changes what the card shows. The dashboard waits up to 15 seconds for the node's own report to confirm the change, then shows "confirmed" or explains that the node did not respond.
- **Errors:** a banner appears when the API cannot be reached, each card shows its own loading errors, and rejected requests (for example an invalid threshold or a node another user owns) are explained in plain language. An expired login sends the user back to the login page.
- **Responsive design:** the layout is mobile first, with extra columns for tablets (768 px) and desktops (1024 px), and buttons sized for touch.

### 2.10 How sensor data reaches the dashboard

1. A node reads its SHT31 and sends a 16-byte status packet to the gateway over BLE.
2. The gateway checks the packet, converts it to JSON and publishes it to the node's topic, for example `smartvent/R1/status`.
3. The AWS IoT rule stores the message in `SmartVentReadings`, adding the node ID from the topic and the arrival time.
4. Every 3 seconds the dashboard calls `GET /readings/R1` with the user's ID token.
5. API Gateway checks the token, and `SmartVentGetReadings` checks ownership and returns the newest readings, which the dashboard displays.

### 2.11 How a command reaches the correct node

1. The user presses **Open** on R1's card. The browser calls `POST /commands/R1`.
2. API Gateway checks the token. `SmartVentSendCommand` checks that the user owns R1, validates the command and publishes `{"node":"R1","command":"OPEN"}` to `smartvent/R1/command`.
3. The gateway, subscribed to `smartvent/+/command`, accepts the message only if the node in the JSON matches the node in the topic, and queues the line `R1 OPEN` for R1 only.
4. The BLE task writes the line to R1. R1 switches to manual mode, opens the vent and reports its new state.
5. The new reading reaches the dashboard by the path in Section 2.10, and the card shows the command as confirmed. R2 never receives the command.

<!-- pagebreak -->

## 3. File descriptions

### Node firmware (nRF52840)

| File | Purpose |
|---|---|
| `firmware/node/node.ino` | Node firmware for R1 and R2: SHT31 reading with CRC check, automatic rule, LED output with PWM, BLE status packets and command handling, non-blocking `PING` flash. |

### Gateway firmware (ESP32-S3)

| File | Purpose |
|---|---|
| `firmware/gateway/gateway.ino` | Gateway firmware: BLE task that finds and connects to both nodes and relays commands; cloud loop that keeps Wi-Fi, network time and MQTT/TLS connected, converts status packets to JSON and publishes them per node; command routing that checks node and command before forwarding. |
| `firmware/gateway/secrets.example.h` | Template for `secrets.h`: Wi-Fi credentials, AWS IoT endpoint, client ID, root CA, device certificate and private key. The real `secrets.h` is never committed. |

### Cloud backend (AWS Lambda)

| File | Purpose |
|---|---|
| `lambda/devices/index.mjs` | `POST /devices` registers a node to the user (validates ID and name, refuses a node already registered); `GET /devices` lists the user's nodes. |
| `lambda/get-readings/index.mjs` | `GET /readings/{node}` checks ownership and returns the newest readings from DynamoDB. |
| `lambda/send-command/index.mjs` | `POST /commands/{node}` and `PUT /devices/{node}/settings` check ownership, validate the command or threshold, save the threshold and publish to the node's own command topic. |

### Web application

| File | Purpose |
|---|---|
| `web/index.html` | Home page: application, hardware, automatic control, system diagram, data and command flow, team. |
| `web/register.html`, `web/js/register.js` | Account creation and email confirmation code. |
| `web/login.html`, `web/js/login.js` | Login form and redirect after login. |
| `web/dashboard.html`, `web/js/dashboard.js` | Dashboard: polling, node cards, recent readings, commands with confirmation, threshold changes, adding nodes, error handling. |
| `web/references.html` | Libraries, services, course material and AI tools used, with links. |
| `web/js/auth.js` | Cognito sign-up, login, logout and session refresh. |
| `web/js/api.js` | API calls with the login token, and readable error messages. |
| `web/js/nav.js` | Navigation bar that changes with login state. |
| `web/js/config.js` | Region, API URL and Cognito IDs (not secret). |
| `web/css/styles.css` | Mobile-first responsive styles. |

### Tools and documentation

| File | Purpose |
|---|---|
| `tools/gateway_simulator.py` | Simulates the gateway and both nodes against AWS IoT Core, for testing the cloud and web app without hardware. |
| `tools/deploy_web.sh`, `tools/ec2-user-data.sh` | Deploy the website to EC2 through S3 and Systems Manager; first-boot nginx setup. |
| `tools/build_report.py` | Builds this PDF report from `docs/report/REPORT.md`. |
| `docs/SmartVent_Report.pdf`, `docs/report/REPORT.md` | This report and its source text. |
| `README.md` | Project overview, links, login, message format, API, setup, team and references. |
| `docs/AWS_DEPLOYMENT.md` | Description of every AWS component and how they connect. |
| `docs/WEB_PLAN.md` | Web application design and test checklist. |
| `docs/FILE_DESCRIPTIONS.md` | Detailed description of every file. |

<!-- pagebreak -->

## 4. Results

### 4.1 Hardware and system tests

All tests were run with both nodes, the gateway, the live AWS system and the AWS IoT console.

| Test | Result |
|---|---|
| Gateway connects to AWS IoT as `smartvent-gateway` and subscribes to `smartvent/+/command` | Pass |
| Status messages from R1 and R2 arrive on their own topics and are stored in DynamoDB | Pass |
| Automatic mode opens the vent above the threshold and closes it 0.5 °C below | Pass |
| `OPEN`, `CLOSE` and `HALF_OPEN` set the LED to full, off and dimmed | Pass |
| `AUTO` returns the node to automatic control | Pass |
| `SET` changes the threshold at which the vent opens | Pass |
| `PING` flashes the LED three times and reports status | Pass |
| A command for R2 changes only R2, and one for R1 only R1 | Pass |
| A command with a missing or mismatched node, command or threshold is rejected by the gateway | Pass |
| The gateway detects power loss and reconnects when power returns | Pass |
| The API returns `401` without a login token and `403` for another user's node | Pass |

### 4.2 Screenshots and recorded readings

![Figure 2. The complete hardware: the two nRF52840 sensor nodes, each with an SHT31 sensor and vent LED (top and middle), and the ESP32-S3 gateway with its external antenna (bottom).](images/image_of_full_system.jpg)

**Manual control and device-specific commands.** In Figure 3 both nodes are online. Pressing **Open** on R1 switched only R1 to manual mode with its vent open, confirmed by the device at 2:21:29 PM. R2 stayed in automatic mode with its vent closed. R1's recent readings show the exact moment of the change: Closed and Automatic at 2:21:27, then Open and Manual from the next report.

![Figure 3. Dashboard with both nodes online: R1 in manual mode with its vent opened by command, while R2 stays in automatic mode.](images/both-online-one_open-one_auto.png)

**Automatic control.** In Figure 4 both nodes are back in automatic mode. R1's threshold was set to 21.0 °C, confirmed by the device. Its temperature of 23.1 °C is above that, so R1 opened its vent by itself. R2's threshold was set back to 25.0 °C; at 23.1 °C it is below the threshold, so R2 closed its vent on its own. R2's readings show the switch from Open to Closed at 2:23:19, right after the new threshold took effect.

![Figure 4. Automatic control on both nodes: R1 (threshold 21 °C) opened its vent at 23.1 °C, and R2 (threshold 25 °C) closed its vent.](images/both_online_auto-one_auto_open-one_auto_closed.png)

**Recorded readings in DynamoDB.** Figures 5 and 6 show the `SmartVentReadings` table queried for each node at about 2:39 PM on December 14, newest first. Every status message is stored as its own item with the node ID, the arrival time `recorded_at` (milliseconds), temperature, humidity, mode, threshold and vent state. A new reading arrives about every 2 seconds per node. Both nodes are in automatic mode at about the same temperature, but with different thresholds: R1 (threshold 21 °C) is at about 22.5 °C, so its vent is OPEN, while R2 (threshold 25 °C) is at about 22.3 °C, so its vent is CLOSED. Each node follows its own setting.

![Figure 5. Stored readings for R1 in DynamoDB: automatic mode, threshold 21 °C, vent OPEN.](images/dynamodb-readings-R1.png)

![Figure 6. Stored readings for R2 in DynamoDB: automatic mode, threshold 25 °C, vent CLOSED.](images/dynamodb-readings-R2.png)

## 5. Lessons learned

- A command being sent is not the same as a command being carried out, so the dashboard shows only the state the device reports, and an API `202` only means the command was published.
- Giving each node its own MQTT topic made command routing simple and safe, because the gateway only has to read the topic to know which node a command is for.
- Access rules have to be enforced in the backend, not just in the web page, so every Lambda function checks that the logged-in user owns the node before reading or changing it.
- Agreeing on the message format early saved time, because the firmware, IoT rule, IoT policy, Lambda functions and dashboard all depend on the same field and topic names.
- A gateway simulator let the cloud and web application be built and tested before the hardware was ready, and made it easy to test failure cases such as a node that never confirms a command.
- Secrets must be kept out of the repository from the start, because git keeps a file in its history even after it is deleted.

## 6. Challenges

- The gateway's TLS connection to AWS IoT Core needs the correct time to check certificates, and the ESP32-S3 starts with no clock, so the gateway now waits for network (NTP) time before connecting.
- BLE packets are limited to 20 bytes by default, so the node sends its status as a compact 16-byte binary packet and the gateway splits longer commands into 20-byte writes.
- Scanning for a missing node blocked the MQTT connection, so BLE scanning and command relaying were moved to a separate FreeRTOS task that runs alongside the cloud connection.
- Writing the LED brightness on every loop restarted the nRF52840's hardware PWM and made the LED flicker during `PING`, so the firmware now writes the LED only when the flash step changes.
- AWS IoT allows only one connection per client ID, so the simulator and the real gateway kept disconnecting each other until we made sure only one ran at a time.

## 7. Team contributions

| Member | Main work |
|---|---|
| Travis Potter | Web application front end, API Gateway and Cognito login, gateway simulator and testing, EC2 deployment |
| Josh Dokken | Hardware, node firmware and gateway firmware |
| Andrew Kostick | Cloud backend: IoT Core, IoT rule, DynamoDB, Lambda |

| Component | Travis Potter | Josh Dokken | Andrew Kostick | Total |
|---|---|---|---|---|
| Hardware | 0% | 100% | 0% | 100% |
| Firmware | 0% | 100% | 0% | 100% |
| Front end | 100% | 0% | 0% | 100% |
| Cloud backend | 50% | 0% | 50% | 100% |
| Web application | 50% | 0% | 50% | 100% |
| Documentation | 33 1/3% | 33 1/3% | 33 1/3% | 100% |
| Demonstrations | 33 1/3% | 33 1/3% | 33 1/3% | 100% |

## 8. References

### AI tools

AI was used to guide us while designing the project architecture, to write code, and to deploy to AWS. All AI-generated code was reviewed and tested on the real hardware and the live AWS system.

- Claude Code (Anthropic), https://claude.com/claude-code: system architecture and user interface design.
- AWS MCP Server, https://docs.aws.amazon.com/aws-mcp/latest/userguide/what-is-mcp-server.html: looking up AWS documentation and checking the configuration of our AWS resources during setup.
- ChatGPT (OpenAI), https://chatgpt.com/: debugging the firmware and the BLE, Wi-Fi and MQTT connections.
- NotebookLM (Google), https://notebooklm.google.com/: generating the pitch video from our report and script.

### Web application

- amazon-cognito-identity-js 6.3.22, https://www.npmjs.com/package/amazon-cognito-identity-js: registration, login and sessions in the browser, served by jsDelivr, https://www.jsdelivr.com/package/npm/amazon-cognito-identity-js.

### Cloud backend

- AWS SDK for JavaScript v3, https://github.com/aws/aws-sdk-js-v3: used by the Lambda functions.
- AWS IoT Core, https://docs.aws.amazon.com/iot/latest/developerguide/what-is-aws-iot.html, and its SQL rules reference, https://docs.aws.amazon.com/iot/latest/developerguide/iot-sql-reference.html.
- Amazon DynamoDB, https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html.
- AWS Lambda, https://docs.aws.amazon.com/lambda/latest/dg/welcome.html.
- Amazon API Gateway HTTP APIs with JWT authorizers, https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html.
- Amazon Cognito user pools, https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools.html.
- Amazon EC2, https://docs.aws.amazon.com/ec2/, with nginx, https://nginx.org/.
- Amazon Root CA 1, https://www.amazontrust.com/repository/.

### Firmware

- Adafruit nRF52 Arduino core and Bluefruit library, https://github.com/adafruit/Adafruit_nRF52_Arduino.
- Adafruit TinyUSB, https://github.com/adafruit/Adafruit_TinyUSB_Arduino.
- Arduino Wire (I2C), https://docs.arduino.cc/language-reference/en/functions/communication/wire/.
- Sensirion SHT31 datasheet, https://sensirion.com/products/catalog/SHT31-DIS-B: measurement command, conversion and CRC.
- Arduino core for ESP32, https://github.com/espressif/arduino-esp32: BLE client, Wi-Fi, TLS and NTP time.
- PubSubClient, https://github.com/knolleary/pubsubclient: MQTT client.
- cJSON, https://github.com/DaveGamble/cJSON: command parsing on the gateway.
- Nordic UART Service, https://docs.nordicsemi.com/bundle/ncs-latest/page/nrf/libraries/bluetooth/services/nus.html.

### Testing and deployment tools

- Eclipse Paho MQTT Python client, https://github.com/eclipse-paho/paho.mqtt.python: used by the gateway simulator.
- Playwright for Python, https://playwright.dev/python/: automated browser tests of the website.
- AWS CLI, https://docs.aws.amazon.com/cli/, and uv, https://docs.astral.sh/uv/.

### Course material

- ECE 413/513 lecture notes, 11/23/2026 (Team Activity 14: AWS IoT Core, certificates, MQTT) and 11/30/2026 (Team Activity 15: DynamoDB, IoT rules, Lambda, API Gateway, EC2). The table design, IoT rule, and readings and command Lambda functions started from this material.
- ECE 413/513 project repository template, https://github.com/prismlabarizona/ECE_415-513_Project_Template.
