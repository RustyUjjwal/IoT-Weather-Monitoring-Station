// =================================================================
// ESP32 IoT Environmental Monitor (v3.2.0)
// Supports all 3 modes with two-way control sync:
//   1. USB Serial JSON (Web Serial API at 115200 baud, works offline)
//   2. Direct HTTP POST to hosted web dashboard (/api/sensors/{id}/data)
//   3. Local MQTT broker (Mosquitto over LAN, port 1883)
// Controls synced via HTTP response, MQTT control topic, and USB Serial:
//   {"interval": 5000, "collecting": true}
// =================================================================

// --- Project Configuration ---
#include "config.h"

// --- Core ESP32, WiFi & HTTP Libraries ---
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <WiFiManager.h>
#include <Preferences.h>

// --- Sensor Libraries ---
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_BME280.h>

// --- MQTT & JSON Libraries ---
#include <PubSubClient.h>
#include <ArduinoJson.h>

// --- Global Objects ---
WiFiManager       wifiManager;
WebServer         server(80);
WiFiClient        wifiClient;
PubSubClient      mqttClient(wifiClient);
Adafruit_BME280   bme;
Preferences       prefs;

bool wireInitialized = false;
bool sensorReady = false;
bool wifiReady = false;
bool httpStatusSent = false;
bool lastHttpOk = false;
unsigned long resetPressedAt = 0;

// Dynamic runtime control (updated by HTTP API, MQTT, or USB Serial)
unsigned long serialIntervalMs = SERIAL_PUBLISH_INTERVAL;
unsigned long publishIntervalMs = MQTT_PUBLISH_INTERVAL;
bool isCollecting = true;

// --- Configuration Struct (saved in ESP32 Preferences) ---
struct AppConfig {
  char mqtt_server[64]  = MQTT_SERVER_DEFAULT;
  char mqtt_port[6]     = MQTT_PORT_DEFAULT;
  char mqtt_user[32]    = "";
  char mqtt_password[64]= "";
  char http_url[128]    = HTTP_API_URL_DEFAULT;
  char device_id[32]    = DEVICE_ID_DEFAULT;
};

AppConfig config;
bool shouldSaveConfig = false;
unsigned long lastMqttAttempt = 0;
unsigned long lastPublishTime = 0;
unsigned long lastSerialTime = 0;
unsigned long lastControlPoll = 0;
String serialRxBuffer = "";

// --- Function Prototypes ---
void saveConfigCallback();
void initializeSensor();
void loadConfig();
void saveConfig();
void checkResetButton();
void pollSerialCommands();
void applyControlJson(const String& jsonText);
void onMqttMessage(char* topic, byte* payload, unsigned int length);
void connectToMQTT();
void postJsonToUrl(const String& url, const String& payload, const char* label, bool parseControl);
void publishHttpReading(const String& payload);
void publishHttpStatus(const char* statusText);
void pollHttpControl();
int getWifiSignalPercent();
String getSensorDataJson();
String getStatusJson();
void handleRoot();
void handleStatus();

// =================================================================
// SETUP
// =================================================================
void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  pinMode(RESET_PIN, INPUT_PULLUP);
  digitalWrite(LED_PIN, LOW);

  Serial.println("\n[LOG] ========================================");
  Serial.println("[LOG] ESP32 IoT Environmental Monitor");
  Serial.print("[LOG] Firmware Version: ");
  Serial.println(FIRMWARE_VERSION);
  Serial.println("[LOG] ========================================");

  initializeSensor();
  loadConfig();

  wifiManager.setSaveConfigCallback(saveConfigCallback);
  wifiManager.setDebugOutput(false);

  WiFiManagerParameter custom_mqtt_server("server", "MQTT Server (optional)", config.mqtt_server, sizeof(config.mqtt_server));
  WiFiManagerParameter custom_mqtt_port("port", "MQTT Port", config.mqtt_port, sizeof(config.mqtt_port));
  WiFiManagerParameter custom_mqtt_user("user", "MQTT Username", config.mqtt_user, sizeof(config.mqtt_user));
  WiFiManagerParameter custom_mqtt_password("pass", "MQTT Password", config.mqtt_password, sizeof(config.mqtt_password));
  WiFiManagerParameter custom_http_url("http", "Dashboard HTTP URL (optional)", config.http_url, sizeof(config.http_url));
  WiFiManagerParameter custom_device_id("id", "Device ID", config.device_id, sizeof(config.device_id));

  wifiManager.addParameter(&custom_mqtt_server);
  wifiManager.addParameter(&custom_mqtt_port);
  wifiManager.addParameter(&custom_mqtt_user);
  wifiManager.addParameter(&custom_mqtt_password);
  wifiManager.addParameter(&custom_http_url);
  wifiManager.addParameter(&custom_device_id);
  wifiManager.setConfigPortalTimeout(CONFIG_PORTAL_TIMEOUT);

  wifiReady = wifiManager.autoConnect(CONFIG_AP_NAME, CONFIG_AP_PASSWORD);

  strlcpy(config.mqtt_server, custom_mqtt_server.getValue(), sizeof(config.mqtt_server));
  strlcpy(config.mqtt_port, custom_mqtt_port.getValue(), sizeof(config.mqtt_port));
  strlcpy(config.mqtt_user, custom_mqtt_user.getValue(), sizeof(config.mqtt_user));
  strlcpy(config.mqtt_password, custom_mqtt_password.getValue(), sizeof(config.mqtt_password));
  strlcpy(config.http_url, custom_http_url.getValue(), sizeof(config.http_url));
  strlcpy(config.device_id, custom_device_id.getValue(), sizeof(config.device_id));

  size_t urlLen = strlen(config.http_url);
  while (urlLen > 0 && config.http_url[urlLen - 1] == '/') {
    config.http_url[--urlLen] = '\0';
  }

  if (shouldSaveConfig) saveConfig();

  if (wifiReady) {
    Serial.print("[LOG] WiFi connected! IP: ");
    Serial.println(WiFi.localIP());

    if (strlen(config.mqtt_server) > 0) {
      int port = atoi(config.mqtt_port);
      if (port <= 0 || port > 65535) port = 1883;
      mqttClient.setServer(config.mqtt_server, port);
      mqttClient.setBufferSize(MQTT_BUFFER_SIZE);
      mqttClient.setCallback(onMqttMessage);
    }

    server.on("/", handleRoot);
    server.on("/status", handleStatus);
    server.begin();
    Serial.println("[LOG] Local status server started on port 80.");
  } else {
    Serial.println("[LOG] WiFi not configured - running in USB Serial-only mode.");
    Serial.println("[LOG] Hold BOOT (GPIO0) for 3s to open WiFi setup portal again.");
  }
}

// =================================================================
// LOOP
// =================================================================
void loop() {
  checkResetButton();
  pollSerialCommands();

  bool connectedToWifi = (WiFi.status() == WL_CONNECTED);
  if (connectedToWifi) {
    server.handleClient();

    if (strlen(config.http_url) > 0 && !httpStatusSent) {
      publishHttpStatus("online");
      httpStatusSent = true;
    }

    if (strlen(config.mqtt_server) > 0) {
      if (!mqttClient.connected()) {
        if (lastMqttAttempt == 0 || millis() - lastMqttAttempt > MQTT_RECONNECT_INTERVAL) {
          lastMqttAttempt = millis();
          connectToMQTT();
        }
      } else {
        mqttClient.loop();
      }
    }
  } else {
    httpStatusSent = false;
    lastHttpOk = false;
  }

  digitalWrite(LED_PIN, (mqttClient.connected() || lastHttpOk) ? HIGH : LOW);

  unsigned long now = millis();

  if (!isCollecting) {
    // Poll HTTP control endpoint periodically while paused so remote Resume works
    if (connectedToWifi && strlen(config.http_url) > 0 && now - lastControlPoll >= 10000) {
      lastControlPoll = now;
      pollHttpControl();
    }
    return;
  }

  // 1. USB Serial JSON output
  if (SERIAL_JSON_ENABLED && (lastSerialTime == 0 || now - lastSerialTime >= serialIntervalMs)) {
    lastSerialTime = now;
    if (!sensorReady) initializeSensor();
    String payload = getSensorDataJson();
    if (payload.length() > 0) {
      Serial.println(payload);
    }
  }

  // 2 & 3. MQTT + HTTP Dashboard publish
  if (connectedToWifi && (lastPublishTime == 0 || now - lastPublishTime >= publishIntervalMs)) {
    bool shouldMqtt = mqttClient.connected();
    bool shouldHttp = (strlen(config.http_url) > 0);

    if (shouldMqtt || shouldHttp) {
      lastPublishTime = now;
      if (!sensorReady) initializeSensor();
      String payload = getSensorDataJson();
      if (payload.length() == 0) return;

      if (shouldMqtt) {
        String topic = "sensors/" + String(config.device_id) + "/data";
        if (mqttClient.publish(topic.c_str(), payload.c_str())) {
          Serial.printf("[LOG] MQTT published to %s\n", topic.c_str());
        } else {
          Serial.println("[LOG] MQTT publish failed");
        }
      }

      if (shouldHttp) {
        publishHttpReading(payload);
      }
    }
  }
}

// --- Two-Way Control Handlers ---

void pollSerialCommands() {
  while (Serial.available()) {
    char c = static_cast<char>(Serial.read());
    if (c == '\n') {
      serialRxBuffer.trim();
      if (serialRxBuffer.startsWith("{")) {
        applyControlJson(serialRxBuffer);
      }
      serialRxBuffer = "";
    } else if (serialRxBuffer.length() < 256) {
      serialRxBuffer += c;
    }
  }
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  String msg;
  msg.reserve(length);
  for (unsigned int i = 0; i < length; i++) {
    msg += static_cast<char>(payload[i]);
  }
  Serial.printf("[LOG] MQTT control on %s: %s\n", topic, msg.c_str());
  applyControlJson(msg);
}

void applyControlJson(const String& jsonText) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, jsonText);
  if (err) return;

  JsonObject controlObj = doc["control"].is<JsonObject>()
                              ? doc["control"].as<JsonObject>()
                              : doc.as<JsonObject>();

  if (controlObj["publishIntervalMs"].is<unsigned long>() || controlObj["interval"].is<unsigned long>()) {
    unsigned long requested = controlObj["publishIntervalMs"].is<unsigned long>()
                                  ? controlObj["publishIntervalMs"].as<unsigned long>()
                                  : controlObj["interval"].as<unsigned long>();
    if (requested >= 1000 && requested <= 300000) {
      publishIntervalMs = requested;
      serialIntervalMs = requested;
      Serial.printf("[LOG] Interval updated to %lu ms\n", requested);
    }
  }

  if (controlObj["collecting"].is<bool>()) {
    isCollecting = controlObj["collecting"].as<bool>();
    Serial.printf("[LOG] Collection %s\n", isCollecting ? "RESUMED" : "PAUSED");
  }
}

// --- Hardware & Config Helpers ---

void initializeSensor() {
  if (!wireInitialized) {
    Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
    wireInitialized = true;
  }
  sensorReady = bme.begin(BME280_I2C_ADDRESS, &Wire) || bme.begin(0x77, &Wire);
  Serial.println(sensorReady ? "[LOG] BME280 sensor initialized."
                             : "[LOG] BME280 not found, check wiring (3.3V, SDA=21, SCL=22). Will retry.");
}

void loadConfig() {
  prefs.begin("monitor", true);
  if (prefs.isKey("server")) {
    prefs.getString("server", config.mqtt_server, sizeof(config.mqtt_server));
    prefs.getString("port", config.mqtt_port, sizeof(config.mqtt_port));
    prefs.getString("user", config.mqtt_user, sizeof(config.mqtt_user));
    prefs.getString("pass", config.mqtt_password, sizeof(config.mqtt_password));
    prefs.getString("http_url", config.http_url, sizeof(config.http_url));
    prefs.getString("id", config.device_id, sizeof(config.device_id));
  }
  prefs.end();
}

void saveConfig() {
  prefs.begin("monitor", false);
  prefs.putString("server", config.mqtt_server);
  prefs.putString("port", config.mqtt_port);
  prefs.putString("user", config.mqtt_user);
  prefs.putString("pass", config.mqtt_password);
  prefs.putString("http_url", config.http_url);
  prefs.putString("id", config.device_id);
  prefs.end();
  Serial.println("[LOG] Configuration saved.");
}

void saveConfigCallback() {
  shouldSaveConfig = true;
}

void checkResetButton() {
  if (digitalRead(RESET_PIN) == HIGH) {
    resetPressedAt = 0;
  } else if (resetPressedAt == 0) {
    resetPressedAt = millis();
  } else if (millis() - resetPressedAt > 3000) {
    Serial.println("[LOG] Clearing settings and restarting...");
    wifiManager.resetSettings();
    prefs.begin("monitor", false);
    prefs.clear();
    prefs.end();
    ESP.restart();
  }
}

void connectToMQTT() {
  if (strlen(config.mqtt_server) == 0) return;

  Serial.printf("[LOG] Connecting to MQTT broker: %s\n", config.mqtt_server);
  String clientId = String(config.device_id) + "_" + WiFi.macAddress();
  String statusTopic = "sensors/" + String(config.device_id) + "/status";
  String controlTopic = "sensors/" + String(config.device_id) + "/control";
  const char* user = strlen(config.mqtt_user) > 0 ? config.mqtt_user : nullptr;
  const char* pass = user ? config.mqtt_password : nullptr;

  bool connected = mqttClient.connect(clientId.c_str(), user, pass,
                                      statusTopic.c_str(), 0, true, "offline");
  if (connected) {
    Serial.println("[LOG] MQTT connected!");
    mqttClient.publish(statusTopic.c_str(), "online", true);
    mqttClient.subscribe(controlTopic.c_str());
  } else {
    Serial.printf("[LOG] MQTT connection failed, rc=%d\n", mqttClient.state());
  }
}

void postJsonToUrl(const String& url, const String& payload, const char* label, bool parseControl) {
  HTTPClient http;
  http.setTimeout(5000);

  bool began = false;
  if (url.startsWith("https://")) {
    WiFiClientSecure secureClient;
    secureClient.setInsecure(); // Pin CA cert for production HTTPS deployments
    began = http.begin(secureClient, url);
  } else {
    WiFiClient plainClient;
    began = http.begin(plainClient, url);
  }

  if (!began) {
    Serial.printf("[LOG] HTTP begin failed (%s)\n", label);
    lastHttpOk = false;
    return;
  }

  http.addHeader("Content-Type", "application/json");
  int code = http.POST(payload);
  lastHttpOk = (code >= 200 && code < 300);
  if (lastHttpOk) {
    Serial.printf("[LOG] HTTP %s OK (%d)\n", label, code);
    if (parseControl) {
      applyControlJson(http.getString());
    }
  } else {
    Serial.printf("[LOG] HTTP %s failed (%d)\n", label, code);
  }
  http.end();
}

void publishHttpReading(const String& payload) {
  String url = String(config.http_url) + "/api/sensors/" + String(config.device_id) + "/data";
  postJsonToUrl(url, payload, "reading", true);
}

void publishHttpStatus(const char* statusText) {
  JsonDocument doc;
  doc["status"] = statusText;
  doc["firmware"] = FIRMWARE_VERSION;
  String payload;
  serializeJson(doc, payload);
  String url = String(config.http_url) + "/api/sensors/" + String(config.device_id) + "/status";
  postJsonToUrl(url, payload, "status", false);
}

void pollHttpControl() {
  HTTPClient http;
  http.setTimeout(5000);
  String url = String(config.http_url) + "/api/devices/" + String(config.device_id) + "/control";

  bool began = false;
  if (url.startsWith("https://")) {
    WiFiClientSecure secureClient;
    secureClient.setInsecure();
    began = http.begin(secureClient, url);
  } else {
    WiFiClient plainClient;
    began = http.begin(plainClient, url);
  }

  if (!began) return;
  int code = http.GET();
  if (code >= 200 && code < 300) {
    applyControlJson(http.getString());
  }
  http.end();
}

int getWifiSignalPercent() {
  if (WiFi.status() != WL_CONNECTED) return 0;
  int rssi = WiFi.RSSI();
  if (rssi <= -100) return 0;
  if (rssi >= -50) return 100;
  return 2 * (rssi + 100);
}

String getSensorDataJson() {
  if (!sensorReady) return "";

  float temp = bme.readTemperature();
  float hum = bme.readHumidity();
  float press = bme.readPressure() / 100.0F;

  if (isnan(temp) || isnan(hum) || isnan(press) || press <= 0.0F) {
    Serial.println("[LOG] Failed to read valid data from BME280 sensor!");
    sensorReady = false;
    return "";
  }

  JsonDocument doc;
  doc["deviceId"] = config.device_id;
  doc["timestamp"] = millis();
  doc["temperature"] = round(temp * 100.0F) / 100.0F;
  doc["humidity"] = round(hum * 100.0F) / 100.0F;
  doc["pressure"] = round(press * 100.0F) / 100.0F;
  doc["firmware"] = FIRMWARE_VERSION;
  if (WiFi.status() == WL_CONNECTED) {
    doc["signal"] = getWifiSignalPercent();
  }

  String payload;
  serializeJson(doc, payload);
  return payload;
}

// --- Web Server Handlers ---

void handleRoot() {
  String html = R"rawliteral(
  <!DOCTYPE html><html><head><title>ESP32 Monitor</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>body{font-family:Arial, sans-serif; text-align:center; margin: 20px;} h1{color:#007bff;}</style>
  </head><body><h1>ESP32 Environmental Monitor</h1>
  <div id="status">Loading...</div>
  <p><button onclick="location.reload()">Refresh</button></p>
  <script>
  function updateStatus(){fetch("/status").then(r=>r.json()).then(d=>{
    let s = "<h2>Status</h2>";
    s += "<p><strong>WiFi:</strong> " + (d.wifi_connected ? "Connected ("+d.ip+", "+d.signal+"%)" : "Disconnected") + "</p>";
    s += "<p><strong>Sensor:</strong> " + (d.sensor_ready ? "BME280 OK" : "Not found") + "</p>";
    s += "<p><strong>Collecting:</strong> " + (d.collecting ? "Active ("+(d.interval_ms/1000)+"s)" : "Paused") + "</p>";
    s += "<p><strong>MQTT:</strong> " + (d.mqtt_connected ? "Connected to "+d.mqtt_server : "Disconnected") + "</p>";
    s += "<p><strong>HTTP API:</strong> " + (d.http_url ? (d.http_ok ? "OK ("+d.http_url+")" : "Configured ("+d.http_url+")") : "Disabled") + "</p>";
    s += "<p><strong>Device ID:</strong> " + d.device_id + "</p>";
    s += "<p><strong>Uptime:</strong> " + d.uptime + "s</p>";
    document.getElementById("status").innerHTML=s;
  })}
  setInterval(updateStatus, 3000); window.onload=updateStatus;
  </script></body></html>)rawliteral";
  server.send(200, "text/html", html);
}

void handleStatus() {
  server.send(200, "application/json", getStatusJson());
}

String getStatusJson() {
  JsonDocument doc;
  doc["wifi_connected"] = (WiFi.status() == WL_CONNECTED);
  doc["ip"] = WiFi.localIP().toString();
  doc["signal"] = getWifiSignalPercent();
  doc["sensor_ready"] = sensorReady;
  doc["collecting"] = isCollecting;
  doc["interval_ms"] = publishIntervalMs;
  doc["mqtt_connected"] = mqttClient.connected();
  doc["mqtt_server"] = config.mqtt_server;
  doc["http_url"] = config.http_url;
  doc["http_ok"] = lastHttpOk;
  doc["device_id"] = config.device_id;
  doc["firmware"] = FIRMWARE_VERSION;
  doc["uptime"] = millis() / 1000;
  doc["free_heap"] = ESP.getFreeHeap();
  String result;
  serializeJson(doc, result);
  return result;
}
