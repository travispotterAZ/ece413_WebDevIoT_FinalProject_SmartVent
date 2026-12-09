// Copy this file to secrets.h in this folder and fill it in. secrets.h is in .gitignore; never commit it.
#pragma once

const char WIFI_SSID[] = "YOUR_WIFI_NAME";
const char WIFI_PASSWORD[] = "YOUR_WIFI_PASSWORD";

static const char AWS_IOT_ENDPOINT[] = "a2kklffzdkg9y7-ats.iot.us-east-2.amazonaws.com";
static const char AWS_CLIENT_ID[] = "smartvent-gateway";

static const char AWS_ROOT_CA[] = R"PEM(-----BEGIN CERTIFICATE-----
PASTE CONTENTS OF THE CERTIFICATE FILE HERE
-----END CERTIFICATE-----
)PEM";

static const char AWS_DEVICE_CERT[] = R"PEM(-----BEGIN CERTIFICATE-----
PASTE CONTENTS OF THE CERTIFICATE FILE HERE
-----END CERTIFICATE-----
)PEM";

static const char AWS_PRIVATE_KEY[] = R"PEM(-----BEGIN RSA PRIVATE KEY-----
PASTE CONTENTS OF THE PRIVATE KEY (private.pem.key) HERE
-----END RSA PRIVATE KEY-----
)PEM";

// Password the Arduino IDE asks for when uploading over Wi-Fi (OTA).
// Pick your own; anyone on the same Wi-Fi who knows it can replace the firmware.
#define OTA_PASSWORD "CHANGE_ME"
