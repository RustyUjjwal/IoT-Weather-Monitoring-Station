# ESP32 IoT Environmental Monitoring System

A comprehensive IoT solution for environmental monitoring using **ESP32**, **BME280 sensor**, and **MQTT communication**, with a Python backend for data logging, alerting, and WebSocket broadcasting.

## 🌟 Features

- **Real-time Monitoring**: Temperature, humidity, and pressure sensing
- **WiFi Connectivity**: ESP32 with built-in WiFi
- **MQTT Communication**: Reliable data transmission
- **Backend Server**: Python broker with SQLite database & WebSocket support
- **Web Dashboard**: Real-time visualization (via WebSockets)
- **Alert System**: Configurable thresholds
- **Data Logging**: SQLite database for historical storage
- **WiFi Manager**: Captive portal for WiFi/MQTT setup

## 📋 Hardware Requirements

### Main Components
- **ESP32 Development Board** (e.g., ESP32 DevKit V1)
- **BME280** (I2C) – Environmental sensor
- **Breadboard/PCB + Jumper Wires**
- **USB Cable & Power Supply**

### Optional
- **OLED Display**
- **Battery Pack**
- **Enclosure**

## 🔌 Hardware Connections

### ESP32 to BME280 (I2C)
```
BME280    ESP32
VCC   ->  3.3V
GND   ->  GND
SDA   ->  GPIO21
SCL   ->  GPIO22
```

### ESP32 Control Pins
- Built-in LED: GPIO2  
- Reset Trigger: GPIO0  

## 🚀 Quick Start

### 1. MQTT broker (on your PC)
Install [Mosquitto](https://mosquitto.org/download/), then run `mosquitto -c mosquitto.conf -v`.
This config has no password, so use it only on a trusted network. Allow ports 1883 and 8765 through the firewall.

### 2. Backend
```bash
bash install.sh
source venv/bin/activate
python3 iot_mqtt_broker.py
```
On Windows: `pip install -r requirements.txt`, then `python iot_mqtt_broker.py`.

### 3. Firmware
- Arduino IDE: keep the `.ino` and `config.h` in a folder named `ESP32_IoT_Environmental_Monitor`. Install the esp32 board package and the libraries WiFiManager, PubSubClient, ArduinoJson, Adafruit BME280 and Adafruit Unified Sensor.
- PlatformIO: `platformio.ini` is included.

On first boot, join `ESP32_IoT_Config` (password `config123`), open `http://192.168.4.1` and enter your WiFi and your PC's LAN IP as the MQTT server.
To reset settings, hold BOOT for 3 seconds while the board is running.

### 4. Dashboard
Open `dashboard.html` in a browser on the PC. From another device, open it as `dashboard.html?host=<PC IP>`.

## 📊 Data Format

### MQTT Topics
```
sensors/{device_id}/data     - Sensor readings
sensors/{device_id}/status   - Device status
```

### Example JSON Payload
```json
{
  "deviceId": "ESP32_001",
  "timestamp": 1692297240000,
  "temperature": 23.5,
  "humidity": 65.2,
  "pressure": 1013.25,
  "firmware": "v3.0.0-ESP32"
}
```

## 🔧 Configuration Options (config.h)

- **WiFi Config Portal**: SSID, password via captive portal  
- **MQTT**: Broker, port, buffer size  
- **Intervals**: Publish every 10s, reconnect every 30s  
- **Pins**: SDA=21, SCL=22, LED=2  

## 📈 Monitoring and Alerts
- Alerts for temperature, humidity, pressure thresholds (extendable).
- Data stored in SQLite (`sensor_data`, `device_status`, `alerts`).

## 📚 Code Structure
- `ESP32_IoT_Environmental_Monitor.ino` – ESP32 firmware
- `config.h` – Centralized configuration
- `iot_mqtt_broker.py` – Python MQTT broker + WebSocket server
- `install.sh` – Backend setup script
- `requirements.txt` – Python dependencies

## 🛠 Development
- Add sensors by extending `config.h` and firmware `getSensorDataJson()`.
- Customize MQTT topics in firmware + Python broker.
- Extend dashboard via WebSocket API.

## 📄 License
Open-source under the MIT License.

## 🎯 Future Enhancements
- Multi-device dashboards
- Cloud integration (AWS IoT, Azure IoT, etc.)
- LoRaWAN support
- Predictive analytics with ML
