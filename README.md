# ESP32 IoT Environmental Monitoring Station

![ESP32](https://img.shields.io/badge/Board-ESP32-E7352C) ![BME280](https://img.shields.io/badge/Sensor-BME280-00979D) ![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933) ![MQTT](https://img.shields.io/badge/Protocol-MQTT-660066) ![WebSocket](https://img.shields.io/badge/Realtime-WebSocket-4285F4) ![License](https://img.shields.io/badge/License-MIT-green)

A full-stack environmental telemetry platform for **ESP32** boards paired with a **BME280** I²C sensor. Features a **Classic Operator Console** web dashboard (sticky control sidebar + read-only telemetry canvas), an Express + WebSocket backend with atomic file-backed JSON persistence, a built-in MQTT bridge, bidirectional Web Serial USB & Serial Monitor support, hardware-free demo simulation, and ESP32 firmware plus Python companion broker scripts.

![System Architecture & Two-Way Pipeline](figures/workflow.webp)

## Features

- **Classic Operator Console Layout**: Slim sticky top bar (live/demo/idle status, **Start Demo**, **Connect USB**, light/dark icon toggle), sticky left **Control Panel** sidebar, and read-only main telemetry canvas with KPI peak readouts and derived metric strips.
- **Multi-Source Telemetry & Idle Start**: Direct USB Serial (115200 baud), HTTP REST ingestion, live WebSocket streaming (`/ws` or `?host=<PC IP>`), built-in **MQTT Bridge** (`mqtt://`, `mqtts://`, `ws://`, `wss://`), and a top-bar **Demo Simulator** (`ESP32_DEMO`).
- **Interactive Historical Chart**: Switchable view tabs (**All Channels**, **Temperature**, **Humidity**, **Pressure**, **Dew Point**) with smooth area fills on focused views, time ranges (`1H`, `6H`, `24H`, `7D`), per-channel mean/min/max summary strip, peak min/max markers, and a **Clear** action.
- **Bidirectional Serial Monitor**: Integrated `Telemetry` / `Serial` console tabs with selectable baud rates (`9600–921600`), line endings (`NL`/`CRLF`/`CR`/`None`), `RX`/`TX`/`SYS` logging, command history, auto-scroll toggle, clear, and `.log` export.
- **Multi-Device Monitoring & Node Health**: Switch between all devices or individual ESP32 nodes with live `ONLINE` / `STALE` / `OFFLINE` / `PAUSED` health status, packet-age tracking, and a **Hardware Reference** modal.
- **Derived Weather Metrics, Calibration & Range Envelope**: Real-time dew point, heat index, and barometric altitude with editable **QNH sea-level reference pressure** (`850–1100 hPa`), instant **`°C / °F` unit toggle**, and visual operating range meters with barometric trend.
- **Configurable Alerts & Exports**: Editable warning **and** critical bounds (`critical_min <= min < max <= critical_max`), deduplication, recovery re-alerting, acknowledge/clear controls, optional desktop notifications, and **JSON / CSV** exports.
- **Persistent Local Storage**: Atomic JSON persistence (`DATA_DIR/telemetry.json`, default `./data/telemetry.json`) survives server restarts.

## Project Structure

```
.
├── server.js                      # Express + WebSocket + MQTT bridge backend
├── dashboard/
│   ├── index.html                 # Classic Operator Console dashboard
│   ├── style.css                  # Light/dark instrument slate theme (Manrope & IBM Plex Mono)
│   └── app.js                     # Telemetry connectors, Serial Monitor, Chart.js, alerts, exports
├── figures/
│   ├── workflow.webp              # System architecture & two-way pipeline
│   ├── connectiondia.webp         # Wiring schematic (ESP32 + BME280)
│   ├── esppinlayout.webp          # ESP32 DevKit V1 pinout reference
│   ├── flowchart.webp             # Firmware boot sequence & runtime loop
│   ├── apinmessageworking.webp    # REST API, MQTT, WebSocket & Serial reference
│   └── telemetryanalytics.webp    # Alert bands, weather formulas & node health model
├── hardware code and linking/
│   ├── ESP32_IoT_Environmental_Monitor.ino  # ESP32 firmware (v3.2.0)
│   ├── config.h                   # Firmware configuration & pins
│   ├── platformio.ini             # PlatformIO config (ArduinoJson v7)
│   ├── iot_mqtt_broker.py         # Optional standalone Python MQTT + SQLite + WS broker
│   ├── requirements.txt           # Python dependencies
│   ├── mosquitto.conf             # Local Mosquitto TCP (1883) + WS (9001) config
│   └── install.sh                 # Companion backend setup script
├── tests/
│   └── extreme.test.js            # End-to-end backend, MQTT, concurrency & persistence tests
├── .env.example                   # Optional environment variable template
└── package.json
```

## Quick Start

### 1. Run the Dashboard & Node Backend

```bash
git clone https://github.com/RustyUjjwal/iot-weather-monitoring.git
cd iot-weather-monitoring
npm install
npm start
```

Open `http://localhost:3000`. Click **Start Demo** in the top bar for hardware-free testing, **Connect USB** (Chrome/Edge in a top-level tab) for direct ESP32 serial JSON & the **Serial** monitor tab, or **MQTT** in the Control Panel to bridge a local Mosquitto or cloud broker.

Optional environment variables (see `.env.example`):
- `PORT` (default `3000`)
- `DATA_DIR` (default `./data`)
- `MQTT_BROKER_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `MQTT_TOPIC_PREFIX`
- `TEMPERATURE_MIN`, `TEMPERATURE_MAX`, `HUMIDITY_MIN`, `HUMIDITY_MAX`, `PRESSURE_MIN`, `PRESSURE_MAX`

### 2. Wire the ESP32 + BME280 (I²C)

| BME280 | ESP32 |
|--------|-------|
| VCC    | 3.3V  |
| GND    | GND   |
| SDA    | GPIO21 |
| SCL    | GPIO22 |

Status LED: `GPIO2` · Reset WiFi config portal (hold 3s): `GPIO0`.

![ESP32 & BME280 Wiring Schematic](figures/connectiondia.webp)

![ESP32 DevKit V1 Pinout Reference](figures/esppinlayout.webp)

### 3. Flash Firmware

- **Arduino IDE**: Place `ESP32_IoT_Environmental_Monitor.ino` and `config.h` in a folder named `ESP32_IoT_Environmental_Monitor`. Install the ESP32 board package plus `WiFiManager`, `PubSubClient`, `ArduinoJson` (v7), `Adafruit BME280`, and `Adafruit Unified Sensor`.
- **PlatformIO**: Use `hardware code and linking/platformio.ini`.

On first boot, join `ESP32_IoT_Config` (password `config123`) and visit `http://192.168.4.1` to configure WiFi, MQTT broker, or HTTP endpoint.

![ESP32 Firmware Flow](figures/flowchart.webp)

### 4. Optional Standalone Python Broker

Terminal 1 (keeps running):
```bash
cd "hardware code and linking"
mosquitto -c mosquitto.conf -v
```

Terminal 2:
```bash
cd "hardware code and linking"
bash install.sh
source venv/bin/activate
python3 iot_mqtt_broker.py
```

Connect the web dashboard to it via `?host=<PC_IP>:8765`. Set `FORWARD_HTTP_URL` to also forward MQTT readings/status to the Node backend. The broker supports both `paho-mqtt` 1.x (pinned in `requirements.txt`) and 2.x.

## Key API Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/health` | Health status, reading/device counts, MQTT state |
| `GET` | `/api/sensors?deviceId=&limit=` | Query persisted telemetry readings |
| `POST` | `/api/sensors/:deviceId/data` | Ingest a validated reading (`temperature`, `humidity`, `pressure`) |
| `GET` | `/api/devices` | List devices with computed `health` (`online`/`stale`/`offline`/`paused`) and `ageSeconds` |
| `GET/PUT` | `/api/devices/:deviceId/control` | Read or update `publishIntervalMs` and `collecting` |
| `GET/PUT` | `/api/thresholds` | Read or update warning (`min`/`max`) and critical (`critical_min`/`critical_max`) bounds |
| `GET` | `/api/alerts` | List alerts (filterable by `deviceId`) |
| `POST` | `/api/alerts/:id/ack` | Acknowledge an alert |
| `DELETE` | `/api/alerts` | Clear alerts |
| `GET` | `/api/mqtt/status` | Bridge connection state and counters (never exposes password) |
| `POST` | `/api/mqtt/connect` | Connect to an MQTT/WebSocket broker |
| `POST` | `/api/mqtt/disconnect` | Disconnect the MQTT bridge |
| `POST` | `/api/mqtt/publish` | Publish to `{prefix}/{deviceId}/{data\|status\|control}` |

## MQTT Topics & Payload

```
sensors/{device_id}/data     # Telemetry JSON
sensors/{device_id}/status   # Online/offline status (LWT)
sensors/{device_id}/control  # Two-way interval & pause/resume commands
```

```json
{
  "deviceId": "ESP32_001",
  "temperature": 23.5,
  "humidity": 65.2,
  "pressure": 1013.25,
  "firmware": "v3.2.0-ESP32",
  "signal": 82,
  "battery": 94
}
```

![API, MQTT, WebSocket & Serial Protocol Reference](figures/apinmessageworking.webp)

![Alert Bands, Meteorological Formulas & Node Health Model](figures/telemetryanalytics.webp)

## Verification

```bash
npm run lint
npm run build
npm test
```

## Troubleshooting

| Problem | What to check |
|---------|---------------|
| `BME280 not found` | Power from 3.3V, SDA=GPIO21, SCL=GPIO22 |
| USB connection fails | Close the Serial Monitor; use desktop Chrome or Edge outside embedded frames |
| ESP32 does not reach MQTT | Set your PC's LAN IP in the setup portal; allow port 1883 |
| WiFi settings are wrong | Hold BOOT for 3 s to clear them |

## Security Note

The API and the sample Mosquitto config have no authentication. Use them only on a trusted private network.

## License

MIT — see `LICENSE`.
