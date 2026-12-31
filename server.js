import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import mqtt from 'mqtt';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'telemetry.json');

const MAX_READINGS = 5000;
const MAX_ALERTS = 300;
const DEFAULT_CONTROL = { publishIntervalMs: 10000, collecting: true };
const ALLOWED_MQTT_PROTOCOLS = new Set(['mqtt:', 'mqtts:', 'ws:', 'wss:']);
const SENSOR_BOUNDS = {
  temperature: { min: -273.15, max: 200 },
  humidity: { min: 0, max: 100 },
  pressure: { min: 0, max: 2000 },
};

const DEFAULT_THRESHOLDS = {
  temperature: {
    min: Number(process.env.TEMPERATURE_MIN || 18.0),
    max: Number(process.env.TEMPERATURE_MAX || 28.0),
    critical_min: 15.0,
    critical_max: 35.0,
  },
  humidity: {
    min: Number(process.env.HUMIDITY_MIN || 40.0),
    max: Number(process.env.HUMIDITY_MAX || 80.0),
    critical_min: 30.0,
    critical_max: 90.0,
  },
  pressure: {
    min: Number(process.env.PRESSURE_MIN || 995.0),
    max: Number(process.env.PRESSURE_MAX || 1015.0),
    critical_min: 980.0,
    critical_max: 1030.0,
  },
};

// Persistent store (JSON file on disk, survives server restarts)
let thresholds = structuredClone(DEFAULT_THRESHOLDS);
let sensorReadings = [];
let deviceStatus = new Map();
let deviceControls = new Map();
let alerts = [];
const activeAlerts = new Set();
let saveTimer = null;

// MQTT Bridge state
let mqttClient = null;
const mqttState = {
  connected: false,
  connecting: false,
  brokerUrl: '',
  username: '',
  topicPrefix: (process.env.MQTT_TOPIC_PREFIX || 'sensors').replace(/^\/+|\/+$/g, '') || 'sensors',
  lastError: null,
  messagesReceived: 0,
  messagesPublished: 0,
  lastMessageAt: null,
};

function sanitizeDeviceId(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned;
}

function isValidMqttDeviceId(deviceId) {
  return Boolean(deviceId) && !/[\/#+]/.test(deviceId);
}

function isValidReadingPayload(body) {
  if (!body || typeof body !== 'object') return false;
  const { temperature, humidity, pressure } = body;
  if (
    typeof temperature !== 'number' || !Number.isFinite(temperature) ||
    typeof humidity !== 'number' || !Number.isFinite(humidity) ||
    typeof pressure !== 'number' || !Number.isFinite(pressure)
  ) {
    return false;
  }
  // Enforce physically plausible bounds
  if (temperature < -273.15 || temperature > 200) return false;
  if (humidity < 0 || humidity > 100) return false;
  if (pressure < 0 || pressure > 2000) return false;
  return true;
}

function loadStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) return;
    const raw = fs.readFileSync(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.sensorReadings)) {
      sensorReadings = parsed.sensorReadings
        .filter((r) => r && typeof r === 'object' && isValidReadingPayload(r))
        .slice(-MAX_READINGS);
    }
    if (Array.isArray(parsed.alerts)) {
      alerts = parsed.alerts
        .filter((a) => a && typeof a === 'object' && typeof a.id === 'string')
        .slice(0, MAX_ALERTS);
    }
    if (parsed.deviceStatus && typeof parsed.deviceStatus === 'object' && !Array.isArray(parsed.deviceStatus)) {
      deviceStatus = new Map(
        Object.entries(parsed.deviceStatus).filter(([, v]) => v && typeof v === 'object')
      );
    }
    if (parsed.deviceControls && typeof parsed.deviceControls === 'object' && !Array.isArray(parsed.deviceControls)) {
      deviceControls = new Map(
        Object.entries(parsed.deviceControls).filter(([, v]) => v && typeof v === 'object')
      );
    }
    if (parsed.thresholds && typeof parsed.thresholds === 'object' && !Array.isArray(parsed.thresholds)) {
      for (const sensor of ['temperature', 'humidity', 'pressure']) {
        const entry = parsed.thresholds[sensor];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const base = DEFAULT_THRESHOLDS[sensor];
        const phys = SENSOR_BOUNDS[sensor];
        const min = Number(entry.min);
        const max = Number(entry.max);
        const criticalMin = entry.critical_min !== undefined ? Number(entry.critical_min) : base.critical_min;
        const criticalMax = entry.critical_max !== undefined ? Number(entry.critical_max) : base.critical_max;
        if (
          Number.isFinite(min) && Number.isFinite(max) &&
          Number.isFinite(criticalMin) && Number.isFinite(criticalMax) &&
          criticalMin >= phys.min && criticalMax <= phys.max &&
          criticalMin <= min && min < max && max <= criticalMax
        ) {
          thresholds[sensor] = {
            min,
            max,
            critical_min: criticalMin,
            critical_max: criticalMax,
          };
        }
      }
    }
  } catch (err) {
    console.warn('Could not load persisted telemetry store, starting fresh:', err.message);
  }
}

function writeStoreSync() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = {
      savedAt: new Date().toISOString(),
      thresholds,
      sensorReadings: sensorReadings.slice(-MAX_READINGS),
      deviceStatus: Object.fromEntries(deviceStatus.entries()),
      deviceControls: Object.fromEntries(deviceControls.entries()),
      alerts: alerts.slice(0, MAX_ALERTS),
    };
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload));
    fs.renameSync(tmpPath, STORE_PATH);
  } catch (err) {
    console.warn('Failed to persist telemetry store:', err.message);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeStoreSync();
  }, 250);
}

function getDeviceControl(deviceId) {
  return deviceControls.get(deviceId) ?? { ...DEFAULT_CONTROL };
}

function computeDeviceHealth(lastSeenIso, control) {
  if (!lastSeenIso) return { health: 'offline', ageSeconds: null };
  const lastMs = new Date(lastSeenIso).getTime();
  if (!Number.isFinite(lastMs)) return { health: 'offline', ageSeconds: null };
  const ageMs = Math.max(0, Date.now() - lastMs);
  const ageSeconds = Math.round(ageMs / 1000);
  const intervalMs = Math.max(1000, Number(control?.publishIntervalMs) || DEFAULT_CONTROL.publishIntervalMs);
  if (control?.collecting === false) {
    return { health: 'paused', ageSeconds };
  }
  const staleAfterMs = Math.max(30000, intervalMs * 3);
  const offlineAfterMs = Math.max(120000, intervalMs * 8);
  if (ageMs >= offlineAfterMs) return { health: 'offline', ageSeconds };
  if (ageMs >= staleAfterMs) return { health: 'stale', ageSeconds };
  return { health: 'online', ageSeconds };
}

loadStore();

const app = express();
app.use(express.json({ limit: '256kb' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastMessage(payload) {
  const serialized = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(serialized);
    }
  }
}

wss.on('connection', (ws) => {
  ws.on('error', (err) => {
    console.warn('WebSocket client error:', err.message);
  });
  ws.on('message', () => {
    // Ignore client-sent garbage frames safely without crashing
  });
});

function checkSensorAlerts(deviceId, data) {
  const currentAlerts = [];
  for (const sensor of ['temperature', 'humidity', 'pressure']) {
    const cfg = thresholds[sensor];
    const value = data[sensor];
    const key = `${deviceId}:${sensor}`;
    const isCritical = value <= cfg.critical_min || value >= cfg.critical_max;
    const isWarning = !isCritical && (value <= cfg.min || value >= cfg.max);

    if (!isCritical && !isWarning) {
      // Clear both warning and critical flags on recovery so future spikes re-alert
      activeAlerts.delete(`${key}:warning`);
      activeAlerts.delete(`${key}:critical`);
      continue;
    }

    const severity = isCritical ? 'critical' : 'warning';
    const rangeText = isCritical
      ? `${cfg.critical_min} to ${cfg.critical_max}`
      : `${cfg.min} to ${cfg.max}`;
    const message = `${sensor} ${value} outside ${severity} range (${rangeText})`;
    currentAlerts.push(message);

    if (!activeAlerts.has(`${key}:${severity}`)) {
      activeAlerts.delete(`${key}:warning`);
      activeAlerts.delete(`${key}:critical`);
      activeAlerts.add(`${key}:${severity}`);

      const alertRecord = {
        id: crypto.randomUUID(),
        device_id: deviceId,
        alert_type: sensor,
        message,
        severity,
        timestamp: new Date().toISOString(),
        acknowledged: false,
      };
      alerts.unshift(alertRecord);
      if (alerts.length > MAX_ALERTS) alerts.pop();
      broadcastMessage({ type: 'alert', alert: alertRecord });
    }
  }
  return currentAlerts;
}

function ingestReading(deviceIdRaw, body, source = 'http') {
  const deviceId = sanitizeDeviceId(deviceIdRaw);
  if (!deviceId || !isValidReadingPayload(body)) return null;

  const { temperature, humidity, pressure, firmware, signal, battery } = body;
  const now = new Date();
  const control = getDeviceControl(deviceId);
  const reading = {
    type: 'reading',
    source,
    deviceId,
    timestamp: now.getTime(),
    temperature,
    humidity,
    pressure,
    firmware: typeof firmware === 'string' ? firmware.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 48) : 'unknown',
    ...(typeof signal === 'number' && Number.isFinite(signal)
      ? { signal: Math.max(0, Math.min(100, Math.round(signal))) }
      : {}),
    ...(typeof battery === 'number' && Number.isFinite(battery)
      ? { battery: Math.max(0, Math.min(100, Math.round(battery))) }
      : {}),
    alerts: checkSensorAlerts(deviceId, { temperature, humidity, pressure }),
  };

  sensorReadings.push(reading);
  if (sensorReadings.length > MAX_READINGS) sensorReadings.shift();

  deviceStatus.set(deviceId, {
    device_id: deviceId,
    last_seen: now.toISOString(),
    status: 'online',
    source,
    firmware_version: reading.firmware,
    signal: reading.signal,
    battery: reading.battery,
    control,
  });

  scheduleSave();
  broadcastMessage(reading);
  return { ...reading, control };
}

function ingestStatus(deviceIdRaw, statusRaw, firmwareRaw, source = 'http') {
  const deviceId = sanitizeDeviceId(deviceIdRaw);
  if (typeof statusRaw !== 'string') return null;
  const status = statusRaw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
  if (!deviceId || !status) return null;

  const prev = deviceStatus.get(deviceId) ?? {};
  const record = {
    type: 'status',
    source,
    device_id: deviceId,
    last_seen: new Date().toISOString(),
    status,
    firmware_version:
      typeof firmwareRaw === 'string'
        ? firmwareRaw.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 48)
        : prev.firmware_version,
    signal: prev.signal,
    battery: prev.battery,
    control: getDeviceControl(deviceId),
  };
  deviceStatus.set(deviceId, record);
  scheduleSave();
  broadcastMessage(record);
  return record;
}

// --- MQTT Bridge Helpers ---

function maskMqttUrlCredentials(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function getPublicMqttStatus() {
  return {
    connected: mqttState.connected,
    connecting: mqttState.connecting,
    brokerUrl: maskMqttUrlCredentials(mqttState.brokerUrl),
    username: mqttState.username,
    topicPrefix: mqttState.topicPrefix,
    lastError: mqttState.lastError,
    messagesReceived: mqttState.messagesReceived,
    messagesPublished: mqttState.messagesPublished,
    lastMessageAt: mqttState.lastMessageAt,
  };
}

function broadcastMqttStatus() {
  broadcastMessage({ type: 'mqtt_status', mqtt: getPublicMqttStatus() });
}

function validateMqttUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, error: 'Broker URL is required (e.g. wss://broker.hivemq.com:8884/mqtt or mqtt://192.168.1.100:1883).' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 256) {
    return { valid: false, error: 'Broker URL is too long.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_MQTT_PROTOCOLS.has(parsed.protocol)) {
      return { valid: false, error: 'Broker URL must use mqtt://, mqtts://, ws://, or wss://.' };
    }
    return { valid: true, url: trimmed };
  } catch {
    return { valid: false, error: 'Invalid MQTT broker URL format.' };
  }
}

function normalizeTopicPrefix(rawPrefix) {
  const cleaned = String(rawPrefix ?? 'sensors')
    .replace(/[\x00-\x1f\x7f#\+]/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || 'sensors';
}

function handleIncomingMqttMessage(topic, payloadBuf) {
  const prefixParts = mqttState.topicPrefix.split('/');
  const topicParts = topic.split('/');
  if (topicParts.length !== prefixParts.length + 2) return;
  for (let i = 0; i < prefixParts.length; i += 1) {
    if (topicParts[i] !== prefixParts[i]) return;
  }

  const deviceId = topicParts[prefixParts.length];
  const channel = topicParts[prefixParts.length + 1];
  const text = payloadBuf.toString('utf-8').trim();
  if (!deviceId || !text) return;

  mqttState.messagesReceived += 1;
  mqttState.lastMessageAt = new Date().toISOString();

  if (channel === 'data') {
    try {
      const parsed = JSON.parse(text);
      ingestReading(deviceId, parsed, 'mqtt');
    } catch {
      // Ignore malformed MQTT JSON safely
    }
  } else if (channel === 'status') {
    ingestStatus(deviceId, text, undefined, 'mqtt');
  }
}

function disconnectMqtt() {
  if (mqttClient) {
    const old = mqttClient;
    mqttClient = null;
    old.removeAllListeners();
    old.end(true);
  }
  mqttState.connected = false;
  mqttState.connecting = false;
  broadcastMqttStatus();
}

function connectMqtt({ brokerUrl, username = '', password = '', topicPrefix = 'sensors' }) {
  const check = validateMqttUrl(brokerUrl);
  if (!check.valid) return { ok: false, error: check.error };

  disconnectMqtt();

  mqttState.brokerUrl = check.url;
  mqttState.username = String(username ?? '').slice(0, 64);
  mqttState.topicPrefix = normalizeTopicPrefix(topicPrefix);
  mqttState.connecting = true;
  mqttState.connected = false;
  mqttState.lastError = null;
  broadcastMqttStatus();

  const options = {
    clientId: `iot_dashboard_${crypto.randomBytes(4).toString('hex')}`,
    connectTimeout: 8000,
    reconnectPeriod: 5000,
    clean: true,
  };
  if (mqttState.username) {
    options.username = mqttState.username;
    options.password = String(password ?? '');
  }

  const client = mqtt.connect(check.url, options);
  mqttClient = client;

  client.on('connect', () => {
    if (mqttClient !== client) return;
    mqttState.connected = true;
    mqttState.connecting = false;
    mqttState.lastError = null;
    const dataTopic = `${mqttState.topicPrefix}/+/data`;
    const statusTopic = `${mqttState.topicPrefix}/+/status`;
    client.subscribe([dataTopic, statusTopic], (err) => {
      if (err) {
        mqttState.lastError = `Subscribe failed: ${err.message}`;
      }
      broadcastMqttStatus();
    });
  });

  client.on('message', (topic, message) => {
    if (mqttClient !== client) return;
    handleIncomingMqttMessage(topic, message);
  });

  client.on('error', (err) => {
    if (mqttClient !== client) return;
    mqttState.lastError = err.message || 'MQTT connection error';
    mqttState.connecting = false;
    mqttState.connected = false;
    broadcastMqttStatus();
  });

  client.on('close', () => {
    if (mqttClient !== client) return;
    mqttState.connected = false;
    broadcastMqttStatus();
  });

  client.on('reconnect', () => {
    if (mqttClient !== client) return;
    mqttState.connecting = true;
    broadcastMqttStatus();
  });

  return { ok: true, mqtt: getPublicMqttStatus() };
}

function publishMqtt(topic, payloadObj) {
  if (!mqttClient || !mqttState.connected) {
    return { ok: false, error: 'MQTT bridge is not connected.' };
  }
  const message = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  mqttClient.publish(topic, message, { qos: 0 });
  mqttState.messagesPublished += 1;
  mqttState.lastMessageAt = new Date().toISOString();
  broadcastMqttStatus();
  return { ok: true, topic };
}

// --- REST API Routes ---

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    storage: 'file-backed-json',
    readingsCount: sensorReadings.length,
    devicesCount: deviceStatus.size,
    mqttConnected: mqttState.connected,
  });
});

app.get('/api/sensors', (req, res) => {
  const { deviceId, limit } = req.query;
  const parsedLimit = parseInt(String(limit ?? '200'), 10);
  const max = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(parsedLimit, MAX_READINGS)
    : 200;

  let results = sensorReadings;
  if (typeof deviceId === 'string' && deviceId.trim() && deviceId.trim() !== 'all') {
    const id = sanitizeDeviceId(deviceId);
    results = results.filter((entry) => entry.deviceId === id);
  }
  res.json(results.slice(-max));
});

app.post('/api/sensors/:deviceId/data', (req, res) => {
  const reading = ingestReading(req.params.deviceId, req.body, 'http');
  if (!reading) {
    return res.status(400).json({
      error: 'Valid deviceId and numeric temperature (-273.15..200), humidity (0..100), and pressure (0..2000) are required.',
    });
  }
  return res.status(201).json(reading);
});

app.get('/api/devices', (_req, res) => {
  const list = Array.from(deviceStatus.values()).map((dev) => {
    const control = getDeviceControl(dev.device_id);
    const { health, ageSeconds } = computeDeviceHealth(dev.last_seen, control);
    return {
      ...dev,
      health,
      ageSeconds,
      control,
    };
  });
  res.json(list);
});

app.post('/api/sensors/:deviceId/status', (req, res) => {
  const record = ingestStatus(req.params.deviceId, req.body?.status, req.body?.firmware, 'http');
  if (!record) {
    return res.status(400).json({ error: 'Valid deviceId and status are required.' });
  }
  return res.json(record);
});

app.get('/api/devices/:deviceId/control', (req, res) => {
  const deviceId = sanitizeDeviceId(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: 'Valid deviceId is required.' });
  res.json({ deviceId, ...getDeviceControl(deviceId) });
});

app.put('/api/devices/:deviceId/control', (req, res) => {
  const deviceId = sanitizeDeviceId(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: 'Valid deviceId is required.' });

  const prev = getDeviceControl(deviceId);
  const intervalRaw = req.body?.publishIntervalMs;
  const collectingRaw = req.body?.collecting;

  const publishIntervalMs =
    typeof intervalRaw === 'number' && Number.isFinite(intervalRaw)
      ? Math.max(1000, Math.min(300000, Math.round(intervalRaw)))
      : prev.publishIntervalMs;
  const collecting = typeof collectingRaw === 'boolean' ? collectingRaw : prev.collecting;

  const next = { publishIntervalMs, collecting, updatedAt: new Date().toISOString() };
  deviceControls.set(deviceId, next);

  const dev = deviceStatus.get(deviceId);
  if (dev) {
    deviceStatus.set(deviceId, { ...dev, control: next });
  }

  // Forward control updates to MQTT topic if connected and deviceId is topic-safe
  const mqttForwarded = mqttState.connected && isValidMqttDeviceId(deviceId)
    ? publishMqtt(`${mqttState.topicPrefix}/${deviceId}/control`, {
      publishIntervalMs,
      interval: publishIntervalMs,
      collecting,
    }).ok
    : false;

  scheduleSave();
  const payload = { type: 'control', deviceId, ...next, mqttForwarded };
  broadcastMessage(payload);
  res.json(payload);
});

// MQTT Bridge API
app.get('/api/mqtt/status', (_req, res) => {
  res.json(getPublicMqttStatus());
});

app.post('/api/mqtt/connect', (req, res) => {
  const { brokerUrl, username, password, topicPrefix } = req.body ?? {};
  const result = connectMqtt({ brokerUrl, username, password, topicPrefix });
  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }
  return res.status(202).json(result.mqtt);
});

app.post('/api/mqtt/disconnect', (_req, res) => {
  disconnectMqtt();
  res.json(getPublicMqttStatus());
});

app.post('/api/mqtt/publish', (req, res) => {
  const deviceId = sanitizeDeviceId(req.body?.deviceId);
  const channel = String(req.body?.channel ?? 'data').trim();
  const allowedChannels = new Set(['data', 'status', 'control']);
  if (!isValidMqttDeviceId(deviceId) || !allowedChannels.has(channel)) {
    return res.status(400).json({ error: 'Valid MQTT-safe deviceId (no /, #, +) and channel (data, status, or control) are required.' });
  }
  const topic = `${mqttState.topicPrefix}/${deviceId}/${channel}`;
  const result = publishMqtt(topic, req.body?.payload ?? {});
  if (!result.ok) {
    return res.status(409).json({ error: result.error });
  }
  return res.json(result);
});

// Thresholds persistence API
app.get('/api/thresholds', (_req, res) => {
  res.json(thresholds);
});

app.put('/api/thresholds', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Request body must be a JSON object.' });
  }

  const readFiniteField = (entry, field, fallback) => {
    if (entry[field] === undefined) return fallback;
    if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])) return NaN;
    return entry[field];
  };

  const next = structuredClone(thresholds);
  for (const sensor of ['temperature', 'humidity', 'pressure']) {
    if (body[sensor] === undefined) continue;
    const entry = body[sensor];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return res.status(400).json({ error: `Invalid threshold object for ${sensor}.` });
    }
    const prev = next[sensor];
    const phys = SENSOR_BOUNDS[sensor];
    const min = readFiniteField(entry, 'min', prev.min);
    const max = readFiniteField(entry, 'max', prev.max);
    const criticalMin = readFiniteField(entry, 'critical_min', prev.critical_min);
    const criticalMax = readFiniteField(entry, 'critical_max', prev.critical_max);

    if (
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      !Number.isFinite(criticalMin) ||
      !Number.isFinite(criticalMax) ||
      criticalMin < phys.min ||
      criticalMax > phys.max ||
      min >= max ||
      criticalMin > min ||
      max > criticalMax
    ) {
      return res.status(400).json({
        error: `Invalid threshold bounds for ${sensor}: require ${phys.min} <= critical_min <= min < max <= critical_max <= ${phys.max}.`,
      });
    }
    next[sensor] = {
      ...prev,
      min,
      max,
      critical_min: criticalMin,
      critical_max: criticalMax,
    };
  }

  thresholds = next;
  scheduleSave();
  broadcastMessage({ type: 'thresholds', thresholds });
  return res.json(thresholds);
});

// Alerts query, acknowledge, and clear
app.get('/api/alerts', (req, res) => {
  const { deviceId } = req.query;
  let results = alerts;
  if (typeof deviceId === 'string' && deviceId.trim() && deviceId.trim() !== 'all') {
    results = results.filter((a) => a.device_id === sanitizeDeviceId(deviceId));
  }
  res.json(results);
});

app.post('/api/alerts/:id/ack', (req, res) => {
  const id = String(req.params.id || '').trim();
  const found = alerts.find((a) => a.id === id);
  if (!found) return res.status(404).json({ error: 'Alert not found.' });
  found.acknowledged = true;
  scheduleSave();
  broadcastMessage({ type: 'alert_ack', id });
  res.json(found);
});

app.delete('/api/alerts', (req, res) => {
  const { deviceId } = req.query;
  if (typeof deviceId === 'string' && deviceId.trim() && deviceId.trim() !== 'all') {
    const id = sanitizeDeviceId(deviceId);
    alerts = alerts.filter((a) => a.device_id !== id);
    for (const sensor of ['temperature', 'humidity', 'pressure']) {
      activeAlerts.delete(`${id}:${sensor}:warning`);
      activeAlerts.delete(`${id}:${sensor}:critical`);
    }
    broadcastMessage({ type: 'alerts_cleared', deviceId: id });
  } else {
    alerts = [];
    activeAlerts.clear();
    broadcastMessage({ type: 'alerts_cleared', deviceId: 'all' });
  }
  scheduleSave();
  res.json({ cleared: true });
});

// Return JSON 404 for unknown API routes (never serve index.html)
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// Serve static dashboard
const dashboardDir = path.join(__dirname, 'dashboard');
app.use(express.static(dashboardDir));

app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(dashboardDir, 'index.html'));
});

// Clean JSON error handler (e.g. malformed JSON body or payload too large)
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large (max 256 KB).' });
  }
  if (err?.status === 400 || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  console.error('Unhandled server error:', err);
  return res.status(500).json({ error: 'Internal server error.' });
});

if (process.env.MQTT_BROKER_URL) {
  connectMqtt({
    brokerUrl: process.env.MQTT_BROKER_URL,
    username: process.env.MQTT_USERNAME || '',
    password: process.env.MQTT_PASSWORD || '',
    topicPrefix: process.env.MQTT_TOPIC_PREFIX || 'sensors',
  });
}

function shutdown() {
  disconnectMqtt();
  writeStoreSync();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`ESP32 IoT Weather Monitoring Station running at http://${HOST}:${PORT}`);
});
