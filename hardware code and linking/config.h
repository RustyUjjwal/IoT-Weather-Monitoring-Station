// =================================================================
// Centralized Configuration for the ESP32 Environmental Monitor
// Supports:
//   1. USB Serial JSON (works offline, plug directly into dashboard)
//   2. HTTP POST to hosted web dashboard (/api/sensors/{id}/data)
//   3. Local MQTT broker (Mosquitto on LAN, port 1883)
// =================================================================
#ifndef CONFIG_H
#define CONFIG_H

#include <Arduino.h> // Required for pin definitions

// --- FIRMWARE & DEVICE IDENTIFICATION ---
#define FIRMWARE_VERSION "v3.2.0-ESP32"
#define DEVICE_ID_DEFAULT "ESP32_001" // Default device ID if not set in WiFiManager

// --- HARDWARE PIN DEFINITIONS (for ESP32) ---
#define LED_PIN 2               // Built-in LED on most ESP32 boards
#define RESET_PIN 0             // Hold GPIO0 (BOOT) for 3s while running to clear settings
#define I2C_SDA_PIN 21          // I2C Data pin for the BME280 sensor
#define I2C_SCL_PIN 22          // I2C Clock pin for the BME280 sensor

// --- SENSOR CONFIGURATION ---
#define BME280_I2C_ADDRESS 0x76 // Primary I2C address (falls back to 0x77 automatically)

// --- WIFI & WEBSERVER CONFIGURATION ---
#define CONFIG_AP_NAME "ESP32_IoT_Config" // Name of the Access Point for configuration
#define CONFIG_AP_PASSWORD "config123"    // Password for the AP
#define CONFIG_PORTAL_TIMEOUT 180         // Seconds before continuing in USB Serial mode

// --- HTTP DASHBOARD API CONFIGURATION (Optional) ---
// Set via WiFiManager portal or here (e.g., "https://your-app-url", no trailing slash)
// Leave empty to disable HTTP POST.
#define HTTP_API_URL_DEFAULT ""

// --- MQTT CONFIGURATION (Optional) ---
// LAN IP of the PC running Mosquitto. Leave empty to disable MQTT.
#define MQTT_SERVER_DEFAULT "192.168.1.100"
#define MQTT_PORT_DEFAULT "1883"
#define MQTT_BUFFER_SIZE 512

// --- TIMING CONFIGURATION (in milliseconds) ---
#define SERIAL_JSON_ENABLED true          // Emit clean JSON lines over USB Serial (115200 baud)
#define SERIAL_PUBLISH_INTERVAL 5000      // USB Serial JSON interval
#define MQTT_PUBLISH_INTERVAL 10000       // MQTT / HTTP publish interval
#define MQTT_RECONNECT_INTERVAL 30000     // Attempt to reconnect to MQTT every 30 seconds

#endif // CONFIG_H