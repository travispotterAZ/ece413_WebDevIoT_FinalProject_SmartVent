// SmartVentGetReadings: returns recent readings for one node the user owns.
//
// Route (API Gateway HTTP API, protected by a Cognito JWT authorizer):
//   GET /readings/{node}?limit=20  -> 200 {"node","readings":[...]}, newest first
//
// Readings are written to READINGS_TABLE by the AWS IoT rule
// smartvent_store_readings, one item per status message from the gateway.
// The first reading is the node's latest reported state, which the dashboard
// shows instead of assuming a command worked.
//
// Environment variables:
//   DEVICES_TABLE   table keyed by "node" that records which user owns each node
//   READINGS_TABLE  table keyed by "node" + "recorded_at" (ms since epoch)

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const DEVICES_TABLE = process.env.DEVICES_TABLE;
const READINGS_TABLE = process.env.READINGS_TABLE;

const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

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

// Reads ?limit= and keeps it between 1 and MAX_LIMIT. Returns null if invalid.
function parseLimit(event) {
  const raw = event.queryStringParameters?.limit;
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) return null;
  return n;
}

export const handler = async (event) => {
  const userId = getUserId(event);
  if (!userId) return reply(401, { error: "Not signed in" });

  const node = event.pathParameters?.node ?? "";
  if (!NODE_ID_PATTERN.test(node)) {
    return reply(400, { error: "Invalid node ID" });
  }

  const limit = parseLimit(event);
  if (limit === null) {
    return reply(400, { error: `limit must be a whole number from 1 to ${MAX_LIMIT}` });
  }

  try {
    // Ownership check: only the account that registered the node may read it.
    // An unregistered node gets the same 403 so the response does not reveal
    // whether some other account owns it.
    const device = await db.send(
      new GetCommand({ TableName: DEVICES_TABLE, Key: { node } })
    );
    if (!device.Item || device.Item.userId !== userId) {
      return reply(403, { error: `Node ${node} is not registered to your account` });
    }

    // Newest readings first (descending sort key).
    const result = await db.send(
      new QueryCommand({
        TableName: READINGS_TABLE,
        KeyConditionExpression: "#node = :node",
        ExpressionAttributeNames: { "#node": "node" }, // "node" is a reserved word
        ExpressionAttributeValues: { ":node": node },
        ScanIndexForward: false,
        Limit: limit,
      })
    );

    return reply(200, {
      node,
      name: device.Item.name,
      // The threshold the user last saved. The device reports the threshold it
      // is actually using in each reading's threshold_c.
      threshold_c: device.Item.threshold_c,
      readings: result.Items ?? [],
    });
  } catch (err) {
    console.error("SmartVentGetReadings failed", err);
    return reply(500, { error: "Internal error" });
  }
};
