// SmartVent ESP32-S3 gateway.
//
// Links the two nRF52840 nodes (R1, R2) to AWS IoT Core:
//   - Node to cloud: each node sends a binary status packet over BLE. The
//     gateway converts it to JSON and publishes it to that node's own topic,
//     smartvent/<node>/status, over MQTT/TLS.
//   - Cloud to node: the gateway subscribes to smartvent/+/command. Each
//     command is checked and forwarded over BLE only to the node named in
//     the topic, so a command for R1 never reaches R2.
//
// BLE runs in its own FreeRTOS task (bleWorker) and the cloud connection in
// loop(), so a missing node never stalls MQTT. Wi-Fi, MQTT and BLE all
// reconnect automatically after a drop.

#include <Arduino.h>
#include <BLEDevice.h>
#include <BLEScan.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <cJSON.h>
#include <math.h>
#include <time.h>
#include "secrets.h"

// Nordic UART Service (NUS) UUIDs advertised by each node.
// RX: the gateway writes commands to it. TX: the node notifies status on it.
const BLEUUID SERVICE_UUID("6E400001-B5A3-F393-E0A9-E50E24DCCA9E");
const BLEUUID RX_UUID("6E400002-B5A3-F393-E0A9-E50E24DCCA9E");
const BLEUUID TX_UUID("6E400003-B5A3-F393-E0A9-E50E24DCCA9E");

// Index 0 is R1 and index 1 is R2 in every array below. A node's BLE
// advertised name must match its ID.
const char *const IDS[] = {"R1", "R2"};
const char *const ROOM_STATUS_TOPICS[] = {
  "smartvent/R1/status",
  "smartvent/R2/status"
};
const char *const COMMAND[] = {
  "smartvent/R1/command",
  "smartvent/R2/command"
};

// BLE connection state for one node.
struct Room {
  BLEClient *client = nullptr;              // BLE connection to the node
  BLERemoteCharacteristic *rx = nullptr;    // node's command characteristic; null when not linked
  QueueHandle_t latest;                     // holds only the newest Reading (length-1 queue)
};

// One decoded status packet from a node.
struct Reading {
  float temperature, humidity, threshold;   // degrees C, %, degrees C
  uint8_t manual, vent;                     // manual: 0 = AUTO, 1 = MANUAL; vent: 0 CLOSED, 1 OPEN, 2 HALF_OPEN
  uint32_t received;                        // millis() when it arrived, to drop stale readings
};

// One command waiting to be relayed over BLE.
struct Command {
  int room;                                 // index into rooms[] / IDS[]
  char line[48];                            // text sent to the node, e.g. "R1 SET 26.5\n"
  uint32_t received;                        // millis() when it arrived, to drop expired commands
};

Room rooms[2];
QueueHandle_t commands;                     // MQTT callback -> BLE task
WiFiClientSecure tls;                       // TLS socket using the device certificate
PubSubClient mqtt(tls);                     // MQTT client over that TLS socket
uint32_t lastWifiAttempt, lastMqttAttempt;  // millis() of the last reconnect attempts
bool hadWifi = false;                       // true while Wi-Fi is up, to detect connect/disconnect

// Each nRF sends one 16-byte status packet. The BLE callback copies
// the latest reading into that room's queue for the main loop.
// Packet layout: byte 0 version (1), byte 1 room digit ('1' or '2'),
// byte 2 mode, byte 3 vent, bytes 4-15 three little-endian floats
// (temperature, humidity, threshold).
void onStatus(int room, uint8_t *data, size_t length) {
  // Drop anything malformed, or a packet claiming to be from a different room.
  if (length != 16 || data[0] != 1 || data[1] != IDS[room][1] ||
      data[2] > 1 || data[3] > 2) return;

  Reading r;
  r.manual = data[2];
  r.vent = data[3];
  memcpy(&r.temperature, data + 4, 4);
  memcpy(&r.humidity, data + 8, 4);
  memcpy(&r.threshold, data + 12, 4);

  if (!isfinite(r.temperature) || !isfinite(r.humidity) ||
      !isfinite(r.threshold)) return;

  r.received = millis();
  xQueueOverwrite(rooms[room].latest, &r);  // keep only the newest reading
}

// True when room i is connected over BLE and its command characteristic is ready.
bool linked(int i) {
  return rooms[i].client && rooms[i].client->isConnected() && rooms[i].rx;
}

// Connects to a node found in a scan, checks that it offers the NUS TX
// (notify) and RX (write) characteristics, and subscribes to its status
// notifications. On any failure the node stays unlinked and is retried on
// the next scan.
void connectRoom(int i, BLEAdvertisedDevice &device) {
  Room &room = rooms[i];
  room.rx = nullptr;

  if (!room.client) room.client = BLEDevice::createClient();
  if (!room.client ||
      !room.client->connect(device.getAddress(), device.getAddressType(), 3500)) {
    return;
  }

  BLERemoteService *service = room.client->getService(SERVICE_UUID);
  auto *tx = service ? service->getCharacteristic(TX_UUID) : nullptr;
  auto *rx = service ? service->getCharacteristic(RX_UUID) : nullptr;

  if (!tx || !tx->canNotify() || !rx ||
      !(rx->canWrite() || rx->canWriteNoResponse())) {
    room.client->disconnect();
    return;
  }

  // Every status notification from this node goes to onStatus for room i.
  tx->registerForNotify([i](BLERemoteCharacteristic *, uint8_t *p,
                            size_t n, bool) {
    onStatus(i, p, n);
  });

  room.rx = rx;
  Serial.printf("BLE connected: %s\n", IDS[i]);
}

// Scans for 1 second and connects to any node that is not linked yet.
// A device is accepted only if it advertises the NUS service and its name
// is exactly "R1" or "R2", which is how the gateway tells the nodes apart.
void discoverRooms() {
  BLEScan *scan = BLEDevice::getScan();
  BLEScanResults *found = scan->start(1, false);
  if (!found) return;

  for (int j = 0; j < found->getCount(); j++) {
    BLEAdvertisedDevice device = found->getDevice(j);
    if (!device.haveName() || !device.isAdvertisingService(SERVICE_UUID)) {
      continue;
    }

    for (int i = 0; i < 2; i++) {
      if (!linked(i) && device.getName() == IDS[i]) {
        connectRoom(i, device);
      }
    }
  }

  scan->clearResults();
}

// Sends one queued command over BLE to the node it is for (cmd.room only).
// Commands older than 5 seconds are dropped rather than applied late, for
// example after a node reconnects; the dashboard then reports no confirmation.
void relay(const Command &cmd) {
  if (!linked(cmd.room) || millis() - cmd.received > 5000) {
    Serial.printf("Command expired or %s disconnected\n", IDS[cmd.room]);
    return;
  }

  auto *rx = rooms[cmd.room].rx;
  size_t n = strlen(cmd.line);

  // Keep each write within the default 20-byte BLE payload.
  for (size_t offset = 0; offset < n; offset += 20) {
    size_t count = min((size_t)20, n - offset);
    if (!rx->writeValue((uint8_t *)cmd.line + offset, count, rx->canWrite())) {
      Serial.printf("Command write failed: %s\n", IDS[cmd.room]);
      return;
    }
  }
  Serial.printf("Relayed over BLE: %s", cmd.line);  // cmd.line ends in '\n'
}

// Run BLE scans separately so a missing room does not stop MQTT processing.
// FreeRTOS task: relays queued commands first, then, every 3 seconds while
// either node is unlinked, scans again so a dropped node reconnects.
void bleWorker(void *) {
  uint32_t lastScan = millis() - 3000;

  for (;;) {
    Command cmd;
    while (xQueueReceive(commands, &cmd, 0) == pdTRUE) {
      relay(cmd);
    }

    if ((!linked(0) || !linked(1)) && millis() - lastScan >= 3000) {
      discoverRooms();
      lastScan = millis();
    }

    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

// MQTT callback for smartvent/+/command (command routing).
// The topic picks the node. The JSON must name the same node and a known
// command (SET also needs a numeric threshold_c). A valid command becomes a
// text line such as "R1 OPEN\n" or "R1 SET 26.5\n" and is queued for the BLE
// task. Anything else is rejected and never reaches a node.
void onCommand(char *topic, uint8_t *payload, unsigned int length) {
  int i;
  if (strcmp(topic, COMMAND[0]) == 0) i = 0;
  else if (strcmp(topic, COMMAND[1]) == 0) i = 1;
  else return;

  // Copy into a null-terminated buffer; reject empty, oversized or binary payloads.
  char json[256];
  if (!length || length >= sizeof(json) || memchr(payload, 0, length)) return;
  memcpy(json, payload, length);
  json[length] = 0;

  cJSON *doc = cJSON_ParseWithOpts(json, nullptr, true);
  if (!doc) return;

  auto *node = cJSON_GetObjectItemCaseSensitive(doc, "node");
  auto *action = cJSON_GetObjectItemCaseSensitive(doc, "command");

  Command cmd{};
  cmd.room = i;
  cmd.received = millis();

  // The room in the JSON must match the room named in the MQTT topic.
  if (cJSON_IsString(node) && strcmp(node->valuestring, IDS[i]) == 0 &&
      cJSON_IsString(action)) {
    const char *name = action->valuestring;

    if (!strcmp(name, "SET")) {
      auto *value = cJSON_GetObjectItemCaseSensitive(doc, "threshold_c");
      if (cJSON_IsNumber(value) && isfinite((float)value->valuedouble)) {
        snprintf(cmd.line, sizeof(cmd.line), "%s SET %.9g\n",
                 IDS[i], (double)(float)value->valuedouble);
      }
    } else if (!strcmp(name, "OPEN") || !strcmp(name, "CLOSE") ||
               !strcmp(name, "HALF_OPEN") || !strcmp(name, "AUTO") ||
               !strcmp(name, "PING")) {
      snprintf(cmd.line, sizeof(cmd.line), "%s %s\n", IDS[i], name);
    }
  }

  cJSON_Delete(doc);

  if (!cmd.line[0]) {
    Serial.println("Rejected command: check node, command and threshold.");
  } else if (xQueueSend(commands, &cmd, 0) != pdTRUE) {
    Serial.println("Command queue full.");
  }
}

// Keeps the cloud connection alive; called every loop. Order: Wi-Fi, then
// network time, then MQTT. Retries MQTT every 5 seconds and a failed Wi-Fi
// connection every 15 seconds, so the gateway recovers on its own after an
// outage. Once connected, mqtt.loop() delivers incoming commands to onCommand.
void serviceCloud() {
  if (WiFi.status() != WL_CONNECTED) {
    if (hadWifi) {
      tls.stop();
      Serial.println("Wi-Fi disconnected.");
    }

    hadWifi = false;

    // The driver handles transient disconnects. Retry a failed attempt here.
    if (WiFi.status() == WL_CONNECT_FAILED &&
        millis() - lastWifiAttempt >= 15000) {
      lastWifiAttempt = millis();
      WiFi.reconnect();
    }
    return;
  }

  if (!hadWifi) {
    Serial.print("Wi-Fi IP: ");
    Serial.println(WiFi.localIP());

    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
    Serial.println("Waiting for network time before AWS TLS.");

    hadWifi = true;
    lastMqttAttempt = millis() - 5000;
  }


  // TLS certificate checks need the real date. Wait until NTP has set the
  // clock (any time after Nov 2023) before connecting to AWS.
  if (time(nullptr) < 1700000000) return;

  if (mqtt.connected()) {
    mqtt.loop();
  } else if (millis() - lastMqttAttempt >= 5000) {
    if (mqtt.connect(AWS_CLIENT_ID) && mqtt.subscribe("smartvent/+/command")) {
      Serial.println("AWS connected and subscribed.");
    } else {
      Serial.printf("AWS connection/subscription failed: %d\n", mqtt.state());
      mqtt.disconnect();
    }
    lastMqttAttempt = millis();
  }
}

// Publishes each node's newest reading as JSON to that node's own status
// topic, for example smartvent/R1/status. Readings older than 5 seconds are
// skipped so a disconnected node is not reported as current. The AWS IoT
// rule stores each published message in DynamoDB.
void sendReadings() {
  const char *ventNames[] = {"CLOSED", "OPEN", "HALF_OPEN"};  // index = vent byte

  for (int i = 0; i < 2; i++) {
    Reading r;
    if (xQueueReceive(rooms[i].latest, &r, 0) != pdTRUE ||
        millis() - r.received > 5000) {
      continue;
    }

    char json[224];
    snprintf(json, sizeof(json),
             "{\"node\":\"%s\",\"temperature_c\":%.2f,\"humidity_pct\":%.2f,"
             "\"mode\":\"%s\",\"vent\":\"%s\",\"threshold_c\":%.9g}",
             IDS[i], r.temperature, r.humidity,
             r.manual ? "MANUAL" : "AUTO", ventNames[r.vent], r.threshold);

    Serial.println(json);

    if (mqtt.connected() && !mqtt.publish(ROOM_STATUS_TOPICS[i], json)) {
      Serial.printf("Publish failed: %s\n", ROOM_STATUS_TOPICS[i]);
    }
  }
}

// Creates the queues, starts BLE and its task, loads the AWS certificates
// into the TLS client, configures MQTT and starts joining Wi-Fi.
void setup() {
  Serial.begin(115200);

  commands = xQueueCreate(12, sizeof(Command));
  for (Room &room : rooms) {
    room.latest = xQueueCreate(1, sizeof(Reading));
  }

  if (!commands || !rooms[0].latest || !rooms[1].latest) {
    Serial.println("Insufficient RAM for gateway queues.");
    for (;;) delay(1000);
  }

  BLEDevice::init("SmartVent-gateway");
  BLEDevice::getScan()->setActiveScan(true);

  if (xTaskCreate(bleWorker, "roomBLE", 8192, nullptr, 1, nullptr) != pdPASS) {
    Serial.println("Could not start BLE task.");
    for (;;) delay(1000);
  }

  tls.setCACert(AWS_ROOT_CA);
  tls.setCertificate(AWS_DEVICE_CERT);
  tls.setPrivateKey(AWS_PRIVATE_KEY);

  mqtt.setServer(AWS_IOT_ENDPOINT, 8883);
  mqtt.setCallback(onCommand);
  mqtt.setBufferSize(512);  // room for the status JSON and incoming commands


  WiFi.onEvent([](arduino_event_id_t event, arduino_event_info_t info) {
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
      auto reason = (wifi_err_reason_t)info.wifi_sta_disconnected.reason;
      Serial.printf("Wi-Fi disconnect: %u (%s)\n", (unsigned)reason,
                    WiFi.STA.disconnectReasonName(reason));
    } else if (event == ARDUINO_EVENT_WIFI_STA_CONNECTED) {
      Serial.println("Hotspot joined; waiting for IP address.");
    }
  });

  Serial.printf("Joining hotspot: [%s]\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiAttempt = millis();
}

// Main loop: cloud connection and publishing. BLE runs in bleWorker.
void loop() {
  serviceCloud();
  sendReadings();
  delay(5);
}
