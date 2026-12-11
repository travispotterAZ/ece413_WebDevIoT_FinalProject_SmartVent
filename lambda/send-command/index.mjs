// SmartVentSendCommand: sends a control command or a new threshold to one node.
//
// Routes (API Gateway HTTP API, protected by a Cognito JWT authorizer):
//   POST /commands/{node}         body {"command":"OPEN"}     -> 202 {"message":"Command published",...}
//   PUT  /devices/{node}/settings body {"threshold_c":26.5}   -> 202 {"message":"Settings sent",...}
//
// Command routing: each command is published to the node's own MQTT topic,
// smartvent/{node}/command. The ESP32-S3 gateway subscribes to
// smartvent/+/command and forwards each message over BLE only to the node
// named in the topic, so a command for R1 never reaches R2.
//
// A 202 means the command was published to AWS IoT Core, not that the device
// carried it out. The dashboard waits for the device's next status report to
// confirm the new state.
//
// Environment variables:
//   DEVICES_TABLE          table keyed by "node" that records who owns each node
//   AWS_IOT_DATA_ENDPOINT  AWS IoT Core iot:Data-ATS hostname, without https://

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  IoTDataPlaneClient,
  PublishCommand,
} from "@aws-sdk/client-iot-data-plane";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const iot = new IoTDataPlaneClient({
  endpoint: `https://${process.env.AWS_IOT_DATA_ENDPOINT}`,
});
const DEVICES_TABLE = process.env.DEVICES_TABLE;

const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

// Commands a user may send through POST /commands/{node}:
//   OPEN, CLOSE, HALF_OPEN  switch the node to manual mode and set the vent
//   AUTO                    return to sensor-based (automatic) control
//   PING                    flash the node's LED three times and report status
// SET is not listed here; it is only sent by the settings route, which
// validates the threshold and saves it first.
const ALLOWED_COMMANDS = new Set(["OPEN", "CLOSE", "HALF_OPEN", "AUTO", "PING"]);

// Allowed automatic-control threshold range in degrees C.
const MIN_THRESHOLD_C = 0;
const MAX_THRESHOLD_C = 50;

// Builds an API Gateway proxy response with a JSON body.
function reply(statusCode, data) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

// Returns the Cognito user ID verified by API Gateway's JWT authorizer.
function getUserId(event) {
  return event.requestContext?.authorizer?.jwt?.claims?.sub ?? null;
}

// Parses the JSON request body, returning null if it is missing or invalid.
function parseBody(event) {
  if (!event.body) return null;
  try {
    const text = event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Returns true if the signed-in user registered this node.
async function userOwnsNode(userId, node) {
  const device = await db.send(
    new GetCommand({ TableName: DEVICES_TABLE, Key: { node } })
  );
  return device.Item?.userId === userId;
}

// Publishes a JSON message to the node's command topic. QoS 1 asks AWS IoT
// Core to deliver it at least once to the gateway's subscription.
async function publishToNode(node, message) {
  await iot.send(
    new PublishCommand({
      topic: `smartvent/${node}/command`,
      qos: 1,
      payload: Buffer.from(JSON.stringify(message)),
    })
  );
}

// POST /commands/{node}
async function sendCommand(node, event) {
  const body = parseBody(event);
  const command =
    typeof body?.command === "string" ? body.command.trim().toUpperCase() : "";
  if (!ALLOWED_COMMANDS.has(command)) {
    return reply(400, {
      error: `command must be one of ${[...ALLOWED_COMMANDS].join(", ")}`,
    });
  }

  await publishToNode(node, { node, command });
  return reply(202, { message: "Command published", node, command });
}

// PUT /devices/{node}/settings
async function updateSettings(userId, node, event) {
  const body = parseBody(event);
  const threshold = body?.threshold_c;
  if (
    typeof threshold !== "number" ||
    !Number.isFinite(threshold) ||
    threshold < MIN_THRESHOLD_C ||
    threshold > MAX_THRESHOLD_C
  ) {
    return reply(400, {
      error: `threshold_c must be a number from ${MIN_THRESHOLD_C} to ${MAX_THRESHOLD_C}`,
    });
  }
  // Store to one decimal place, matching what the dashboard input allows.
  const threshold_c = Math.round(threshold * 10) / 10;

  // Save the setting so the dashboard can show it. The condition repeats the
  // ownership check, so the update fails if the node changed hands meanwhile.
  await db.send(
    new UpdateCommand({
      TableName: DEVICES_TABLE,
      Key: { node },
      UpdateExpression: "SET threshold_c = :t",
      ConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":t": threshold_c, ":uid": userId },
    })
  );

  // Tell the node to use the new threshold for automatic control.
  await publishToNode(node, { node, command: "SET", threshold_c });
  return reply(202, { message: "Settings sent", node, threshold_c });
}

export const handler = async (event) => {
  const userId = getUserId(event);
  if (!userId) return reply(401, { error: "Not signed in" });

  const node = event.pathParameters?.node ?? "";
  if (!NODE_ID_PATTERN.test(node)) {
    return reply(400, { error: "Invalid node ID" });
  }

  try {
    // Users may only control nodes registered to their own account.
    if (!(await userOwnsNode(userId, node))) {
      return reply(403, { error: `Node ${node} is not registered to your account` });
    }

    switch (event.routeKey) {
      case "POST /commands/{node}":
        return await sendCommand(node, event);
      case "PUT /devices/{node}/settings":
        return await updateSettings(userId, node, event);
      default:
        return reply(404, { error: `Unknown route ${event.routeKey}` });
    }
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return reply(403, { error: `Node ${node} is not registered to your account` });
    }
    console.error("SmartVentSendCommand failed", err);
    return reply(500, { error: "Command could not be sent" });
  }
};
