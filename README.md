# SmartVent

ECE 413 final project, Fall 2026: *Make It Smart: Sense, Connect, Control*

SmartVent monitors temperature and humidity in two rooms and opens or closes each room's vent. Each vent runs automatically from a temperature threshold, or manually from a web dashboard.

## Status

| Part | Owner | State |
|---|---|---|
| Sensor wiring and node firmware | Josh Dokken | Done, needs update to the message format below |
| BLE link, Wi-Fi, command relay | Josh Dokken | Works with R1 (see below), R2 not yet tested |
| AWS backend | Andrew Kostick | Done: IoT Core, IoT rule, DynamoDB, Lambda |
| API Gateway and Cognito login | Travis Potter | Done |
| Web application | Travis Potter | Done, except the firmware libraries on the References page (TODO) |
| EC2 deployment | Travis Potter | Done: http://16.58.139.138/ |

## Links

| Item | Link |
|---|---|
| Web application | http://16.58.139.138/ |
| Pitch video (5 min max) | TODO |
| Demonstration video (20 min max) | TODO |

**Test account:** submitted with the D2L submission, not stored in this repository.

## Hardware connectivity

Tested 2026-12-08 using the AWS IoT console (us-east-2): **MQTT client connectivity** to check the connection, **MQTT test client** to send commands.

| Check | Result |
|---|---|
| Gateway connects to AWS IoT as `smartvent-gateway` | Pass |
| Gateway subscribes to `smartvent/+/command` | Pass (QoS 0, no persistent session) |
| Power loss detected (`MQTT_KEEP_ALIVE_TIMEOUT`, about 22 s with 15 s keep-alive) | Pass |
| Gateway reconnects as soon as power returns | Pass |
| Status messages arrive on `smartvent/+/status` | Pass |
| R1 `OPEN` turns the LED on | Pass |
| R1 `CLOSE` turns the LED off | Pass |
| R1 `HALF_OPEN` dims the LED | Pass |
| Payload missing node, command or threshold fields is rejected by the gateway | Pass |
| R1 `PING` | LED flashes three times, then status is reported (firmware updated 12/8, not yet retested) |
| R1 `AUTO` and `SET` (threshold change) | Not tested |
| R2 commands reach only R2 | Not tested |

To check the connection yourself: AWS IoT, then **Manage**, then **MQTT client connectivity**, and search for client ID `smartvent-gateway`. Unplugging the gateway shows **Disconnected** after about 22 seconds.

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

## Hardware

- 2 nRF52840 sensor nodes
- 1 ESP32-S3 gateway
- 2 SHT31 temperature and humidity sensors, one on each node
- Vent output on each node: an LED that shows the vent state (off = closed, dimmed with PWM = half open, full brightness = open)
- Breadboard, jumper wires, resistors, USB data cables, power supplies

## Message format

Final. The AWS IoT policy and rule depend on these exact names, so change both sides together if anything changes.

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
| `{"node":"R1","command":"PING"}` | Flash the node's LED three times and report status (find the node / connectivity check); mode and vent unchanged |

Automatic rule: open when temperature is above the threshold, close when it is more than 0.5 °C below it, otherwise hold.

## API

Every route requires the header `Authorization: Bearer <Cognito ID token>`.

| Route | Request | Success response |
|---|---|---|
| `POST /devices` | `{"node":"R1","name":"Bedroom"}` | `201 {"node":"R1","name":"Bedroom"}` |
| `GET /devices` | none | `200 {"devices":[{"node":"R1","name":"Bedroom","threshold_c":27.0}]}` |
| `GET /readings/{node}` | none | `200 {"node":"R1","readings":[...]}`, newest first, up to 20 |
| `PUT /devices/{node}/settings` | `{"threshold_c":26.5}` | `202 {"message":"Settings sent"}` |
| `POST /commands/{node}` | `{"command":"OPEN"}` | `202 {"message":"Command published"}` |

Each reading has `node`, `recorded_at` (ms), `temperature_c`, `humidity_pct`, `mode`, `vent` and `threshold_c`.

Errors return `{"error":"..."}` with `400` (bad input), `403` (not your node), `409` (node already registered) or `500`. API Gateway returns `401` for a missing or invalid token.

A `202` means the command was published, not carried out. The dashboard shows the state the device reports.

## Repository layout

```
firmware/node/       nRF52840 sketch
firmware/gateway/    ESP32-S3 sketch and secrets.example.h
lambda/              Lambda functions: devices/, get-readings/, send-command/ (one index.mjs each)
web/                 HTML, CSS, JavaScript
tools/               gateway_simulator.py (stands in for the gateway and nodes), deploy_web.sh and
                     ec2-user-data.sh (EC2 web server setup and deployment)
docs/                WEB_PLAN.md, AWS_DEPLOYMENT.md
README.md
```

## Setup

1. Set up AWS using [docs/AWS_DEPLOYMENT.md](docs/AWS_DEPLOYMENT.md).
2. Copy `secrets.example.h` to `secrets.h`, fill it in, and flash the gateway.
3. Flash each node with its own node ID.
4. Fill in `web/js/config.js` and deploy the web app with `bash tools/deploy_web.sh`.

`.gitignore` excludes `secrets.h`, certificates and keys (`*.pem`, `*.key`, `*.crt`), `.env` files and `node_modules/`.

## Team

| Member | Contribution |
|---|---|
| Travis Potter | Web application, API Gateway and Cognito login, gateway simulator and testing, EC2 deployment |
| Josh Dokken | Sensors, node and gateway firmware |
| Andrew Kostick | AWS backend: IoT Core, IoT rule, DynamoDB, Lambda |

## AI tool use

AI was used to guide us while designing the project architecture, to write code, and to deploy to AWS. All AI-generated code was reviewed and tested on the real hardware and the live AWS system.

- [Claude Code](https://claude.com/claude-code) (Anthropic, Claude Opus 5.5): architecture planning; the Lambda functions, web app and gateway simulator; node firmware changes (Ping LED flash, command logging); automated tests; documentation drafts.
- [ChatGPT](https://chatgpt.com/) (OpenAI): design guidance and help writing code.
- [AWS MCP Server](https://docs.aws.amazon.com/aws-mcp/latest/userguide/what-is-mcp-server.html): let Claude Code create, configure and check the AWS resources (IoT Core, DynamoDB, Lambda, API Gateway, Cognito, EC2).

## References

TODO: link every library, API, tutorial and piece of external code used.