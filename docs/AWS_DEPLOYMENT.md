# SmartVent AWS Components

This document describes the AWS services SmartVent uses, what each one does, and how they connect. Everything runs in one Region, `us-east-2` (Ohio).

```
ESP32-S3 gateway --MQTT/TLS--> AWS IoT Core --IoT rule--> DynamoDB (SmartVentReadings)
                                    ^                            |
                                    | publish command            | query
                                    |                            v
Browser --HTTPS--> API Gateway (JWT check) --> Lambda functions <--> DynamoDB (SmartVentDevices)
   |                    ^
   |                    | ID token
   +----- login -----> Cognito user pool
   |
   +-- web pages <---- EC2 (nginx) <-- S3 deploy bucket
```

| Component | Name | Role in the system |
|---|---|---|
| AWS IoT Core | Thing `smartvent-gateway` | MQTT broker the gateway connects to |
| AWS IoT rule | `smartvent_store_readings` | Copies every status message into DynamoDB |
| DynamoDB | `SmartVentReadings`, `SmartVentDevices` | Stores readings and node registrations |
| Cognito | User pool `SmartVentUsers` | User accounts and login tokens |
| Lambda | `SmartVentDevices`, `SmartVentGetReadings`, `SmartVentSendCommand` | The API's backend logic |
| API Gateway | HTTP API `SmartVentApi` | HTTPS API for the web app, protected by Cognito login |
| EC2 and S3 | Instance `smartvent-web`, bucket `smartvent-web-deploy-377644133079` | Hosts the website |

## AWS IoT Core

AWS IoT Core is the MQTT message broker between the gateway and the cloud.

- **Thing:** `smartvent-gateway` represents the ESP32-S3 gateway. The nodes do not connect to AWS; they reach it only through the gateway.
- **Authentication:** the gateway connects over MQTT with TLS on port 8883 using an X.509 device certificate and private key (mutual TLS). There is no password. It verifies AWS with Amazon Root CA 1. The certificate, key and root CA are stored only in the gateway's `secrets.h`, which is never committed.
- **Policy:** `SmartVentGatewayPolicy` is attached to the certificate and allows only what the gateway needs:

| Action | Allowed resource |
|---|---|
| `iot:Connect` | Client ID `smartvent-gateway` only |
| `iot:Publish` | `smartvent/*/status` |
| `iot:Subscribe` | `smartvent/*/command` |
| `iot:Receive` | `smartvent/*/command` |

- **Topics:** each node has its own pair of topics, so data and commands are always tied to one node.

| Topic | Direction | Content |
|---|---|---|
| `smartvent/R1/status`, `smartvent/R2/status` | Gateway to cloud | Status JSON: temperature, humidity, mode, vent, threshold |
| `smartvent/R1/command`, `smartvent/R2/command` | Cloud to gateway | Command JSON, for example `{"node":"R1","command":"OPEN"}` |

## AWS IoT rule

The rule `smartvent_store_readings` (SQL version `2016-03-23`) runs on every status message:

```sql
SELECT temperature_c, humidity_pct, mode, vent, threshold_c,
       topic(2) AS node, timestamp() AS recorded_at
FROM 'smartvent/+/status'
```

- `topic(2)` takes the node ID from the topic (`R1` in `smartvent/R1/status`), so each record identifies its node even if the payload is wrong.
- `timestamp()` adds the time the message arrived, in milliseconds.
- The rule's DynamoDBv2 action writes each message as one item in `SmartVentReadings`, using the IAM role `SmartVentIoTRuleWriteRole`.

## DynamoDB

Both tables use on-demand capacity.

| Table | Partition key | Sort key | Index | Contents |
|---|---|---|---|---|
| `SmartVentReadings` | `node` (String) | `recorded_at` (Number, ms) | none | One item per status message: `temperature_c`, `humidity_pct`, `mode`, `vent`, `threshold_c` |
| `SmartVentDevices` | `node` (String) | none | `userId-index` on `userId` | One item per registered node: owner `userId`, display `name`, saved `threshold_c` |

- Sorting readings by `recorded_at` lets the API fetch a node's newest readings with a single query.
- Keying devices by `node` means a node can belong to only one user: registration uses a conditional write, so a second user trying to add the same node gets a `409`.
- `userId-index` lets the API list all nodes that belong to the logged-in user.

## Amazon Cognito

- **User pool `SmartVentUsers`** (`us-east-2_eot9JPYUh`): users sign in with their email address, which is verified with an emailed code. Passwords need at least 8 characters with uppercase, lowercase and a number.
- **App client `SmartVentWeb`** (`7e3hepmet3q7ten8ft4sel12i7`): a public client with no secret, for the browser. It uses SRP sign-in, so the password itself is never sent to AWS. ID tokens last 60 minutes and refresh tokens 7 days; the web app refreshes the ID token automatically.
- The pool and client IDs are not secret. They appear in `web/js/config.js`.

## AWS Lambda

Three Node.js 26.x functions (256 MB, 10 s timeout) use the AWS SDK for JavaScript v3. Each has its own IAM role with only the permissions it needs.

| Function | Routes | Permissions |
|---|---|---|
| `SmartVentDevices` | `POST /devices`, `GET /devices` | PutItem on `SmartVentDevices`, Query on `userId-index` |
| `SmartVentGetReadings` | `GET /readings/{node}` | GetItem on `SmartVentDevices`, Query on `SmartVentReadings` |
| `SmartVentSendCommand` | `POST /commands/{node}`, `PUT /devices/{node}/settings` | GetItem and UpdateItem on `SmartVentDevices`, `iot:Publish` on `smartvent/*/command` |

Rules every function follows:

- The user ID comes from the verified login token (`requestContext.authorizer.jwt.claims.sub`), never from the request body.
- Before reading or commanding a node, the function checks that the user owns it, and returns `403` otherwise.
- Node IDs, names, commands (`OPEN`, `CLOSE`, `HALF_OPEN`, `AUTO`, `PING`) and thresholds (0–50 °C) are validated, and bad input returns `400`.
- `SmartVentSendCommand` publishes each command to that node's own topic, `smartvent/{node}/command`. A new threshold is saved in `SmartVentDevices` and sent as a `SET` command. It returns `202`, meaning the command was published; the node confirms it in its next status.

## Amazon API Gateway

- **HTTP API `SmartVentApi`**, invoke URL `https://gre3e61g17.execute-api.us-east-2.amazonaws.com`, with the `$default` stage set to auto-deploy.
- **Routes:** `POST /devices`, `GET /devices`, `GET /readings/{node}`, `PUT /devices/{node}/settings` and `POST /commands/{node}`, each connected to its Lambda function.
- **JWT authorizer on all five routes:** API Gateway checks the Cognito ID token (issuer: the `SmartVentUsers` pool; audience: the `SmartVentWeb` client) before calling Lambda. A missing or invalid token gets `401` and never reaches a function.
- **CORS:** allows the website `http://16.58.139.138` (plus `localhost:5500`, `127.0.0.1:5500` and `localhost:8080` for local development), methods `GET, POST, PUT, OPTIONS`, and headers `authorization, content-type`.
- **Throttling:** 10 requests per second, burst 20.

The full API, with request and response examples, is in the [README](../README.md#api).

## Website hosting: EC2 and S3

- **EC2 instance** `smartvent-web` (`i-05c850fa38933ec9e`): Amazon Linux 2023 on a `t3.micro`, with an encrypted 8 GB disk and IMDSv2 required. nginx serves the static site with security headers. Its Elastic IP **16.58.139.138** keeps the address fixed.
- **Security group `smartvent-web`:** only port 80 (HTTP) is open. There is no SSH. The server is managed through AWS Systems Manager instead.
- **IAM role `SmartVentWebServerRole`:** allows Systems Manager access and reading the site bundle from the deploy bucket, nothing else.
- **S3 bucket `smartvent-web-deploy-377644133079`:** private, with all public access blocked. It holds the zipped `web/` folder.
- **Deployment:** `tools/deploy_web.sh` uploads a new bundle to the bucket and tells the server through Systems Manager Run Command to install it. [tools/ec2-user-data.sh](../tools/ec2-user-data.sh) set up nginx and the install script when the server was first launched.
- The site itself is served over plain HTTP. All calls to Cognito and the API use HTTPS, so passwords, tokens and commands are never sent in clear text.

## How the components work together

**A reading, from node to dashboard:**
1. The gateway publishes a node's status to `smartvent/R1/status`.
2. The IoT rule stores it in `SmartVentReadings`, with the node ID taken from the topic and the arrival time.
3. Every 3 seconds the dashboard calls `GET /readings/R1` with the user's ID token.
4. API Gateway checks the token. `SmartVentGetReadings` checks ownership and returns the newest readings.

**A command, from dashboard to node:**
1. The user presses **Open** for R1, and the browser calls `POST /commands/R1`.
2. API Gateway checks the token. `SmartVentSendCommand` checks ownership, validates the command and publishes `{"node":"R1","command":"OPEN"}` to `smartvent/R1/command`.
3. AWS IoT Core delivers it to the gateway, which forwards it over BLE only to R1.
4. R1 opens its vent and reports its new state. The dashboard shows the command as confirmed once that report arrives.

## Running costs

The EC2 server costs about $11 a month while running: about $7.50 for the `t3.micro`, $3.65 for the public IPv4 address and $0.65 for the disk. At this project's traffic, IoT Core, DynamoDB, Lambda, API Gateway and Cognito stay within the free tier or cost a few cents. The server will stay up until at least December 18.
