# SmartVent

ECE 413 final project, Fall 2026: *Make It Smart: Sense, Connect, Control*

SmartVent monitors temperature and humidity in two rooms and opens or closes each room's vent. Each vent runs automatically from a temperature threshold, or manually from a web dashboard.

## Links

| Item | Link |
|---|---|
| Web application | http://16.58.139.138/ |
| Project report (PDF) | [docs/SmartVent_Report.pdf](docs/SmartVent_Report.pdf) |
| Pitch video (5 min max) | https://youtu.be/Pt_3q3Rfa_g |
| Demonstration video (20 min max) | https://youtu.be/4JPZ3U1D4T0 |

### Login for grading

Log in at http://16.58.139.138/login.html with:

- Email: `travispotter@arizona.edu`
- Password: `Ece413Final`

This account has both nodes (R1 and R2) registered, with recent readings.

## Architecture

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

**Sensor data to the dashboard:**
1. Each node reads its SHT31 and sends a status packet over BLE.
2. The gateway turns the packet into JSON and publishes it to the node's own topic, for example `smartvent/R1/status`.
3. An AWS IoT rule stores each status message in DynamoDB.
4. The dashboard polls API Gateway every 3 seconds. A Lambda function checks that the user owns the node and returns its readings.

**A command to the correct node:**
1. The user presses a button on the dashboard.
2. API Gateway checks the user's Cognito login.
3. Lambda checks that the user owns the node, validates the command and publishes it to that node's topic, for example `smartvent/R1/command`.
4. The gateway forwards the command over BLE only to the node named in the topic.
5. The node acts and reports its new state, and the dashboard shows the command as confirmed.

## Hardware

- 2 nRF52840 sensor nodes
- 1 ESP32-S3 gateway
- 2 SHT31 temperature and humidity sensors, one on each node
- Vent output on each node: an LED that shows the vent state (off = closed, dimmed with PWM = half open, full brightness = open)
- 2 x 1 kΩ resistors, one in series with each LED
- Breadboard, jumper wires, USB data cables, power supplies

Wiring for each node:

| Connection | nRF52840 pin | Notes |
|---|---|---|
| SHT31 VIN | Switched VCC (enabled by P0.13) | The firmware turns sensor power on at startup |
| SHT31 GND | GND | |
| SHT31 SDA | P0.06 (pad 006) | I2C data, sensor address 0x44 |
| SHT31 SCL | P0.08 (pad 008) | I2C clock |
| Vent LED anode | Pad 017 through a 1 kΩ resistor | PWM output: off, 25% or full brightness |
| Vent LED cathode | GND | |

The ESP32-S3 gateway needs no external parts. It is powered over USB and uses its built-in BLE and Wi-Fi.

## Automatic and manual control

- **Automatic mode:** the vent opens when the temperature is above the threshold and closes when it is more than 0.5 °C below it. In between, the vent stays as it is.
- **Threshold:** changing the threshold on the dashboard sends a `SET` command to the node. The new threshold is the temperature at which the vent opens. The default is 25 °C.
- **Manual mode:** `OPEN`, `CLOSE` or `HALF_OPEN` overrides the automatic rule. `AUTO` returns the node to automatic control.

## Message format

The AWS IoT policy and rule depend on these exact names, so change both sides together if anything changes.

| Item | Value |
|---|---|
| Node IDs | `R1`, `R2` (each node includes its ID in the data it sends over BLE) |
| Gateway MQTT client ID | `smartvent-gateway` (any other ID is refused by AWS IoT) |
| Gateway publishes to | `smartvent/R1/status`, `smartvent/R2/status` (one topic per node) |
| Gateway subscribes to | `smartvent/+/command`, then forwards each command over BLE to the node named in the topic |
| Status interval | At least every 5 seconds per node. The dashboard marks a node offline after 30 seconds without a status. |

Status (device to cloud), JSON:

```json
{"node":"R1","temperature_c":28.2,"humidity_pct":44.1,"mode":"AUTO","vent":"OPEN","threshold_c":27.0}
```

| Field | Values |
|---|---|
| `mode` | `AUTO` or `MANUAL` |
| `vent` | `OPEN`, `HALF_OPEN` or `CLOSED` |
| `temperature_c`, `humidity_pct`, `threshold_c` | Numbers, not strings |

The cloud takes the node ID from the topic, not from the payload.

Commands (cloud to device):

| Message | Effect |
|---|---|
| `{"node":"R1","command":"OPEN"}` | Manual mode, vent open |
| `{"node":"R1","command":"CLOSE"}` | Manual mode, vent closed |
| `{"node":"R1","command":"HALF_OPEN"}` | Manual mode, vent half open (LED dimmed) |
| `{"node":"R1","command":"AUTO"}` | Return to automatic control |
| `{"node":"R1","command":"SET","threshold_c":26.5}` | Change the automatic threshold |
| `{"node":"R1","command":"PING"}` | Flash the node's LED three times and report status; mode and vent unchanged |

## API

Base URL: `https://gre3e61g17.execute-api.us-east-2.amazonaws.com`. Every route requires the header `Authorization: Bearer <Cognito ID token>`.

| Route | Request | Success response |
|---|---|---|
| `POST /devices` | `{"node":"R1","name":"Bedroom"}` | `201 {"node":"R1","name":"Bedroom"}` |
| `GET /devices` | none | `200 {"devices":[{"node":"R1","name":"Bedroom","threshold_c":27.0}]}` |
| `GET /readings/{node}?limit=20` | none (`limit` 1–100, default 20) | `200 {"node":"R1","readings":[...]}`, newest first |
| `PUT /devices/{node}/settings` | `{"threshold_c":26.5}` (0–50) | `202 {"message":"Settings sent"}` |
| `POST /commands/{node}` | `{"command":"OPEN"}` | `202 {"message":"Command published"}` |

Each reading has `node`, `recorded_at` (ms), `temperature_c`, `humidity_pct`, `mode`, `vent` and `threshold_c`.

Errors return `{"error":"..."}` with `400` (bad input), `403` (not your node), `409` (node already registered) or `500`. API Gateway returns `401` for a missing or invalid token.

A `202` means the command was published, not carried out. The dashboard shows the state the device reports.

## Hardware tests

Tested with both nodes, the gateway and the AWS IoT console (us-east-2).

| Check | Result |
|---|---|
| Gateway connects to AWS IoT as `smartvent-gateway` and subscribes to `smartvent/+/command` | Pass |
| Status messages from R1 and R2 arrive on their own topics | Pass |
| `OPEN`, `CLOSE` and `HALF_OPEN` change the LED (full, off, dimmed) | Pass |
| `AUTO` returns the node to automatic control | Pass |
| `SET` changes the threshold at which the vent opens | Pass |
| `PING` flashes the LED three times and reports status | Pass |
| A command for R2 changes only R2, and one for R1 only R1 | Pass |
| A payload missing the node, command or threshold is rejected by the gateway | Pass |
| Power loss is detected (about 22 s with a 15 s keep-alive) and the gateway reconnects when power returns | Pass |

To check the connection yourself, open AWS IoT, then **Manage**, then **MQTT client connectivity**, and search for client ID `smartvent-gateway`.

## Repository layout

```
firmware/node/       nRF52840 sketch
firmware/gateway/    ESP32-S3 sketch and secrets.example.h
lambda/              Lambda functions: devices/, get-readings/, send-command/
web/                 HTML, CSS, JavaScript
tools/               gateway simulator, EC2 deployment scripts, report builder
docs/                project report (PDF and source), AWS components, web app plan, file descriptions
```

See [docs/FILE_DESCRIPTIONS.md](docs/FILE_DESCRIPTIONS.md) for what each file does.

## Setup

1. Create the AWS components described in [docs/AWS_DEPLOYMENT.md](docs/AWS_DEPLOYMENT.md).
2. Copy `firmware/gateway/secrets.example.h` to `secrets.h`, fill it in, and flash the gateway.
3. Flash each node with its own node ID (`R1` or `R2`).
4. Fill in `web/js/config.js` and deploy the web app from Git Bash with `bash tools/deploy_web.sh`.

`.gitignore` excludes `secrets.h`, certificates and keys (`*.pem`, `*.key`, `*.crt`), `.env` files and `node_modules/`.

## Team contributions

| Member | Main work |
|---|---|
| Travis Potter | Web application front end, API Gateway and Cognito login, gateway simulator and testing, EC2 deployment |
| Josh Dokken | Hardware, node firmware and gateway firmware |
| Andrew Kostick | Cloud backend: IoT Core, IoT rule, DynamoDB, Lambda |

| Component | Travis Potter | Josh Dokken | Andrew Kostick | Total |
|---|---|---|---|---|
| Hardware | 0% | 100% | 0% | 100% |
| Firmware | 0% | 100% | 0% | 100% |
| Cloud backend | 50% | 0% | 50% | 100% |
| Web application | 75% | 0% | 25% | 100% |
| Documentation | 33⅓% | 33⅓% | 33⅓% | 100% |
| Demonstrations | 33⅓% | 33⅓% | 33⅓% | 100% |

## Lessons learned

- A command being sent is not the same as a command being carried out, so the dashboard shows only the state the device reports, and an API `202` only means the command was published.
- Giving each node its own MQTT topic made command routing simple and safe, because the gateway only has to read the topic to know which node a command is for.
- Access rules have to be enforced in the backend, not just in the web page, so every Lambda function checks that the logged-in user owns the node before reading or changing it.
- Agreeing on the message format early saved time, because the firmware, IoT rule, IoT policy, Lambda functions and dashboard all depend on the same field and topic names.
- A gateway simulator let the cloud and web application be built and tested before the hardware was ready, and made it easy to test failure cases such as a node that never confirms a command.
- Secrets must be kept out of the repository from the start, because git keeps a file in its history even after it is deleted.

## Challenges

- The gateway's TLS connection to AWS IoT Core needs the correct time to check certificates, and the ESP32-S3 starts with no clock, so the gateway now waits for network (NTP) time before connecting.
- BLE packets are limited to 20 bytes by default, so the node sends its status as a compact 16-byte binary packet and the gateway splits longer commands into 20-byte writes.
- Scanning for a missing node blocked the MQTT connection, so BLE scanning and command relaying were moved to a separate FreeRTOS task that runs alongside the cloud connection.
- Writing the LED brightness on every loop restarted the nRF52840's hardware PWM and made the LED flicker during `PING`, so the firmware now writes the LED only when the flash step changes.
- AWS IoT allows only one connection per client ID, so the simulator and the real gateway kept disconnecting each other until we made sure only one ran at a time.

## AI tool use

AI was used to guide us while designing the project architecture, to write code, and to deploy to AWS. All AI-generated code was reviewed and tested on the real hardware and the live AWS system.

- [Claude Code](https://claude.com/claude-code) (Anthropic): system architecture and user interface design.
- [AWS MCP Server](https://docs.aws.amazon.com/aws-mcp/latest/userguide/what-is-mcp-server.html): looking up AWS documentation and checking the configuration of our AWS resources during setup.
- [ChatGPT](https://chatgpt.com/) (OpenAI): debugging the firmware and the BLE, Wi-Fi and MQTT connections.
- [NotebookLM](https://notebooklm.google.com/) (Google): generating the pitch video from our report and script.

## References

**Web application**
- [amazon-cognito-identity-js](https://www.npmjs.com/package/amazon-cognito-identity-js) 6.3.22: registration, login and sessions in the browser, served by [jsDelivr](https://www.jsdelivr.com/package/npm/amazon-cognito-identity-js).

**Cloud backend**
- [AWS SDK for JavaScript v3](https://github.com/aws/aws-sdk-js-v3) (`@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-iot-data-plane`): used by the Lambda functions.
- [AWS IoT Core](https://docs.aws.amazon.com/iot/latest/developerguide/what-is-aws-iot.html) and its [SQL rules reference](https://docs.aws.amazon.com/iot/latest/developerguide/iot-sql-reference.html)
- [Amazon DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html)
- [AWS Lambda](https://docs.aws.amazon.com/lambda/latest/dg/welcome.html)
- [Amazon API Gateway HTTP APIs with JWT authorizers](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html)
- [Amazon Cognito user pools](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools.html)
- [Amazon EC2](https://docs.aws.amazon.com/ec2/) with [nginx](https://nginx.org/): hosts the website.
- [Amazon Root CA 1](https://www.amazontrust.com/repository/): lets the gateway verify AWS IoT Core.

**Firmware**
- [Adafruit nRF52 Arduino core](https://github.com/adafruit/Adafruit_nRF52_Arduino) and its Bluefruit library (`BLEUart`)
- [Adafruit TinyUSB](https://github.com/adafruit/Adafruit_TinyUSB_Arduino)
- [Arduino Wire (I²C)](https://docs.arduino.cc/language-reference/en/functions/communication/wire/)
- [Sensirion SHT31 datasheet](https://sensirion.com/products/catalog/SHT31-DIS-B): measurement command, conversion and CRC.
- [Arduino core for ESP32](https://github.com/espressif/arduino-esp32): BLE client, Wi-Fi, `WiFiClientSecure`, NTP time.
- [PubSubClient](https://github.com/knolleary/pubsubclient): MQTT client.
- [cJSON](https://github.com/DaveGamble/cJSON): command parsing on the gateway.
- [Nordic UART Service](https://docs.nordicsemi.com/bundle/ncs-latest/page/nrf/libraries/bluetooth/services/nus.html): BLE service shared by the nodes and gateway.

**Testing and deployment tools**
- [Eclipse Paho MQTT Python client](https://github.com/eclipse-paho/paho.mqtt.python): used by `tools/gateway_simulator.py`.
- [Playwright for Python](https://playwright.dev/python/): automated browser tests of the website.
- [AWS CLI](https://docs.aws.amazon.com/cli/) and [uv](https://docs.astral.sh/uv/)

**Course material**
- ECE 413/513 lecture notes, 11/23/2026 (Team Activity 14: AWS IoT Core, certificates, MQTT) and 11/30/2026 (Team Activity 15: DynamoDB, IoT rules, Lambda, API Gateway, EC2). The table design, IoT rule, and readings and command Lambda functions started from this material.
- [ECE 413/513 project repository template](https://github.com/prismlabarizona/ECE_415-513_Project_Template)
