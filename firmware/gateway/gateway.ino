#include <Arduino.h>
#include <ArduinoOTA.h>
#include <BLEDevice.h>
#include <BLEScan.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <cJSON.h>
#include <math.h>
#include <time.h>
#include "secrets.h"  // Course Program Code 5, in this sketch's folder.

#ifndef OTA_PASSWORD
#error "Add #define OTA_PASSWORD \"...\" to secrets.h (see secrets.example.h)."
#endif

const BLEUUID SERVICE_UUID("6E400001-B5A3-F393-E0A9-E50E24DCCA9E");
const BLEUUID RX_UUID("6E400002-B5A3-F393-E0A9-E50E24DCCA9E");
const BLEUUID TX_UUID("6E400003-B5A3-F393-E0A9-E50E24DCCA9E");
const char *const IDS[] = {"R1", "R2"};
const char *const ROOM_STATUS_TOPICS[] = {"smartvent/R1/status", "smartvent/R2/status"};
const char *const COMMAND[] = {"smartvent/R1/command", "smartvent/R2/command"};

struct Room {
  BLEClient *client = nullptr;
  BLERemoteCharacteristic *rx = nullptr;
  QueueHandle_t latest;
};
struct Reading {
  float temperature, humidity, threshold;
  uint8_t manual, vent;
  uint32_t received;
};
struct Command {
  int room;
  char line[48];
  uint32_t received;
};
Room rooms[2];
QueueHandle_t commands;
WiFiClientSecure tls;
PubSubClient mqtt(tls);
uint32_t lastWifiAttempt, lastMqttAttempt;
bool hadWifi = false;
bool otaStarted = false;

// Notification callbacks run on the BLE stack task. Transfer readings by
// value; only the Arduino loop touches MQTT and only the BLE worker writes GATT.
void onStatus(int room, uint8_t *data, size_t length) {
  if (length != 16 || data[0] != 1 || data[1] != IDS[room][1] ||
      data[2] > 1 || data[3] > 2) return;
  Reading r;
  r.manual = data[2];
  r.vent = data[3];
  memcpy(&r.temperature, data + 4, 4);
  memcpy(&r.humidity, data + 8, 4);
  memcpy(&r.threshold, data + 12, 4);
  if (!isfinite(r.temperature) || !isfinite(r.humidity) || !isfinite(r.threshold)) return;
  r.received = millis();
  xQueueOverwrite(rooms[room].latest, &r);
}

bool linked(int i) {
  return rooms[i].client && rooms[i].client->isConnected() && rooms[i].rx;
}

void connectRoom(int i, BLEAdvertisedDevice &device) {
  Room &room = rooms[i];
  room.rx = nullptr;
  if (!room.client) room.client = BLEDevice::createClient();
  if (!room.client || !room.client->connect(device.getAddress(), device.getAddressType(), 3500)) return;
  BLERemoteService *service = room.client->getService(SERVICE_UUID);
  auto *tx = service ? service->getCharacteristic(TX_UUID) : nullptr;
  auto *rx = service ? service->getCharacteristic(RX_UUID) : nullptr;
  if (!tx || !tx->canNotify() || !rx || !(rx->canWrite() || rx->canWriteNoResponse())) {
    room.client->disconnect();
    return;
  }
  tx->registerForNotify([i](BLERemoteCharacteristic *, uint8_t *p, size_t n, bool) {
    onStatus(i, p, n);
  });
  room.rx = rx;
  Serial.printf("BLE connected: %s\n", IDS[i]);
}

void discoverRooms() {
  BLEScan *scan = BLEDevice::getScan();
  BLEScanResults *found = scan->start(1, false);
  if (!found) return;
  for (int j = 0; j < found->getCount(); j++) {
    BLEAdvertisedDevice device = found->getDevice(j);
    if (!device.haveName() || !device.isAdvertisingService(SERVICE_UUID)) continue;
    for (int i = 0; i < 2; i++) {
      if (!linked(i) && device.getName() == IDS[i]) connectRoom(i, device);
    }
  }
  scan->clearResults();
}

void relay(const Command &cmd) {
  if (!linked(cmd.room) || millis() - cmd.received > 5000) {
    Serial.printf("Command expired or %s disconnected\n", IDS[cmd.room]);
    return;
  }
  auto *rx = rooms[cmd.room].rx;
  size_t n = strlen(cmd.line);
  // Keep each GATT write within the default 20-byte application payload.
  for (size_t offset = 0; offset < n; offset += 20) {
    size_t count = min((size_t)20, n - offset);
    if (!rx->writeValue((uint8_t *)cmd.line + offset, count, rx->canWrite())) {
      Serial.printf("Command write failed: %s\n", IDS[cmd.room]);
      return;
    }
  }
}

void bleWorker(void *) {
  uint32_t lastScan = millis() - 3000;
  for (;;) {
    Command cmd;
    while (xQueueReceive(commands, &cmd, 0) == pdTRUE) relay(cmd);
    if ((!linked(0) || !linked(1)) && millis() - lastScan >= 3000) {
      discoverRooms();
      lastScan = millis();
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

void onCommand(char *topic, uint8_t *payload, unsigned int length) {
  int i;
  if (strcmp(topic, COMMAND[0]) == 0) i = 0;
  else if (strcmp(topic, COMMAND[1]) == 0) i = 1;
  else return;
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
  if (cJSON_IsString(node) && strcmp(node->valuestring, IDS[i]) == 0 && cJSON_IsString(action)) {
    const char *name = action->valuestring;
    if (!strcmp(name, "SET")) {
      auto *value = cJSON_GetObjectItemCaseSensitive(doc, "threshold_c");
      if (cJSON_IsNumber(value) && isfinite((float)value->valuedouble)) {
        snprintf(cmd.line, sizeof(cmd.line), "%s SET %.9g\n", IDS[i], (double)(float)value->valuedouble);
      }
    } else if (!strcmp(name, "OPEN") || !strcmp(name, "CLOSE") || !strcmp(name, "HALF_OPEN") ||
               !strcmp(name, "AUTO") || !strcmp(name, "PING")) {
      snprintf(cmd.line, sizeof(cmd.line), "%s %s\n", IDS[i], name);
    }
  }
  cJSON_Delete(doc);
  if (!cmd.line[0]) Serial.println("Rejected command: check node, command and threshold.");
  else if (xQueueSend(commands, &cmd, 0) != pdTRUE) Serial.println("Command queue full.");
}

// Wireless uploads from the Arduino IDE (Tools > Port > smartvent-gateway).
// Started once the gateway has an IP address; needs the laptop on the same Wi-Fi.
void startOta() {
  ArduinoOTA.setHostname("smartvent-gateway");
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([] { Serial.println("OTA update starting."); });
  ArduinoOTA.onEnd([] { Serial.println("OTA update done; restarting."); });
  ArduinoOTA.onError([](ota_error_t error) { Serial.printf("OTA update failed: %u\n", error); });
  ArduinoOTA.begin();
  otaStarted = true;
  Serial.println("OTA ready: smartvent-gateway");
}

void serviceCloud() {
  if (WiFi.status() != WL_CONNECTED) {
    if (hadWifi) {
      tls.stop();
      Serial.println("Wi-Fi disconnected.");
    }
    hadWifi = false;
    // The driver retries transient failures. Retry here only after a failed attempt.
    if (WiFi.status() == WL_CONNECT_FAILED && millis() - lastWifiAttempt >= 15000) {
      lastWifiAttempt = millis();
      WiFi.reconnect();
    }
    return;
  }
  if (!hadWifi) {
    Serial.print("Wi-Fi IP: "); Serial.println(WiFi.localIP());
    if (!otaStarted) startOta();
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
    Serial.println("Waiting for network time before AWS TLS.");
    hadWifi = true;
    lastMqttAttempt = millis() - 5000;
  }
  if (time(nullptr) < 1700000000) return;  // TLS certificate verification needs wall time.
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

void sendReadings() {
  const char *ventNames[] = {"CLOSED", "OPEN", "HALF_OPEN"};
  for (int i = 0; i < 2; i++) {
    Reading r;
    if (xQueueReceive(rooms[i].latest, &r, 0) != pdTRUE || millis() - r.received > 5000) continue;
    char json[224];
    snprintf(json, sizeof(json),
             "{\"node\":\"%s\",\"temperature_c\":%.2f,\"humidity_pct\":%.2f,"
             "\"mode\":\"%s\",\"vent\":\"%s\",\"threshold_c\":%.9g}",
             IDS[i], r.temperature, r.humidity, r.manual ? "MANUAL" : "AUTO",
             ventNames[r.vent], r.threshold);
    Serial.println(json);
    if (mqtt.connected() && !mqtt.publish(ROOM_STATUS_TOPICS[i], json)) {
      Serial.printf("Publish failed: %s\n", ROOM_STATUS_TOPICS[i]);
    }
  }
}

void setup() {
  Serial.begin(115200);
  commands = xQueueCreate(12, sizeof(Command));
  for (Room &room : rooms) room.latest = xQueueCreate(1, sizeof(Reading));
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
  mqtt.setBufferSize(512);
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

void loop() {
  if (otaStarted) ArduinoOTA.handle();
  serviceCloud();
  sendReadings();
  delay(5);
}
