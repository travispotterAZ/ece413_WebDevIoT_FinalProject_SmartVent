# SmartVent

ECE 413 final project, Fall 2026: *Make It Smart: Sense, Connect, Control*

SmartVent monitors temperature and humidity in two rooms and opens or closes each room's vent. Each vent runs automatically from a temperature threshold, or manually from a web dashboard.

## Status

| Part | Owner | State |
|---|---|---|
| Sensor wiring and node firmware | Partner | Done, needs update to the message format below |
| BLE link, Wi-Fi, command relay | Partner | Done, needs check with two nodes |
| AWS backend | Travis Potter | Not started or not verified |
| Web application | Travis Potter | Not started |
| EC2 deployment | Travis Potter | Not started |

## Links

| Item | Link |
|---|---|
| Web application | TODO |
| Pitch video (5 min max) | TODO |
| Demonstration video (20 min max) | TODO |

**Test account:** submitted with the D2L submission, not stored in this repository.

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
| `{"node":"R1","command":"PING"}` | Connectivity check |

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
tools/               gateway_simulator.py: stands in for the gateway and both nodes during testing
docs/                WEB_PLAN.md, AWS_DEPLOYMENT.md
README.md
```

## Setup

1. Set up AWS using [docs/AWS_DEPLOYMENT.md](docs/AWS_DEPLOYMENT.md).
2. Copy `secrets.example.h` to `secrets.h`, fill it in, and flash the gateway.
3. Flash each node with its own node ID.
4. Fill in `web/config.js` and deploy the web app.

`.gitignore` excludes `secrets.h`, certificates and keys (`*.pem`, `*.key`, `*.crt`), `.env` files and `node_modules/`.

## Team

| Member | Contribution |
|---|---|
| Travis Potter | AWS backend, web application, deployment |
| TODO: partner name | Sensors, node and gateway firmware |

## AI tool use

- Claude: project planning and drafting this README and the plan documents. TODO: add further use as it happens.

## References

TODO: link every library, API, tutorial and piece of external code used.