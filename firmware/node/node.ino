#include <Adafruit_TinyUSB.h>
#include <Wire.h>
#include <bluefruit.h>
#include <math.h>
#include <stdlib.h>

const uint8_t SHT31_ADDRESS = 0x44;
const uint8_t VCC_CONTROL_PIN = 25;  // P0.13: switched sensor power
const uint8_t SDA_PIN = 11;          // P0.06: pad 006
const uint8_t SCL_PIN = 12;          // P0.08: pad 008
const uint8_t LED_PIN = 29;  // Feather nRF52840 Express Arduino index for physical pad 017.
const char NODE_ID[] = "R1";  // Change to "R2" before flashing the second board.
float thresholdC = 25.0f;
float temperatureC, humidity;
bool haveReading = false;
bool automatic = true;
enum Vent { CLOSED, OPEN, HALF_OPEN };
Vent vent = CLOSED;
uint32_t lastSample;
bool reportDue = false;
// PING flashes the LED three times: six 200 ms steps alternating on and off.
const uint32_t PING_STEP_MS = 200;
const uint32_t PING_STEPS = 6;
bool pinging = false;
uint32_t pingStart;
uint32_t pingStepShown;  // last step written to the LED, so each step is written once

BLEUart bleuart;

// Each two-byte measurement is followed by its own CRC byte.
uint8_t calculateCRC(const uint8_t *data) {
  uint8_t crc = 0xFF;
  for (uint8_t i = 0; i < 2; i++) {
    crc ^= data[i];
    for (uint8_t bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80)
                ? (uint8_t)((crc << 1) ^ 0x31)
                : (uint8_t)(crc << 1);
    }
  }
  return crc;
}

bool readSHT31(float &temperatureC, float &humidity) {
  Wire.beginTransmission(SHT31_ADDRESS);
  Wire.write(0x24);
  Wire.write(0x00);
  if (Wire.endTransmission() != 0) return false;

  delay(20);
  if (Wire.requestFrom(SHT31_ADDRESS, (size_t)6) != 6) return false;

  uint8_t data[6];
  for (uint8_t i = 0; i < 6; i++) {
    data[i] = Wire.read();
  }
  if (calculateCRC(data) != data[2] ||
      calculateCRC(data + 3) != data[5]) {
    return false;
  }

  const uint16_t rawTemperature = ((uint16_t)data[0] << 8) | data[1];
  const uint16_t rawHumidity = ((uint16_t)data[3] << 8) | data[4];
  temperatureC = -45.0f + 175.0f * rawTemperature / 65535.0f;
  humidity = 100.0f * rawHumidity / 65535.0f;
  return true;
}

// Hold the current position inside the half-degree hysteresis band.
void applyAutomaticRule() {
  if (!automatic || !haveReading) return;
  if (temperatureC > thresholdC) vent = OPEN;
  else if (temperatureC < thresholdC - 0.5f) vent = CLOSED;
}

void driveLed() {
  if (pinging) return;  // updatePing() owns the LED until the flashes finish.
  uint8_t duty = 0;
  if (vent == OPEN) duty = 255;
  if (vent == HALF_OPEN) duty = 64;  // 25% duty gives a visibly dim, steady LED.
  analogWrite(LED_PIN, duty);
}

// One 16-byte NUS notification fits the default BLE payload.
// Bytes 0..3: version, room digit, mode, vent. Bytes 4..15: three
// little-endian floats (degrees C, humidity %, threshold in degrees C).
void reportStatus() {
  if (!haveReading) return;
  uint8_t data[16] = {1, (uint8_t)NODE_ID[1], (uint8_t)!automatic, (uint8_t)vent};
  memcpy(data + 4, &temperatureC, 4);
  memcpy(data + 8, &humidity, 4);
  memcpy(data + 12, &thresholdC, 4);
  Serial.print(NODE_ID);
  Serial.print(" temp C: "); Serial.print(temperatureC);
  Serial.print(" humidity %: "); Serial.print(humidity);
  Serial.print(automatic ? " AUTO " : " MANUAL ");
  Serial.print(vent == CLOSED ? "CLOSED" : vent == OPEN ? "OPEN" : "HALF_OPEN");
  Serial.print(" threshold C: "); Serial.println(thresholdC);
  if (Bluefruit.connected() && bleuart.notifyEnabled()) {
    bleuart.write(data, sizeof(data));
  }
}

// One newline-terminated command, e.g. "R1 SET 26.50".
void handleCommand(char *line) {
  if (strncmp(line, NODE_ID, 2) != 0 || line[2] != ' ') return;
  const char *cmd = line + 3;
  Serial.print("Command received: ");  // shows each command in the Serial Monitor
  Serial.println(cmd);
  if (strcmp(cmd, "AUTO") == 0) {
    automatic = true;
  } else if (strncmp(cmd, "SET ", 4) == 0) {
    char *end;
    float value = strtof(cmd + 4, &end);
    if (end == cmd + 4 || *end || !isfinite(value)) return;
    thresholdC = value;
  } else if (strcmp(cmd, "OPEN") == 0 || strcmp(cmd, "CLOSE") == 0 ||
             strcmp(cmd, "HALF_OPEN") == 0) {
    automatic = false;
    if (strcmp(cmd, "OPEN") == 0) vent = OPEN;
    else if (strcmp(cmd, "CLOSE") == 0) vent = CLOSED;
    else vent = HALF_OPEN;
  } else if (strcmp(cmd, "PING") == 0) {
    pinging = true;  // flash without blocking; see updatePing()
    pingStart = millis();
    pingStepShown = PING_STEPS;  // no step shown yet
  } else {
    return;
  }
  applyAutomaticRule();
  driveLed();
  reportDue = true;
}

// Flash the LED for a PING, then restore the vent's normal brightness.
// Runs every loop so sampling, BLE and commands keep working while it flashes.
// The LED is written only when the step changes: each analogWrite restarts
// the nRF52's hardware PWM, so writing it every loop (every ~5 ms) is avoided.
void updatePing() {
  if (!pinging) return;
  const uint32_t step = (millis() - pingStart) / PING_STEP_MS;
  if (step >= PING_STEPS) {
    pinging = false;
    Serial.println("Ping done");
    driveLed();
    return;
  }
  if (step == pingStepShown) return;
  pingStepShown = step;
  const bool on = (step % 2 == 0);
  analogWrite(LED_PIN, on ? 255 : 0);
  Serial.println(on ? "Ping flash: LED on" : "Ping flash: LED off");
}

void pollCommands() {
  static char line[48];
  static size_t used = 0;
  static bool overflow = false;
  while (bleuart.available()) {
    int ch = bleuart.read();
    if (ch < 0) break;
    if (ch == '\n') {
      line[used] = '\0';
      if (!overflow && used >= 4) handleCommand(line);
      used = 0;
      overflow = false;
    } else if (used < sizeof(line) - 1) {
      line[used++] = (char)ch;
    } else {
      overflow = true;
    }
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  analogWriteResolution(8);
  driveLed();
  pinMode(VCC_CONTROL_PIN, OUTPUT);
  digitalWrite(VCC_CONTROL_PIN, HIGH);
  delay(100);
  Wire.setPins(SDA_PIN, SCL_PIN);
  Wire.begin();

  Bluefruit.begin();
  Bluefruit.setName(NODE_ID);
  bleuart.begin();
  Bluefruit.Advertising.addFlags(BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE);
  Bluefruit.Advertising.addService(bleuart);
  Bluefruit.ScanResponse.addName();
  Bluefruit.Advertising.restartOnDisconnect(true);
  Bluefruit.Advertising.start(0);
  lastSample = millis() - 2000;
}

void loop() {
  pollCommands();
  updatePing();
  if (millis() - lastSample >= 2000) {
    lastSample = millis();
    haveReading = readSHT31(temperatureC, humidity);
    if (haveReading) {
      applyAutomaticRule();
      driveLed();
      reportDue = true;
    } else {
      Serial.println("SHT31 read failed. Check sensor power and wiring.");
    }
  }
  if (reportDue) {
    reportDue = false;
    reportStatus();
  }
  delay(5);
}
