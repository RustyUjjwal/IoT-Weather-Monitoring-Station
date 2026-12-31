#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "Setting up ESP32 IoT Python MQTT Broker..."

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 is not installed. Please install Python 3.9+ first." >&2
  exit 1
fi

if [ ! -d "venv" ]; then
  python3 -m venv venv
fi

# shellcheck disable=SC1091
source venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements.txt

echo ""
echo "Python dependencies installed successfully."

if command -v mosquitto >/dev/null 2>&1; then
  echo "Mosquitto detected. Start it with:"
  echo "  mosquitto -c mosquitto.conf -v"
else
  echo "Note: Mosquitto is not installed. Install it to run a local MQTT broker."
fi

echo ""
echo "Start the Python broker with:"
echo "  source venv/bin/activate"
echo "  python3 iot_mqtt_broker.py"
echo ""
echo "Optional — forward local MQTT readings to the hosted web dashboard:"
echo "  FORWARD_HTTP_URL=https://your-dashboard-url python3 iot_mqtt_broker.py"
