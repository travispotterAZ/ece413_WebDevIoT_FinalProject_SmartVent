# SmartVent AWS Deployment

Use one Region for everything: `us-east-2` (Ohio). The account is limited to this Region, so use it wherever the lecture says `us-west-2`. Replace `REGION` and `ACCOUNT_ID` below. Console labels may differ slightly.

## 1. IoT Core

1. Create Thing `smartvent-gateway` with an auto-generated certificate.
2. Attach this policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {"Effect":"Allow","Action":"iot:Connect","Resource":"arn:aws:iot:REGION:ACCOUNT_ID:client/smartvent-gateway"},
    {"Effect":"Allow","Action":"iot:Publish","Resource":"arn:aws:iot:REGION:ACCOUNT_ID:topic/smartvent/*/status"},
    {"Effect":"Allow","Action":"iot:Subscribe","Resource":"arn:aws:iot:REGION:ACCOUNT_ID:topicfilter/smartvent/*/command"},
    {"Effect":"Allow","Action":"iot:Receive","Resource":"arn:aws:iot:REGION:ACCOUNT_ID:topic/smartvent/*/command"}
  ]
}
```

3. Download the certificate, private key and Amazon Root CA 1. Never commit them.
4. Copy the `iot:Data-ATS` endpoint from Domain configurations.
5. The gateway's MQTT client ID must be `smartvent-gateway`. It subscribes to `smartvent/+/command`.

## 2. DynamoDB

| Table | Partition key | Sort key | Index |
|---|---|---|---|
| `SmartVentReadings` | `node` (String) | `recorded_at` (Number) | none |
| `SmartVentDevices` | `node` (String) | none | `userId-index`, partition key `userId` (String) |

Keying devices by `node` lets a conditional write stop two users registering the same node.

## 3. IoT rule

Name `smartvent_store_readings`, SQL version `2016-03-23`:

```sql
SELECT temperature_c, humidity_pct, mode, vent, threshold_c,
       topic(2) AS node, timestamp() AS recorded_at
FROM 'smartvent/+/status'
```

Action: DynamoDBv2 into `SmartVentReadings`, with a new role `SmartVentIoTRuleWriteRole`.

Test by publishing a sample status to `smartvent/R1/status` in the MQTT test client.

## 4. Cognito

1. Create a user pool with email sign-in and email verification.
2. Create an app client for a single-page app, with **no client secret** and SRP sign-in enabled.
3. Record the user pool ID and app client ID. Built: pool `SmartVentUsers` (`us-east-2_eot9JPYUh`), app client `SmartVentWeb` (`7e3hepmet3q7ten8ft4sel12i7`). These IDs are not secret; the web app needs them in `config.js`.

## 5. Lambda (Node.js 26.x)

| Function | Routes | Permissions | Environment variables |
|---|---|---|---|
| `SmartVentDevices` | `POST /devices`, `GET /devices` | PutItem on devices table, Query on its index | `DEVICES_TABLE` |
| `SmartVentGetReadings` | `GET /readings/{node}` | GetItem on devices, Query on readings | `DEVICES_TABLE`, `READINGS_TABLE` |
| `SmartVentSendCommand` | `POST /commands/{node}`, `PUT /devices/{node}/settings` | GetItem and UpdateItem on devices, `iot:Publish` on `topic/smartvent/*/command` | `DEVICES_TABLE`, `AWS_IOT_DATA_ENDPOINT` |

Every function must:

- Take the user ID from `event.requestContext.authorizer.jwt.claims.sub`, never from the request body.
- Check that the user owns the node before reading or commanding it.
- Validate node ID, command and threshold.
- Use expression attribute names for `node` in DynamoDB expressions.

The lecture's Program Codes 8 and 10 are a starting point, but they need the ownership check and per-node topics.

## 6. API Gateway

1. Create HTTP API `SmartVentApi` and the five routes above.
2. Create a JWT authorizer:
   - Issuer: `https://cognito-idp.REGION.amazonaws.com/USER_POOL_ID`
   - Audience: the app client ID
3. Attach the authorizer to **all five routes**.
4. Configure CORS:
   - Origin: `http://ELASTIC_IP` (add once EC2 exists). Local testing origins already allowed: `http://localhost:5500`, `http://127.0.0.1:5500`, `http://localhost:8080`
   - Methods: `GET, POST, PUT, OPTIONS`
   - Headers: `authorization, content-type`
5. Confirm auto-deploy on the `$default` stage. Built: `SmartVentApi`, invoke URL `https://gre3e61g17.execute-api.us-east-2.amazonaws.com`, throttled to 10 requests/s (burst 20).

## 7. EC2

1. Launch an Ubuntu Server instance with a key pair.
2. Security group: port 22 from your IP only, port 80 from anywhere.
3. Allocate and associate an Elastic IP. Check the cost.
4. Install nginx:

```bash
ssh -i key.pem ubuntu@ELASTIC_IP
sudo apt update && sudo apt install -y nginx
```

5. Copy the site from your computer:

```bash
scp -i key.pem -r web/* ubuntu@ELASTIC_IP:/tmp/web/
ssh -i key.pem ubuntu@ELASTIC_IP "sudo cp -r /tmp/web/* /var/www/html/"
```

Run `ssh -i key.pem ubuntu@ELASTIC_IP "mkdir -p /tmp/web"` before the first copy.

6. Open `http://ELASTIC_IP`. Test registration and login early, since the page is served over plain HTTP.

## 8. After deployment

- Keep the server running through at least **December 18**.
- Afterward, stop or delete what you no longer need and release the Elastic IP to avoid charges.

## Verify

- [x] Test status messages appear in DynamoDB
- [x] API returns `401` without a token
- [x] API returns `403` for another user's node
- [x] A command appears in the MQTT test client on the right node's topic
- [ ] Website loads from another network