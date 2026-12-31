#!/usr/bin/env python3
"""
ESP32 IoT Environmental Monitoring Broker (Updated)
- Connects to local MQTT broker (e.g., Mosquitto on port 1883)
- Validates sensor payloads (rejects bool/NaN/Infinity/out-of-bounds values)
- Persists readings, device status, control settings, thresholds, and alerts in SQLite
- Supports warning + critical alert escalation, recovery re-alerting, ack, and clear
- Broadcasts live events over WebSockets compatible with dashboard/app.js
- Supports two-way control publishing to {prefix}/{device_id}/control
- Optionally forwards MQTT readings/status to the hosted dashboard HTTP API
"""

import asyncio
import datetime
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import re
import signal
import sqlite3
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

import paho.mqtt.client as mqtt
import websockets

# --- Configuration (override via environment variables) ---
MQTT_BROKER = os.getenv("MQTT_BROKER", "localhost")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_USERNAME = os.getenv("MQTT_USERNAME") or None
MQTT_PASSWORD = os.getenv("MQTT_PASSWORD") or None
MQTT_TOPIC_PREFIX = os.getenv("MQTT_TOPIC_PREFIX", "sensors").strip("/") or "sensors"

WEBSOCKET_HOST = os.getenv("WEBSOCKET_HOST", "0.0.0.0")
WEBSOCKET_PORT = int(os.getenv("WEBSOCKET_PORT", "8765"))
DATABASE_PATH = os.getenv("DATABASE_PATH", "iot_sensor_data.db")
LOG_FILE = os.getenv("LOG_FILE", "iot_system.log")

# Optional: forward readings & status to hosted dashboard (e.g. https://your-app-url)
FORWARD_HTTP_URL = (os.getenv("FORWARD_HTTP_URL") or "").strip().rstrip("/")

DEFAULT_THRESHOLDS: Dict[str, Dict[str, float]] = {
    "temperature": {
        "min": float(os.getenv("TEMPERATURE_MIN") or "18.0"),
        "max": float(os.getenv("TEMPERATURE_MAX") or "28.0"),
        "critical_min": 15.0,
        "critical_max": 35.0,
    },
    "humidity": {
        "min": float(os.getenv("HUMIDITY_MIN") or "40.0"),
        "max": float(os.getenv("HUMIDITY_MAX") or "80.0"),
        "critical_min": 30.0,
        "critical_max": 90.0,
    },
    "pressure": {
        "min": float(os.getenv("PRESSURE_MIN") or "995.0"),
        "max": float(os.getenv("PRESSURE_MAX") or "1015.0"),
        "critical_min": 980.0,
        "critical_max": 1030.0,
    },
}

PHYSICAL_BOUNDS: Dict[str, Tuple[float, float]] = {
    "temperature": (-273.15, 200.0),
    "humidity": (0.0, 100.0),
    "pressure": (0.0, 2000.0),
}

DEFAULT_INTERVAL_MS = 10000
MAX_ALERTS_IN_MEMORY = 300
CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

# --- Logging with rotation ---
log_formatter = logging.Formatter("%(asctime)s - %(levelname)s - %(message)s")
file_handler = RotatingFileHandler(LOG_FILE, maxBytes=2 * 1024 * 1024, backupCount=3)
file_handler.setFormatter(log_formatter)
stream_handler = logging.StreamHandler(sys.stdout)
stream_handler.setFormatter(log_formatter)

logging.basicConfig(level=logging.INFO, handlers=[file_handler, stream_handler])
logger = logging.getLogger("iot_mqtt_broker")

CONNECTED_CLIENTS = set()


# --- Pure validation & parsing helpers ---
def sanitize_text(value: Any, max_len: int) -> str:
    return CTRL_CHAR_RE.sub("", str(value if value is not None else "")).strip()[:max_len]


def is_valid_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def clamp_percent(value: Any) -> Optional[int]:
    if not is_valid_number(value):
        return None
    return max(0, min(100, round(float(value))))


def reject_json_constant(token: str):
    raise ValueError(f"Invalid JSON numeric constant: {token}")


def parse_json_strict(text: str) -> Any:
    return json.loads(text, parse_constant=reject_json_constant)


def parse_topic(topic: str, prefix: str = MQTT_TOPIC_PREFIX) -> Optional[Tuple[str, str]]:
    """Strictly match {prefix}/{device_id}/{channel}."""
    prefix_parts = prefix.split("/")
    topic_parts = topic.split("/")
    if len(topic_parts) != len(prefix_parts) + 2:
        return None
    if topic_parts[: len(prefix_parts)] != prefix_parts:
        return None
    device_id = sanitize_text(topic_parts[len(prefix_parts)], 64)
    channel = topic_parts[len(prefix_parts) + 1]
    if not device_id or channel not in ("data", "status"):
        return None
    return device_id, channel


def validate_reading(data: Any) -> bool:
    if not isinstance(data, dict):
        return False
    for key, (low, high) in PHYSICAL_BOUNDS.items():
        val = data.get(key)
        if not is_valid_number(val) or not (low <= float(val) <= high):
            return False
    return True


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def forward_http_post(url: str, payload: Dict[str, Any]) -> None:
    """Optionally forward readings/status to the hosted dashboard HTTP API."""
    if not url or not (url.startswith("http://") or url.startswith("https://")):
        return
    try:
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp.read()
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        logger.warning("HTTP forward failed (%s): %s", url, exc)


async def broadcast_event(payload: Dict[str, Any]) -> None:
    if not CONNECTED_CLIENTS:
        return
    websockets.broadcast(CONNECTED_CLIENTS, json.dumps(payload))


class IoTDataProcessor:
    def __init__(self, loop: asyncio.AbstractEventLoop):
        self.loop = loop
        self.db_lock = threading.Lock()
        self.db_connection: Optional[sqlite3.Connection] = None
        self.mqtt_client: Optional[mqtt.Client] = None
        self.active_alerts = set()
        self.thresholds = {k: dict(v) for k, v in DEFAULT_THRESHOLDS.items()}

    # --- Database initialization & lightweight migration ---
    def initialize_database(self) -> None:
        with self.db_lock:
            self.db_connection = sqlite3.connect(DATABASE_PATH, check_same_thread=False)
            self.db_connection.row_factory = sqlite3.Row
            cur = self.db_connection.cursor()

            cur.execute("""
                CREATE TABLE IF NOT EXISTS sensor_data (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    temperature REAL NOT NULL,
                    humidity REAL NOT NULL,
                    pressure REAL NOT NULL,
                    signal INTEGER,
                    battery INTEGER,
                    firmware_version TEXT,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS device_status (
                    device_id TEXT PRIMARY KEY,
                    last_seen TEXT NOT NULL,
                    status TEXT NOT NULL,
                    ip_address TEXT,
                    firmware_version TEXT,
                    signal INTEGER,
                    battery INTEGER,
                    publish_interval_ms INTEGER DEFAULT 10000,
                    collecting INTEGER DEFAULT 1,
                    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS alerts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    alert_type TEXT NOT NULL,
                    message TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    acknowledged INTEGER DEFAULT 0,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS thresholds (
                    sensor TEXT PRIMARY KEY,
                    min_val REAL NOT NULL,
                    max_val REAL NOT NULL,
                    critical_min REAL NOT NULL,
                    critical_max REAL NOT NULL
                )
            """)

            # Upgrade older DB schemas safely
            self._ensure_column(cur, "sensor_data", "signal", "INTEGER")
            self._ensure_column(cur, "sensor_data", "battery", "INTEGER")
            self._ensure_column(cur, "device_status", "signal", "INTEGER")
            self._ensure_column(cur, "device_status", "battery", "INTEGER")
            self._ensure_column(cur, "device_status", "publish_interval_ms", "INTEGER DEFAULT 10000")
            self._ensure_column(cur, "device_status", "collecting", "INTEGER DEFAULT 1")

            # Load or seed thresholds
            rows = cur.execute("SELECT * FROM thresholds").fetchall()
            if rows:
                for row in rows:
                    if row["sensor"] in self.thresholds:
                        self.thresholds[row["sensor"]] = {
                            "min": float(row["min_val"]),
                            "max": float(row["max_val"]),
                            "critical_min": float(row["critical_min"]),
                            "critical_max": float(row["critical_max"]),
                        }
            else:
                for sensor, cfg in self.thresholds.items():
                    cur.execute(
                        "INSERT OR REPLACE INTO thresholds (sensor, min_val, max_val, critical_min, critical_max) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (sensor, cfg["min"], cfg["max"], cfg["critical_min"], cfg["critical_max"]),
                    )

            self.db_connection.commit()
            logger.info("SQLite database initialized: %s", DATABASE_PATH)

    @staticmethod
    def _ensure_column(cur: sqlite3.Cursor, table: str, column: str, col_type: str) -> None:
        existing = {row["name"] for row in cur.execute(f"PRAGMA table_info({table})").fetchall()}
        if column not in existing:
            cur.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_type}")

    def schedule_broadcast(self, payload: Dict[str, Any]) -> None:
        asyncio.run_coroutine_threadsafe(broadcast_event(payload), self.loop)

    # --- MQTT setup & callbacks ---
    def setup_mqtt_client(self) -> None:
        client_id = f"python_broker_{os.getpid()}"
        callback_api = getattr(mqtt, "CallbackAPIVersion", None)
        if callback_api is not None:
            self.mqtt_client = mqtt.Client(callback_api.VERSION1, client_id=client_id)
        else:
            self.mqtt_client = mqtt.Client(client_id=client_id)
        if MQTT_USERNAME:
            self.mqtt_client.username_pw_set(MQTT_USERNAME, MQTT_PASSWORD)
        self.mqtt_client.on_connect = self.on_mqtt_connect
        self.mqtt_client.on_message = self.on_mqtt_message
        self.mqtt_client.on_disconnect = self.on_mqtt_disconnect
        self.mqtt_client.connect_async(MQTT_BROKER, MQTT_PORT, 60)
        logger.info("Connecting to MQTT broker %s:%s", MQTT_BROKER, MQTT_PORT)

    def on_mqtt_connect(self, client, userdata, flags, rc) -> None:
        if rc == 0:
            data_topic = f"{MQTT_TOPIC_PREFIX}/+/data"
            status_topic = f"{MQTT_TOPIC_PREFIX}/+/status"
            client.subscribe([(data_topic, 0), (status_topic, 0)])
            logger.info("Connected to MQTT broker; subscribed to %s, %s", data_topic, status_topic)
        else:
            logger.error("MQTT connection failed (code=%s)", rc)

    def on_mqtt_disconnect(self, client, userdata, rc) -> None:
        if rc != 0:
            logger.warning("Unexpected MQTT disconnect (code=%s); retrying...", rc)

    def on_mqtt_message(self, client, userdata, msg) -> None:
        try:
            parsed = parse_topic(msg.topic, MQTT_TOPIC_PREFIX)
            if not parsed:
                return
            device_id, channel = parsed
            payload_text = msg.payload.decode("utf-8", errors="replace").strip()
            if not payload_text:
                return

            if channel == "data":
                reading = self.process_sensor_data(device_id, payload_text)
                if reading:
                    self.schedule_broadcast(reading)
                    if FORWARD_HTTP_URL:
                        encoded_id = urllib.parse.quote(device_id, safe="")
                        threading.Thread(
                            target=forward_http_post,
                            args=(f"{FORWARD_HTTP_URL}/api/sensors/{encoded_id}/data", reading),
                            daemon=True,
                        ).start()
            elif channel == "status":
                status_record = self.process_device_status(device_id, payload_text)
                if status_record:
                    self.schedule_broadcast(status_record)
                    if FORWARD_HTTP_URL:
                        encoded_id = urllib.parse.quote(device_id, safe="")
                        threading.Thread(
                            target=forward_http_post,
                            args=(
                                f"{FORWARD_HTTP_URL}/api/sensors/{encoded_id}/status",
                                {
                                    "status": status_record["status"],
                                    "firmware": status_record.get("firmware_version"),
                                },
                            ),
                            daemon=True,
                        ).start()
        except Exception as exc:
            logger.error("Error handling MQTT message on %s: %s", msg.topic, exc)

    # --- Sensor processing & alert engine ---
    def process_sensor_data(self, device_id: str, payload_text: str) -> Optional[Dict[str, Any]]:
        try:
            raw = parse_json_strict(payload_text)
        except (json.JSONDecodeError, ValueError) as exc:
            logger.warning("Invalid JSON from %s: %s", device_id, exc)
            return None

        if not validate_reading(raw):
            logger.warning("Rejected invalid/out-of-bounds reading from %s: %s", device_id, payload_text)
            return None

        now_utc = utc_now_iso()
        now_ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
        firmware = sanitize_text(raw.get("firmware", "unknown"), 48) or "unknown"
        signal_pct = clamp_percent(raw.get("signal"))
        battery_pct = clamp_percent(raw.get("battery"))

        temperature = float(raw["temperature"])
        humidity = float(raw["humidity"])
        pressure = float(raw["pressure"])

        triggered_alerts = self._check_alerts(device_id, {
            "temperature": temperature,
            "humidity": humidity,
            "pressure": pressure,
        }, now_utc)

        with self.db_lock:
            assert self.db_connection is not None
            self.db_connection.execute(
                "INSERT INTO sensor_data (device_id, timestamp, temperature, humidity, pressure, signal, battery, firmware_version) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (device_id, now_utc, temperature, humidity, pressure, signal_pct, battery_pct, firmware),
            )
            self.db_connection.execute(
                "INSERT INTO device_status (device_id, last_seen, status, firmware_version, signal, battery, updated_at) "
                "VALUES (?, ?, 'online', ?, ?, ?, ?) "
                "ON CONFLICT(device_id) DO UPDATE SET "
                "last_seen=excluded.last_seen, status='online', firmware_version=excluded.firmware_version, "
                "signal=COALESCE(excluded.signal, device_status.signal), "
                "battery=COALESCE(excluded.battery, device_status.battery), "
                "updated_at=excluded.updated_at",
                (device_id, now_utc, firmware, signal_pct, battery_pct, now_utc),
            )
            self.db_connection.commit()

        reading: Dict[str, Any] = {
            "type": "reading",
            "source": "mqtt",
            "deviceId": device_id,
            "timestamp": now_ms,
            "temperature": temperature,
            "humidity": humidity,
            "pressure": pressure,
            "firmware": firmware,
            "alerts": triggered_alerts,
        }
        if signal_pct is not None:
            reading["signal"] = signal_pct
        if battery_pct is not None:
            reading["battery"] = battery_pct
        return reading

    def _check_alerts(self, device_id: str, values: Dict[str, float], now_utc: str) -> List[str]:
        active_messages: List[str] = []
        new_records: List[Dict[str, Any]] = []

        with self.db_lock:
            assert self.db_connection is not None
            for sensor in ("temperature", "humidity", "pressure"):
                cfg = self.thresholds[sensor]
                val = values[sensor]
                key_warn = (device_id, sensor, "warning")
                key_crit = (device_id, sensor, "critical")

                is_critical = val <= cfg["critical_min"] or val >= cfg["critical_max"]
                is_warning = not is_critical and (val <= cfg["min"] or val >= cfg["max"])

                if not is_critical and not is_warning:
                    self.active_alerts.discard(key_warn)
                    self.active_alerts.discard(key_crit)
                    continue

                severity = "critical" if is_critical else "warning"
                low, high = (cfg["critical_min"], cfg["critical_max"]) if is_critical else (cfg["min"], cfg["max"])
                message = f"{sensor} {val} outside {severity} range ({low} to {high})"
                active_messages.append(message)

                active_key = key_crit if is_critical else key_warn
                if active_key not in self.active_alerts:
                    self.active_alerts.discard(key_warn)
                    self.active_alerts.discard(key_crit)
                    self.active_alerts.add(active_key)
                    cur = self.db_connection.execute(
                        "INSERT INTO alerts (device_id, alert_type, message, severity, timestamp, acknowledged) "
                        "VALUES (?, ?, ?, ?, ?, 0)",
                        (device_id, sensor, message, severity, now_utc),
                    )
                    new_records.append({
                        "id": str(cur.lastrowid),
                        "device_id": device_id,
                        "alert_type": sensor,
                        "message": message,
                        "severity": severity,
                        "timestamp": now_utc,
                        "acknowledged": False,
                    })
                    logger.warning("ALERT [%s] %s: %s", severity.upper(), device_id, message)
            if new_records:
                self.db_connection.commit()

        for record in new_records:
            self.schedule_broadcast({"type": "alert", "alert": record})
        return active_messages

    def process_device_status(self, device_id: str, payload_text: str) -> Optional[Dict[str, Any]]:
        status = sanitize_text(payload_text, 32)
        if not status:
            return None
        now_utc = utc_now_iso()
        with self.db_lock:
            assert self.db_connection is not None
            self.db_connection.execute(
                "INSERT INTO device_status (device_id, last_seen, status, updated_at) "
                "VALUES (?, ?, ?, ?) "
                "ON CONFLICT(device_id) DO UPDATE SET "
                "last_seen=excluded.last_seen, status=excluded.status, updated_at=excluded.updated_at",
                (device_id, now_utc, status, now_utc),
            )
            row = self.db_connection.execute(
                "SELECT firmware_version, signal, battery FROM device_status WHERE device_id=?",
                (device_id,),
            ).fetchone()
            self.db_connection.commit()

        return {
            "type": "status",
            "source": "mqtt",
            "device_id": device_id,
            "last_seen": now_utc,
            "status": status,
            "firmware_version": row["firmware_version"] if row else None,
            "signal": row["signal"] if row else None,
            "battery": row["battery"] if row else None,
        }

    # --- Two-way WebSocket command handling ---
    def handle_ws_command(self, raw_text: str) -> None:
        try:
            msg = parse_json_strict(raw_text)
        except (json.JSONDecodeError, ValueError):
            return
        if not isinstance(msg, dict):
            return

        cmd = msg.get("cmd")
        if cmd == "control":
            device_id = sanitize_text(msg.get("deviceId"), 64)
            if not device_id:
                return
            interval_raw = msg.get("publishIntervalMs", msg.get("interval", DEFAULT_INTERVAL_MS))
            interval_ms = max(1000, min(300000, int(interval_raw))) if is_valid_number(interval_raw) else DEFAULT_INTERVAL_MS
            collecting = bool(msg.get("collecting", True))
            with self.db_lock:
                assert self.db_connection is not None
                self.db_connection.execute(
                    "UPDATE device_status SET publish_interval_ms=?, collecting=?, updated_at=? WHERE device_id=?",
                    (interval_ms, int(collecting), utc_now_iso(), device_id),
                )
                self.db_connection.commit()
            if self.mqtt_client:
                self.mqtt_client.publish(
                    f"{MQTT_TOPIC_PREFIX}/{device_id}/control",
                    json.dumps({"publishIntervalMs": interval_ms, "interval": interval_ms, "collecting": collecting}),
                )
            self.schedule_broadcast({
                "type": "control",
                "deviceId": device_id,
                "publishIntervalMs": interval_ms,
                "collecting": collecting,
            })

        elif cmd == "ack_alert":
            alert_id = sanitize_text(msg.get("id"), 32)
            if not alert_id.isdigit():
                return
            with self.db_lock:
                assert self.db_connection is not None
                self.db_connection.execute("UPDATE alerts SET acknowledged=1 WHERE id=?", (int(alert_id),))
                self.db_connection.commit()
            self.schedule_broadcast({"type": "alert_ack", "id": alert_id})

        elif cmd == "clear_alerts":
            device_id = sanitize_text(msg.get("deviceId", "all"), 64) or "all"
            with self.db_lock:
                assert self.db_connection is not None
                if device_id == "all":
                    self.db_connection.execute("DELETE FROM alerts")
                    self.active_alerts.clear()
                else:
                    self.db_connection.execute("DELETE FROM alerts WHERE device_id=?", (device_id,))
                    self.active_alerts = {k for k in self.active_alerts if k[0] != device_id}
                self.db_connection.commit()
            self.schedule_broadcast({"type": "alerts_cleared", "deviceId": device_id})

        elif cmd == "set_thresholds":
            incoming = msg.get("thresholds")
            if not isinstance(incoming, dict):
                return
            updated = False
            with self.db_lock:
                assert self.db_connection is not None
                for sensor in ("temperature", "humidity", "pressure"):
                    pair = incoming.get(sensor)
                    if not isinstance(pair, dict):
                        continue
                    current = self.thresholds[sensor]
                    values = [pair.get(k, current[k]) for k in ("critical_min", "min", "max", "critical_max")]
                    if not all(is_valid_number(v) for v in values):
                        continue
                    crit_low, low, high, crit_high = map(float, values)
                    if crit_low <= low < high <= crit_high:
                        current.update(min=low, max=high, critical_min=crit_low, critical_max=crit_high)
                        self.db_connection.execute(
                            "UPDATE thresholds SET min_val=?, max_val=?, critical_min=?, critical_max=? WHERE sensor=?",
                            (low, high, crit_low, crit_high, sensor),
                        )
                        updated = True
                if updated:
                    self.db_connection.commit()
            if updated:
                self.schedule_broadcast({"type": "thresholds", "thresholds": self.thresholds})

    def start_mqtt_thread(self) -> None:
        self.setup_mqtt_client()
        assert self.mqtt_client is not None
        self.mqtt_client.loop_start()

    def close(self) -> None:
        if self.mqtt_client:
            try:
                self.mqtt_client.loop_stop()
                self.mqtt_client.disconnect()
            except Exception:
                pass
        with self.db_lock:
            if self.db_connection:
                self.db_connection.close()
                self.db_connection = None
        logger.info("Broker shut down cleanly.")


async def main_async() -> None:
    loop = asyncio.get_running_loop()
    processor = IoTDataProcessor(loop)
    processor.initialize_database()
    processor.start_mqtt_thread()

    stop_event = asyncio.Event()

    def _request_shutdown():
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _request_shutdown)
        except NotImplementedError:
            pass  # Windows event loop fallback

    async def register_client(websocket):
        CONNECTED_CLIENTS.add(websocket)
        logger.info("WebSocket client connected: %s", websocket.remote_address)
        try:
            async for message in websocket:
                if isinstance(message, str):
                    processor.handle_ws_command(message)
        except websockets.ConnectionClosed:
            pass
        finally:
            CONNECTED_CLIENTS.discard(websocket)
            logger.info("WebSocket client disconnected: %s", websocket.remote_address)

    try:
        async with websockets.serve(register_client, WEBSOCKET_HOST, WEBSOCKET_PORT, max_size=65536):
            logger.info("WebSocket server running on ws://%s:%s", WEBSOCKET_HOST, WEBSOCKET_PORT)
            if FORWARD_HTTP_URL:
                logger.info("HTTP forwarding enabled -> %s", FORWARD_HTTP_URL)
            await stop_event.wait()
    finally:
        processor.close()


def main() -> None:
    print("=========================================")
    print("ESP32 IoT Environmental MQTT Broker v3.2")
    print("=========================================")
    try:
        asyncio.run(main_async())
    except KeyboardInterrupt:
        logger.info("Shutting down.")


if __name__ == "__main__":
    main()
