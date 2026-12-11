// SmartVentDevices: registers sensor nodes to a user and lists a user's nodes.
//
// Routes (API Gateway HTTP API, protected by a Cognito JWT authorizer):
//   POST /devices   body {"node":"R1","name":"Bedroom"}  -> 201 {"node","name","threshold_c"}
//   GET  /devices                                        -> 200 {"devices":[...]}
//
// Environment variables:
//   DEVICES_TABLE  DynamoDB table keyed by "node", with a GSI "userId-index" on "userId"

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const DEVICES_TABLE = process.env.DEVICES_TABLE;

// Threshold a new node starts with until the user changes it (degrees C).
// Must match the firmware's starting value (thresholdC in node.ino), since
// this saved value is not sent to the node when it is added.
const DEFAULT_THRESHOLD_C = 25.0;

// Node IDs become part of MQTT topics (smartvent/{node}/command), so only
// letters, digits, "-" and "_" are allowed. This rules out the MQTT wildcards
// "+" and "#" and the topic separator "/".
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_NAME_LENGTH = 40;

// Builds an API Gateway proxy response with a JSON body.
function reply(statusCode, data) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

// Returns the Cognito user ID ("sub" claim) that API Gateway's JWT authorizer
// verified. It is never taken from the request body, so a client cannot claim
// to be another user.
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

// POST /devices: claims a node for the signed-in user.
async function addDevice(userId, event) {
  const body = parseBody(event);
  if (!body) return reply(400, { error: "Request body must be JSON" });

  const node = typeof body.node === "string" ? body.node.trim() : "";
  if (!NODE_ID_PATTERN.test(node)) {
    return reply(400, {
      error: "node must be 1-32 letters, digits, '-' or '_' (for example R1)",
    });
  }

  // The display name is optional; default to the node ID.
  const name =
    typeof body.name === "string" && body.name.trim() !== ""
      ? body.name.trim()
      : node;
  if (name.length > MAX_NAME_LENGTH) {
    return reply(400, { error: `name must be at most ${MAX_NAME_LENGTH} characters` });
  }

  const item = {
    node,
    userId,
    name,
    threshold_c: DEFAULT_THRESHOLD_C,
    created_at: Date.now(),
  };

  try {
    // The table is keyed by node, so this conditional write fails if anyone,
    // including this user, has already registered the node. That keeps each
    // node owned by exactly one account.
    await db.send(
      new PutCommand({
        TableName: DEVICES_TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(#node)",
        ExpressionAttributeNames: { "#node": "node" }, // "node" is a DynamoDB reserved word
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return reply(409, { error: `Node ${node} is already registered` });
    }
    throw err;
  }

  return reply(201, { node, name, threshold_c: item.threshold_c });
}

// GET /devices: lists the nodes registered to the signed-in user.
async function listDevices(userId) {
  const result = await db.send(
    new QueryCommand({
      TableName: DEVICES_TABLE,
      IndexName: "userId-index",
      KeyConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    })
  );

  const devices = (result.Items ?? [])
    .map(({ node, name, threshold_c }) => ({ node, name, threshold_c }))
    .sort((a, b) => a.node.localeCompare(b.node));

  return reply(200, { devices });
}

export const handler = async (event) => {
  const userId = getUserId(event);
  // The authorizer should already have rejected unauthenticated requests;
  // this is a second check in case the route was deployed without it.
  if (!userId) return reply(401, { error: "Not signed in" });

  try {
    switch (event.routeKey) {
      case "POST /devices":
        return await addDevice(userId, event);
      case "GET /devices":
        return await listDevices(userId);
      default:
        return reply(404, { error: `Unknown route ${event.routeKey}` });
    }
  } catch (err) {
    console.error("SmartVentDevices failed", err);
    return reply(500, { error: "Internal error" });
  }
};
