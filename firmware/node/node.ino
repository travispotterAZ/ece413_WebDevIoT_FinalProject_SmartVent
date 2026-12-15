// SmartVent nRF52840 sensor node.
//
// Each node controls the vent for one room:
//   - Every 2 seconds it reads temperature and humidity from an SHT31 sensor
//     over I2C.
//   - In automatic mode it opens the vent above the threshold and closes it
//     more than 0.5 degrees C below (see applyAutomaticRule).
//   - The vent is shown on an LED: off = closed, dim = half open, full = open.
//   - It sends a 16-byte status packet to the ESP32-S3 gateway over BLE
//     (Nordic UART Service) after every reading and after every command.
//   - It accepts text commands from the gateway, such as "R1 OPEN" or
//     "R1 SET 26.5", and ignores any command addressed to another node.
//
// Flash one board with NODE_ID "R1" and the other with "R2". The ID is also
// the BLE advertised name, which is how the gateway tells the nodes apart.

#include <Adafruit_TinyUSB.h>
#include <Wire.h>
#include <bluefruit.h>
#include <math.h>
#include <stdlib.h>

const uint8_t SHT31_ADDRESS = 0x44;  // SHT31 I2C address with ADDR pin low
const uint8_t VCC_CONTROL_PIN = 25;  // P0.13: switched sensor power
const uint8_t SDA_PIN = 11;          // P0.06: pad 006
const uint8_t SCL_PIN = 12;          // P0.08: pad 008
const uint8_t LED_PIN = 29;  // Feather nRF52840 Express Arduino index for physical pad 017.
const char NODE_ID[] = "R1";  // Use "R1" for the first board and "R2" for the second.

// Control state. thresholdC must match DEFAULT_THRESHOLD_C in the devices Lambda.
float thresholdC = 25.0f;     // automatic mode opens the vent above this (degrees C)
float temperatureC, humidity; // latest reading (degrees C, % relative humidity)
bool haveReading = false;     // false until a reading passes its CRC check
bool automatic = true;        // true = AUTO (sensor control), false = MANUAL
enum Vent { CLOSED, OPEN, HALF_OPEN };  // values match the vent byte in the status packet
Vent vent = CLOSED;
uint32_t lastSample;          // millis() of the last sensor read
bool reportDue = false;       // set when a status packet should be sent this loop
// PING flashes the LED three times: six 200 ms steps alternating on and off.
const uint32_t PING_STEP_MS = 200;
const uint32_t PING_STEPS = 6;
bool pinging = false;
uint32_t pingStart;
uint32_t pingStepShown;  // last step written to the LED, so each step is written once

BLEUart bleuart;  // Nordic UART Service: status out (notify), commands in (write)

// SHT31 CRC-8 (polynomial 0x31, start value 0xFF) over one two-byte
// measurement. Each measurement is followed by its own CRC byte.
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

// Takes one SHT31 measurement and converts it to degrees C and % humidity.
// Sends command 0x2400 (single shot, high repeatability, no clock stretching),
// waits for the conversion, then reads 6 bytes: temperature, CRC, humidity,
// CRC. Returns false if the sensor does not answer or a CRC check fails, so a
// bad reading never drives the vent.
bool readSHT31(float &temperatureC, float &humidity) {
  Wire.beginTransmission(SHT31_ADDRESS);
  Wire.write(0x24);
  Wire.write(0x00);
  if (Wire.endTransmission() != 0) return false;

  delay(20);  // high-repeatability conversion takes up to 15 ms
  if (Wire.requestFrom(SHT31_ADDRESS, (size_t)6) != 6) return false;

  uint8_t data[6];
  for (uint8_t i = 0; i < 6; i++) {
    data[i] = Wire.read();
  }
  if (calculateCRC(data) != data[2] ||
      calculateCRC(data + 3) != data[5]) {
    return false;
  }

  // Conversion formulas from the SHT31 datasheet.
  const uint16_t rawTemperature = ((uint16_t)data[0] << 8) | data[1];
  const uint16_t rawHumidity = ((uint16_t)data[3] << 8) | data[4];
  temperatureC = -45.0f + 175.0f * rawTemperature / 65535.0f;
  humidity = 100.0f * rawHumidity / 65535.0f;
  return true;
}

// Automatic control: open above the threshold, close more than 0.5 degrees C
// below it, and hold the current position inside that band so the vent does
// not flap when the temperature hovers near the threshold. Does nothing in
// manual mode or before the first good reading.
void applyAutomaticRule() {
  if (!automatic || !haveReading) return;
  if (temperatureC > thresholdC) vent = OPEN;
  else if (temperatureC < thresholdC - 0.5f) vent = CLOSED;
}

// Shows the vent state on the LED with PWM: off = CLOSED, 25% = HALF_OPEN,
// full = OPEN.
void driveLed() {
  if (pinging) return;  // updatePing() owns the LED until the flashes finish.
  uint8_t duty = 0;
  if (vent == OPEN) duty = 255;
  if (vent == HALF_OPEN) duty = 64;  // 25% duty gives a visibly dim, steady LED.
  analogWrite(LED_PIN, duty);
}

// Sends the node's current state to the gateway and prints it to Serial.
// One 16-byte NUS notification fits the default BLE payload.
// Bytes 0..3: version (1), room digit ('1' or '2', identifies this node),
// mode (0 AUTO, 1 MANUAL), vent (0 CLOSED, 1 OPEN, 2 HALF_OPEN).
// Bytes 4..15: three little-endian floats (degrees C, humidity %, threshold
// in degrees C). Nothing is sent until the gateway has subscribed.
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

// Carries out one command line from the gateway, e.g. "R1 OPEN" or
// "R1 SET 26.50" (the newline is already removed).
//   OPEN, CLOSE, HALF_OPEN  switch to manual mode and set the vent
//   AUTO                    return to automatic mode; the rule runs right away
//   SET <degrees C>         change the automatic threshold
//   PING                    flash the LED three times
// A command that names another node, or is not recognized, is ignored.
// After a valid command the node reports its new state, which is how the
// dashboard confirms the command was carried out.
void handleCommand(char *line) {
  // Command routing check: act only on commands addressed to this node.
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

// Collects bytes from BLE into one command line. The gateway may split a
// command across several 20-byte writes, so bytes are buffered until '\n'
// arrives. A line that overflows the buffer is discarded, not run.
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

// Starts the LED (vent closed), powers the sensor, starts I2C, then starts
// BLE advertising under the node's ID with the Nordic UART Service.
void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  analogWriteResolution(8);
  driveLed();
  pinMode(VCC_CONTROL_PIN, OUTPUT);
  digitalWrite(VCC_CONTROL_PIN, HIGH);  // turn on switched VCC for the SHT31
  delay(100);                           // let the sensor power up
  Wire.setPins(SDA_PIN, SCL_PIN);
  Wire.begin();

  Bluefruit.begin();
  Bluefruit.setName(NODE_ID);  // the gateway finds this node by this name
  bleuart.begin();
  Bluefruit.Advertising.addFlags(BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE);
  Bluefruit.Advertising.addService(bleuart);
  Bluefruit.ScanResponse.addName();
  // Advertise again after a disconnect, so the gateway can reconnect.
  Bluefruit.Advertising.restartOnDisconnect(true);
  Bluefruit.Advertising.start(0);  // 0 = advertise until connected
  lastSample = millis() - 2000;    // take the first reading right away
}

// Main loop, about every 5 ms: handle commands, step any PING flash, read the
// sensor every 2 seconds and apply the automatic rule, then send a status
// report if anything changed.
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