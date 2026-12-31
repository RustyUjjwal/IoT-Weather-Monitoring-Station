// app.js — ESP32 IoT Environmental Dashboard

const STORAGE_KEYS = {
    theme: 'theme',
    thresholds: 'esp32_thresholds_v1',
    selectedDevice: 'esp32_selected_device_v1',
    readingsCache: 'esp32_readings_cache_v1',
    tempUnit: 'esp32_temp_unit_v1',
    seaLevelHpa: 'esp32_qnh_hpa_v1',
    notificationsEnabled: 'esp32_notifications_v1',
    chartView: 'esp32_chart_view_v1',
};

const UnitUtils = {
    cToF(c) {
        return Number.isFinite(c) ? (c * 9) / 5 + 32 : null;
    },
    fToC(f) {
        return Number.isFinite(f) ? ((f - 32) * 5) / 9 : null;
    },
    toDisplayTemp(c, unit) {
        if (!Number.isFinite(c)) return null;
        return unit === 'F' ? this.cToF(c) : c;
    },
    toCanonicalTemp(val, unit) {
        if (!Number.isFinite(val)) return NaN;
        return unit === 'F' ? this.fToC(val) : val;
    },
    unitSymbol(unit) {
        return unit === 'F' ? '°F' : '°C';
    },
    formatAge(isoString) {
        if (!isoString) return 'N/A';
        const ms = Date.now() - new Date(isoString).getTime();
        if (!Number.isFinite(ms)) return 'N/A';
        const sec = Math.max(0, Math.round(ms / 1000));
        if (sec < 5) return 'Just now';
        if (sec < 60) return `${sec}s ago`;
        if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
        if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
        return `${Math.floor(sec / 86400)}d ago`;
    },
    computeHealth(lastSeenIso, control) {
        if (!lastSeenIso) return 'unknown';
        const lastMs = new Date(lastSeenIso).getTime();
        if (!Number.isFinite(lastMs)) return 'unknown';
        if (control?.collecting === false) return 'paused';
        const ageMs = Math.max(0, Date.now() - lastMs);
        const intervalMs = Math.max(1000, Number(control?.publishIntervalMs) || 10000);
        const staleAfterMs = Math.max(30000, intervalMs * 3);
        const offlineAfterMs = Math.max(120000, intervalMs * 8);
        if (ageMs >= offlineAfterMs) return 'offline';
        if (ageMs >= staleAfterMs) return 'stale';
        return 'online';
    },
};

/**
 * Pure meteorological calculations from BME280 readings.
 */
const WeatherMetrics = {
    dewPoint(tempC, rh) {
        if (!Number.isFinite(tempC) || !Number.isFinite(rh) || rh <= 0 || rh > 100) return null;
        const a = 17.625;
        const b = 243.04;
        if (b + tempC <= 0) return null;
        const alpha = Math.log(rh / 100) + (a * tempC) / (b + tempC);
        if (a - alpha === 0) return null;
        const result = (b * alpha) / (a - alpha);
        return Number.isFinite(result) ? result : null;
    },

    heatIndex(tempC, rh) {
        if (!Number.isFinite(tempC) || !Number.isFinite(rh)) return null;
        const tempF = tempC * 9 / 5 + 32;
        if (tempF < 80 || rh < 40) {
            return tempC;
        }
        const hiF =
            -42.379 +
            2.04901523 * tempF +
            10.14333127 * rh -
            0.22475541 * tempF * rh -
            0.00683783 * tempF * tempF -
            0.05481717 * rh * rh +
            0.00122874 * tempF * tempF * rh +
            0.00085282 * tempF * rh * rh -
            0.00000199 * tempF * tempF * rh * rh;
        return (hiF - 32) * 5 / 9;
    },

    altitude(pressureHpa, seaLevelHpa = 1013.25) {
        if (!Number.isFinite(pressureHpa) || pressureHpa <= 0 || !Number.isFinite(seaLevelHpa) || seaLevelHpa <= 0) return null;
        const result = 44330 * (1 - Math.pow(pressureHpa / seaLevelHpa, 0.1903));
        return Number.isFinite(result) ? result : null;
    },
};

/**
 * @class SerialConnector
 * Handles bidirectional communication with an ESP32 over the Web Serial API.
 */
class SerialConnector {
    #port = null;
    #reader = null;
    #writer = null;
    #encoder = new TextEncoder();
    #decoder = new TextDecoder();
    #baudRate = 115200;
    #onDataCallback;
    #onStateChangeCallback;
    #onLineCallback;

    constructor(onDataCallback, onStateChangeCallback, onLineCallback = () => {}) {
        this.#onDataCallback = onDataCallback;
        this.#onStateChangeCallback = onStateChangeCallback;
        this.#onLineCallback = onLineCallback;
    }

    setBaudRate(rate) {
        const parsed = Number(rate);
        if (Number.isFinite(parsed) && parsed >= 300 && parsed <= 2000000) {
            this.#baudRate = parsed;
        }
    }

    getBaudRate() {
        return this.#baudRate;
    }

    isSupported() {
        return 'serial' in navigator;
    }

    isAllowedByPolicy() {
        try {
            if (typeof document.permissionsPolicy?.allowsFeature === 'function') {
                return document.permissionsPolicy.allowsFeature('serial');
            }
            if (typeof document.featurePolicy?.allowsFeature === 'function') {
                return document.featurePolicy.allowsFeature('serial');
            }
        } catch {
            // Fall back to runtime catch in #connect()
        }
        return true;
    }

    isConnected() {
        return this.#port !== null;
    }

    async toggleConnection() {
        if (this.isConnected()) {
            await this.#disconnect();
            return { ok: true };
        }
        return this.#connect();
    }

    async sendRaw(text, lineEnding = 'nl') {
        if (!this.#writer) return false;
        const suffix = lineEnding === 'crlf' ? '\r\n' : lineEnding === 'cr' ? '\r' : lineEnding === 'none' ? '' : '\n';
        const payload = `${String(text ?? '')}${suffix}`;
        try {
            await this.#writer.write(this.#encoder.encode(payload));
            this.#onLineCallback({ dir: 'TX', text: String(text ?? '') });
            return true;
        } catch (error) {
            this.#onLineCallback({ dir: 'SYS', text: `TX failed: ${error?.message || 'Unknown error'}` });
            return false;
        }
    }

    async sendCommand(payload) {
        return this.sendRaw(JSON.stringify(payload), 'nl');
    }

    async #connect() {
        try {
            this.#port = await navigator.serial.requestPort();
            await this.#port.open({ baudRate: this.#baudRate });
            this.#writer = this.#port.writable.getWriter();
            this.#onLineCallback({ dir: 'SYS', text: `Opened USB serial port at ${this.#baudRate} baud.` });
            this.#onStateChangeCallback(true);
            this.#readLoop();
            return { ok: true };
        } catch (error) {
            if (this.#port) {
                await this.#port.close().catch(() => {});
                this.#port = null;
            }
            this.#writer = null;
            this.#onStateChangeCallback(false);
            if (error?.name === 'SecurityError') {
                return {
                    ok: false,
                    reason: 'policy',
                    message: 'USB Serial is blocked inside embedded preview frames. Open this app directly in a new Chrome/Edge tab for USB, or use WiFi HTTP/WebSocket or Start Demo.',
                };
            }
            if (error?.name === 'NotFoundError') {
                return { ok: false, reason: 'cancelled' };
            }
            return {
                ok: false,
                reason: 'error',
                message: `USB Serial connection failed: ${error?.message || 'Unknown error'}`,
            };
        }
    }

    async #disconnect() {
        if (this.#reader) {
            await this.#reader.cancel().catch(() => {});
            this.#reader = null;
        }
        if (this.#writer) {
            try { this.#writer.releaseLock(); } catch { /* Already released */ }
            this.#writer = null;
        }
        if (this.#port) {
            await this.#port.close().catch(() => {});
            this.#port = null;
        }
        this.#onLineCallback({ dir: 'SYS', text: 'USB serial port closed.' });
        this.#onStateChangeCallback(false);
    }

    async #readLoop() {
        let buffer = '';
        this.#reader = this.#port.readable.getReader();
        try {
            while (true) {
                const { value, done } = await this.#reader.read();
                if (done) break;
                buffer += this.#decoder.decode(value, { stream: true });
                let newlineIndex;
                while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
                    buffer = buffer.slice(newlineIndex + 1);
                    if (line.length > 0) this.#handleSerialData(line);
                }
            }
        } catch (error) {
            this.#onLineCallback({ dir: 'SYS', text: `RX error: ${error?.message || 'Read interrupted'}` });
        } finally {
            if (this.#reader) {
                try { this.#reader.releaseLock(); } catch { /* Already released */ }
            }
            if (this.isConnected()) {
                await this.#disconnect();
            }
        }
    }

    #handleSerialData(line) {
        this.#onLineCallback({ dir: 'RX', text: line });
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
            const data = JSON.parse(trimmed);
            this.#onDataCallback(data);
        } catch (error) {
            console.warn('Received invalid JSON line:', trimmed, error);
        }
    }
}

/**
 * @class WebSocketConnector
 * Connects to the Express backend (/ws) or a local Python broker (?host=<PC IP>).
 */
class WebSocketConnector {
    #socket = null;
    #reconnectTimer = null;
    #closedByUser = false;
    #onDataCallback;
    #onStateChangeCallback;

    constructor(onDataCallback, onStateChangeCallback) {
        this.#onDataCallback = onDataCallback;
        this.#onStateChangeCallback = onStateChangeCallback;
    }

    #resolveUrl() {
        const params = new URLSearchParams(window.location.search);
        const hostOverride = params.get('host');
        if (hostOverride) {
            const protocol = hostOverride.startsWith('ws://') || hostOverride.startsWith('wss://')
                ? ''
                : 'ws://';
            const hasPort = /:\d+/.test(hostOverride);
            return `${protocol}${hostOverride}${hasPort ? '' : ':8765'}`;
        }
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        return `${protocol}//${window.location.host}/ws`;
    }

    isBrokerMode() {
        return new URLSearchParams(window.location.search).has('host');
    }

    send(payload) {
        if (this.#socket?.readyState !== WebSocket.OPEN) return false;
        this.#socket.send(JSON.stringify(payload));
        return true;
    }

    connect() {
        if (this.#socket && (this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING)) {
            return;
        }
        this.#closedByUser = false;
        try {
            this.#socket = new WebSocket(this.#resolveUrl());
        } catch {
            this.#scheduleReconnect();
            return;
        }

        this.#socket.addEventListener('open', () => {
            this.#onStateChangeCallback(true);
        });

        this.#socket.addEventListener('message', (event) => {
            try {
                const data = JSON.parse(event.data);
                if (data && typeof data === 'object') {
                    this.#onDataCallback(data);
                }
            } catch {
                // Ignore non-JSON frames
            }
        });

        this.#socket.addEventListener('close', () => {
            this.#onStateChangeCallback(false);
            if (!this.#closedByUser) this.#scheduleReconnect();
        });

        this.#socket.addEventListener('error', () => {
            // Close handler schedules reconnect
        });
    }

    #scheduleReconnect() {
        if (this.#reconnectTimer) return;
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (!this.#closedByUser) this.connect();
        }, 5000);
    }

    disconnect() {
        this.#closedByUser = true;
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        if (this.#socket) {
            this.#socket.close();
            this.#socket = null;
        }
    }
}

/**
 * @class DemoSimulator
 * Emits realistic ESP32 BME280 telemetry for hardware-free testing.
 */
class DemoSimulator {
    #timer = null;
    #running = false;
    #paused = false;
    #intervalMs = 5000;
    #step = 0;
    #onReading;

    constructor(onReading) {
        this.#onReading = onReading;
    }

    isRunning() {
        return this.#running;
    }

    start(intervalMs = 5000) {
        this.#intervalMs = intervalMs;
        this.#running = true;
        this.#paused = false;
        this.#tick();
        this.#restartTimer();
    }

    stop() {
        this.#running = false;
        if (this.#timer) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
    }

    setIntervalMs(ms) {
        this.#intervalMs = Math.max(1000, ms);
        if (this.#running) this.#restartTimer();
    }

    setPaused(paused) {
        this.#paused = paused;
    }

    #restartTimer() {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = setInterval(() => {
            if (!this.#paused) this.#tick();
        }, this.#intervalMs);
    }

    #tick() {
        this.#step += 1;
        const phase = this.#step * 0.25;
        const spike = this.#step % 14 === 0 ? 4.8 : 0; // Periodic warning spike to demo alerts
        const temperature = Number((23.8 + Math.sin(phase) * 2.6 + (Math.random() - 0.5) * 0.5 + spike).toFixed(2));
        const humidity = Number(Math.max(25, Math.min(92, 57 + Math.cos(phase * 0.8) * 11 + (Math.random() - 0.5) * 1.4)).toFixed(2));
        const pressure = Number((1011.5 + Math.sin(phase * 0.35) * 4.5 + (Math.random() - 0.5) * 0.4).toFixed(2));
        const signal = Math.round(Math.max(48, Math.min(98, 82 + Math.sin(phase * 0.5) * 10)));
        const battery = Math.round(Math.max(18, 94 - (this.#step % 70) * 0.3));

        this.#onReading({
            deviceId: 'ESP32_DEMO',
            timestamp: Date.now(),
            temperature,
            humidity,
            pressure,
            firmware: 'v3.1.0-SIM',
            signal,
            battery,
        });
    }
}

/**
 * @class UIManager
 * Manages all DOM interactions and rendering.
 */
class UIManager {
    #elements = {};
    #chartManager;

    constructor(chartManager) {
        this.#chartManager = chartManager;
        this.#queryElements();
    }

    #queryElements() {
        this.#elements = {
            connectBtn: document.getElementById('connectDeviceBtn'),
            toggleDemoBtn: document.getElementById('toggleDemoBtn'),
            demoBtnLabel: document.getElementById('demoBtnLabel'),
            connectionStatus: document.getElementById('connectionStatus'),
            unitCelsiusBtn: document.getElementById('unitCelsiusBtn'),
            unitFahrenheitBtn: document.getElementById('unitFahrenheitBtn'),
            deviceSelect: document.getElementById('deviceSelect'),
            nodeHealth: document.getElementById('nodeHealth'),
            tempValue: document.getElementById('tempValue'),
            tempUnit: document.getElementById('tempUnit'),
            humidityValue: document.getElementById('humidityValue'),
            pressureValue: document.getElementById('pressureValue'),
            tempTrend: document.getElementById('tempTrend'),
            humidityTrend: document.getElementById('humidityTrend'),
            pressureTrend: document.getElementById('pressureTrend'),
            tempStatus: document.getElementById('tempStatus'),
            humidityStatus: document.getElementById('humidityStatus'),
            pressureStatus: document.getElementById('pressureStatus'),
            dewPointValue: document.getElementById('dewPointValue'),
            dewPointUnit: document.getElementById('dewPointUnit'),
            heatIndexValue: document.getElementById('heatIndexValue'),
            heatIndexUnit: document.getElementById('heatIndexUnit'),
            altitudeValue: document.getElementById('altitudeValue'),
            qnhDisplay: document.getElementById('qnhDisplay'),
            statTempAvg: document.getElementById('statTempAvg'),
            statTempUnit: document.getElementById('statTempUnit'),
            statTempRange: document.getElementById('statTempRange'),
            statHumAvg: document.getElementById('statHumAvg'),
            statHumRange: document.getElementById('statHumRange'),
            statPressAvg: document.getElementById('statPressAvg'),
            statPressRange: document.getElementById('statPressRange'),
            statCount: document.getElementById('statCount'),
            statWindow: document.getElementById('statWindow'),
            chartSubtitle: document.getElementById('chartSubtitle'),
            chartModeTabs: document.querySelectorAll('.chart-mode-tab'),
            clearChartBtn: document.getElementById('clearChartBtn'),
            sidebarModeBanner: document.getElementById('sidebarModeBanner'),
            tempPeak: document.getElementById('tempPeak'),
            humidityPeak: document.getElementById('humidityPeak'),
            pressurePeak: document.getElementById('pressurePeak'),
            deviceId: document.getElementById('deviceId'),
            firmwareVersion: document.getElementById('firmwareVersion'),
            lastUpdate: document.getElementById('lastUpdate'),
            signalStrength: document.getElementById('signalStrength'),
            batteryLevel: document.getElementById('batteryLevel'),
            batteryFill: document.querySelector('.battery-fill'),
            signalBars: document.querySelectorAll('.signal-bars .bar'),
            alertsList: document.getElementById('alertsList'),
            clearAlertsBtn: document.getElementById('clearAlertsBtn'),
            notificationsToggleBtn: document.getElementById('notificationsToggleBtn'),
            notificationsState: document.getElementById('notificationsState'),
            alertModal: document.getElementById('alertModal'),
            alertFormError: document.getElementById('alertFormError'),
            modalTempUnit: document.getElementById('modalTempUnit'),
            hardwareInfoBtn: document.getElementById('hardwareInfoBtn'),
            hardwareModal: document.getElementById('hardwareModal'),
            themeToggleBtn: document.getElementById('themeToggleBtn'),
            themeIcon: document.getElementById('themeIcon'),
            timeRangeButtons: document.querySelectorAll('.time-btn'),
            refreshRate: document.getElementById('refreshRate'),
            startActionBtn: document.getElementById('startActionBtn'),
            stopActionBtn: document.getElementById('stopActionBtn'),
            clearHistoryBtn: document.getElementById('clearHistoryBtn'),
            resetDataBtn: document.getElementById('resetDataBtn'),
            toggleCollection: document.getElementById('toggleCollection'),
            collectionStatus: document.getElementById('collectionStatus'),
            currentTime: document.getElementById('currentTime'),
            tempCritMin: document.getElementById('tempCritMin'),
            tempMin: document.getElementById('tempMin'),
            tempMax: document.getElementById('tempMax'),
            tempCritMax: document.getElementById('tempCritMax'),
            humidityCritMin: document.getElementById('humidityCritMin'),
            humidityMin: document.getElementById('humidityMin'),
            humidityMax: document.getElementById('humidityMax'),
            humidityCritMax: document.getElementById('humidityCritMax'),
            pressureCritMin: document.getElementById('pressureCritMin'),
            pressureMin: document.getElementById('pressureMin'),
            pressureMax: document.getElementById('pressureMax'),
            pressureCritMax: document.getElementById('pressureCritMax'),
            seaLevelHpa: document.getElementById('seaLevelHpa'),
            mqttModal: document.getElementById('mqttModal'),
            mqttSettingsBtn: document.getElementById('mqttSettingsBtn'),
            mqttStatusBadge: document.getElementById('mqttStatusBadge'),
            mqttCounters: document.getElementById('mqttCounters'),
            mqttErrorText: document.getElementById('mqttErrorText'),
            mqttBrokerUrl: document.getElementById('mqttBrokerUrl'),
            mqttTopicPrefix: document.getElementById('mqttTopicPrefix'),
            mqttUsername: document.getElementById('mqttUsername'),
            mqttPassword: document.getElementById('mqttPassword'),
            baroTrendLabel: document.getElementById('baroTrendLabel'),
            rangeDeltaText: document.getElementById('rangeDeltaText'),
            rangeTempBounds: document.getElementById('rangeTempBounds'),
            rangeTempBand: document.getElementById('rangeTempBand'),
            rangeTempMarker: document.getElementById('rangeTempMarker'),
            rangeHumBounds: document.getElementById('rangeHumBounds'),
            rangeHumBand: document.getElementById('rangeHumBand'),
            rangeHumMarker: document.getElementById('rangeHumMarker'),
            rangePressBounds: document.getElementById('rangePressBounds'),
            rangePressBand: document.getElementById('rangePressBand'),
            rangePressMarker: document.getElementById('rangePressMarker'),
            rawLogList: document.getElementById('rawLogList'),
            clearLogBtn: document.getElementById('clearLogBtn'),
            tabTelemetryBtn: document.getElementById('tabTelemetryBtn'),
            tabSerialBtn: document.getElementById('tabSerialBtn'),
            telemetryPane: document.getElementById('telemetryPane'),
            serialPane: document.getElementById('serialPane'),
            downloadSerialBtn: document.getElementById('downloadSerialBtn'),
            serialBaudRate: document.getElementById('serialBaudRate'),
            serialLineEnding: document.getElementById('serialLineEnding'),
            serialAutoscrollBtn: document.getElementById('serialAutoscrollBtn'),
            serialMonitorList: document.getElementById('serialMonitorList'),
            serialSendForm: document.getElementById('serialSendForm'),
            serialInput: document.getElementById('serialInput'),
            serialSendBtn: document.getElementById('serialSendBtn'),
        };
    }

    bindEventListeners(handlers) {
        this.#elements.connectBtn.addEventListener('click', handlers.onConnect);
        this.#elements.toggleDemoBtn.addEventListener('click', handlers.onToggleDemo);
        if (this.#elements.themeToggleBtn) {
            this.#elements.themeToggleBtn.addEventListener('click', () => {
                const isDark = document.body.classList.contains('dark-mode');
                this.applyTheme(isDark ? 'light' : 'dark');
            });
        }
        this.#elements.unitCelsiusBtn.addEventListener('click', () => handlers.onChangeUnit('C'));
        this.#elements.unitFahrenheitBtn.addEventListener('click', () => handlers.onChangeUnit('F'));
        this.#elements.timeRangeButtons.forEach((btn) => btn.addEventListener('click', (e) => handlers.onChangeTimeRange(e.target.dataset.time)));
        this.#elements.chartModeTabs.forEach((btn) => btn.addEventListener('click', (e) => handlers.onChangeChartView(e.currentTarget.dataset.view)));
        if (this.#elements.clearChartBtn) {
            this.#elements.clearChartBtn.addEventListener('click', handlers.onClearChart);
        }
        this.#elements.deviceSelect.addEventListener('change', (e) => handlers.onSelectDevice(e.target.value));
        this.#elements.refreshRate.addEventListener('change', (e) => handlers.onChangeRefreshRate(Number(e.target.value)));
        if (this.#elements.startActionBtn) {
            this.#elements.startActionBtn.addEventListener('click', handlers.onStartAction);
        }
        if (this.#elements.stopActionBtn) {
            this.#elements.stopActionBtn.addEventListener('click', handlers.onStopAction);
        }
        if (this.#elements.clearHistoryBtn) {
            this.#elements.clearHistoryBtn.addEventListener('click', handlers.onClearHistory);
        }
        if (this.#elements.resetDataBtn) {
            this.#elements.resetDataBtn.addEventListener('click', handlers.onResetData);
        }
        this.#elements.toggleCollection.addEventListener('click', handlers.onToggleCollection);
        this.#elements.notificationsToggleBtn.addEventListener('click', handlers.onToggleNotifications);
        this.#elements.clearAlertsBtn.addEventListener('click', handlers.onClearAlerts);
        if (this.#elements.clearLogBtn) {
            this.#elements.clearLogBtn.addEventListener('click', handlers.onClearLog);
        }
        if (this.#elements.tabTelemetryBtn) {
            this.#elements.tabTelemetryBtn.addEventListener('click', () => handlers.onChangeConsoleTab('telemetry'));
        }
        if (this.#elements.tabSerialBtn) {
            this.#elements.tabSerialBtn.addEventListener('click', () => handlers.onChangeConsoleTab('serial'));
        }
        if (this.#elements.downloadSerialBtn) {
            this.#elements.downloadSerialBtn.addEventListener('click', handlers.onDownloadSerialLog);
        }
        if (this.#elements.serialBaudRate) {
            this.#elements.serialBaudRate.addEventListener('change', (e) => handlers.onChangeBaudRate(Number(e.target.value)));
        }
        if (this.#elements.serialAutoscrollBtn) {
            this.#elements.serialAutoscrollBtn.addEventListener('click', handlers.onToggleAutoscroll);
        }
        if (this.#elements.serialSendForm) {
            this.#elements.serialSendForm.addEventListener('submit', (e) => {
                e.preventDefault();
                const text = this.#elements.serialInput.value;
                const lineEnding = this.#elements.serialLineEnding?.value || 'nl';
                handlers.onSendSerial(text, lineEnding);
            });
        }
        if (this.#elements.serialInput) {
            this.#elements.serialInput.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    const next = handlers.onSerialHistoryNav(e.key === 'ArrowUp' ? -1 : 1);
                    if (next !== null) {
                        e.preventDefault();
                        this.#elements.serialInput.value = next;
                    }
                }
            });
        }

        this.#elements.alertsList.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-ack-id]');
            if (btn) handlers.onAcknowledgeAlert(btn.dataset.ackId);
        });

        document.getElementById('exportData').addEventListener('click', handlers.onExportJson);
        document.getElementById('exportCsv').addEventListener('click', handlers.onExportCsv);
        document.getElementById('alertSettings').addEventListener('click', handlers.onOpenAlertSettings);
        document.getElementById('closeAlertModal').addEventListener('click', handlers.onCloseAlertSettings);
        document.getElementById('cancelSettings').addEventListener('click', handlers.onCloseAlertSettings);
        document.getElementById('saveSettings').addEventListener('click', handlers.onSaveAlertSettings);
        this.#elements.alertModal.addEventListener('click', (e) => {
            if (e.target.id === 'alertModal') handlers.onCloseAlertSettings();
        });

        this.#elements.mqttSettingsBtn.addEventListener('click', handlers.onOpenMqttModal);
        document.getElementById('closeMqttModal').addEventListener('click', handlers.onCloseMqttModal);
        document.getElementById('connectMqttBtn').addEventListener('click', handlers.onConnectMqtt);
        document.getElementById('disconnectMqttBtn').addEventListener('click', handlers.onDisconnectMqtt);
        this.#elements.mqttModal.addEventListener('click', (e) => {
            if (e.target.id === 'mqttModal') handlers.onCloseMqttModal();
        });

        if (this.#elements.hardwareInfoBtn && this.#elements.hardwareModal) {
            this.#elements.hardwareInfoBtn.addEventListener('click', () => this.openHardwareModal());
            document.getElementById('closeHardwareModal')?.addEventListener('click', () => this.closeHardwareModal());
            document.getElementById('doneHardwareModal')?.addEventListener('click', () => this.closeHardwareModal());
            this.#elements.hardwareModal.addEventListener('click', (e) => {
                if (e.target.id === 'hardwareModal') this.closeHardwareModal();
            });
        }
    }

    openHardwareModal() {
        this.#elements.hardwareModal?.classList.remove('hidden');
    }

    closeHardwareModal() {
        this.#elements.hardwareModal?.classList.add('hidden');
    }

    openMqttModal(state) {
        if (state?.brokerUrl && !this.#elements.mqttBrokerUrl.value) {
            this.#elements.mqttBrokerUrl.value = state.brokerUrl;
        }
        if (state?.topicPrefix) {
            this.#elements.mqttTopicPrefix.value = state.topicPrefix;
        }
        if (state?.username && !this.#elements.mqttUsername.value) {
            this.#elements.mqttUsername.value = state.username;
        }
        this.updateMqttStatus(state);
        this.#elements.mqttModal.classList.remove('hidden');
    }

    closeMqttModal() {
        this.#elements.mqttModal.classList.add('hidden');
    }

    getMqttFormValues() {
        return {
            brokerUrl: this.#elements.mqttBrokerUrl.value.trim(),
            topicPrefix: this.#elements.mqttTopicPrefix.value.trim() || 'sensors',
            username: this.#elements.mqttUsername.value.trim(),
            password: this.#elements.mqttPassword.value,
        };
    }

    updateMqttStatus(state) {
        if (!state) return;
        const badge = this.#elements.mqttStatusBadge;
        if (state.connected) {
            badge.className = 'status status--success';
            badge.textContent = 'Connected';
        } else if (state.connecting) {
            badge.className = 'status status--warning';
            badge.textContent = 'Connecting...';
        } else {
            badge.className = 'status status--error';
            badge.textContent = 'Disconnected';
        }
        this.#elements.mqttSettingsBtn.classList.toggle('mqtt-active', Boolean(state.connected));
        this.#elements.mqttSettingsBtn.textContent = state.connected ? 'MQTT: On' : 'MQTT';
        this.#elements.mqttCounters.textContent = `RX: ${state.messagesReceived || 0} · TX: ${state.messagesPublished || 0}`;
        if (state.lastError) {
            this.#elements.mqttErrorText.textContent = state.lastError;
            this.#elements.mqttErrorText.classList.remove('hidden');
        } else {
            this.#elements.mqttErrorText.textContent = '';
            this.#elements.mqttErrorText.classList.add('hidden');
        }
    }

    initTheme() {
        const savedTheme = localStorage.getItem(STORAGE_KEYS.theme) || 'light';
        this.applyTheme(savedTheme);
    }

    applyTheme(theme) {
        const isDark = theme === 'dark';
        document.body.classList.toggle('dark-mode', isDark);
        if (this.#elements.themeIcon) {
            this.#elements.themeIcon.textContent = isDark ? 'light_mode' : 'dark_mode';
        }
        if (this.#elements.themeToggleBtn) {
            this.#elements.themeToggleBtn.setAttribute('aria-pressed', String(isDark));
            this.#elements.themeToggleBtn.title = isDark ? 'Switch to light theme' : 'Switch to dark theme';
        }
        localStorage.setItem(STORAGE_KEYS.theme, theme);
        if (this.#chartManager) {
            setTimeout(() => this.#chartManager.updateTheme(), 50);
        }
    }

    setSidebarBanner(mode, text) {
        const el = this.#elements.sidebarModeBanner;
        if (!el) return;
        el.textContent = text;
        el.className = 'sidebar-banner';
        if (mode === 'demo') el.classList.add('sidebar-banner--demo');
        else if (mode === 'live') el.classList.add('sidebar-banner--live');
    }

    setDemoState(isRunning) {
        this.#elements.demoBtnLabel.textContent = isRunning ? 'Stop Demo' : 'Start Demo';
        this.#elements.toggleDemoBtn.classList.toggle('demo-active', isRunning);
        this.#elements.toggleDemoBtn.setAttribute('aria-pressed', String(Boolean(isRunning)));
    }

    setUnitState(unit) {
        const isF = unit === 'F';
        const symbol = UnitUtils.unitSymbol(unit);
        this.#elements.unitCelsiusBtn.classList.toggle('active', !isF);
        this.#elements.unitCelsiusBtn.setAttribute('aria-pressed', String(!isF));
        this.#elements.unitFahrenheitBtn.classList.toggle('active', isF);
        this.#elements.unitFahrenheitBtn.setAttribute('aria-pressed', String(isF));
        this.#elements.tempUnit.textContent = symbol;
        this.#elements.dewPointUnit.textContent = symbol;
        this.#elements.heatIndexUnit.textContent = symbol;
        this.#elements.statTempUnit.textContent = symbol;
        this.#elements.modalTempUnit.textContent = symbol;
    }

    setChartViewState(view) {
        const subtitles = {
            all: 'All channels — temperature, humidity & pressure',
            temperature: 'Ambient temperature time series (BME280)',
            humidity: 'Relative humidity time series (BME280)',
            pressure: 'Barometric station pressure in hPa (BME280)',
            dewpoint: 'Calculated dew point temperature (Magnus formula)',
        };
        this.#elements.chartModeTabs.forEach((btn) => {
            const active = btn.dataset.view === view;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-selected', String(active));
        });
        if (this.#elements.chartSubtitle) {
            this.#elements.chartSubtitle.textContent = subtitles[view] || subtitles.all;
        }
    }

    setNotificationButtonState(enabled, labelOverride = null) {
        const text = labelOverride || (enabled ? 'On' : 'Off');
        this.#elements.notificationsState.textContent = text;
        this.#elements.notificationsToggleBtn.classList.toggle('notify-active', Boolean(enabled));
    }

    setControlState(intervalMs, collecting) {
        const matchingOption = Array.from(this.#elements.refreshRate.options).some(
            (opt) => Number(opt.value) === intervalMs
        );
        if (matchingOption) {
            this.#elements.refreshRate.value = String(intervalMs);
        }
        this.#elements.collectionStatus.textContent = collecting ? 'Pause' : 'Resume';
    }

    setActionButtonsState({ canStart, canStop }) {
        if (this.#elements.startActionBtn) {
            this.#elements.startActionBtn.disabled = !canStart;
        }
        if (this.#elements.stopActionBtn) {
            this.#elements.stopActionBtn.disabled = !canStop;
        }
    }

    updateDeviceOptions(devicesList, selectedId) {
        const select = this.#elements.deviceSelect;
        const sorted = [...devicesList].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
        const desiredValues = ['all', ...sorted.map((d) => d.deviceId)];
        const currentValues = Array.from(select.options).map((o) => o.value);
        const unchangedValues =
            desiredValues.length === currentValues.length &&
            desiredValues.every((v, i) => v === currentValues[i]);

        if (!unchangedValues) {
            select.innerHTML = '';
            const allOpt = document.createElement('option');
            allOpt.value = 'all';
            allOpt.textContent = 'All Devices';
            select.appendChild(allOpt);
            sorted.forEach((dev) => {
                const opt = document.createElement('option');
                opt.value = dev.deviceId;
                const health = UnitUtils.computeHealth(dev.lastUpdate, dev.control);
                opt.textContent = `${dev.deviceId} (${health})`;
                select.appendChild(opt);
            });
        } else {
            sorted.forEach((dev, i) => {
                const health = UnitUtils.computeHealth(dev.lastUpdate, dev.control);
                const opt = select.options[i + 1];
                const label = `${dev.deviceId} (${health})`;
                if (opt && opt.textContent !== label) opt.textContent = label;
            });
        }
        select.value = desiredValues.includes(selectedId) ? selectedId : 'all';
    }

    setConnectionState(state, label = 'Idle', serialConnected = false) {
        if (state === true || state === 'live') {
            this.#elements.connectionStatus.innerHTML = `<span class="status-dot"></span>${this.#escapeHtml(label)}`;
            this.#elements.connectionStatus.className = 'status status--success';
        } else if (state === 'demo') {
            this.#elements.connectionStatus.innerHTML = `<span class="status-dot"></span>${this.#escapeHtml(label)}`;
            this.#elements.connectionStatus.className = 'status status--warning';
        } else if (state === 'idle') {
            this.#elements.connectionStatus.innerHTML = `<span class="status-dot"></span>${this.#escapeHtml(label)}`;
            this.#elements.connectionStatus.className = 'status status--idle';
        } else {
            this.#elements.connectionStatus.innerHTML = `<span class="status-dot"></span>${this.#escapeHtml(label || 'Disconnected')}`;
            this.#elements.connectionStatus.className = 'status status--error';
        }
        if (serialConnected) {
            this.#elements.connectBtn.innerHTML = `<span class="material-symbols-outlined">cable_off</span> Disconnect USB`;
            this.#elements.connectBtn.classList.replace('btn--primary', 'btn--secondary');
        } else {
            this.#elements.connectBtn.innerHTML = `<span class="material-symbols-outlined">cable</span> Connect USB`;
            this.#elements.connectBtn.classList.replace('btn--secondary', 'btn--primary');
        }
    }

    #escapeHtml(value) {
        const div = document.createElement('div');
        div.textContent = String(value ?? '');
        return div.innerHTML;
    }

    resetDashboard() {
        this.setConnectionState(false, 'Disconnected', false);
        this.setSidebarBanner('standby', 'Standby — Start Demo or Connect USB for live ESP32');
        this.updateSensorCards({}, {}, {}, {});
        this.updateSensorPeaks([]);
        this.updateDerivedMetrics(null);
        this.updateChartStats([]);
        this.updateDeviceInfo({});
        this.updateAlertsDisplay([]);
    }

    updateSensorCards(sensorData = {}, previousValues = {}, thresholds = {}, criticalThresholds = {}, tempUnit = 'C') {
        ['temperature', 'humidity', 'pressure'].forEach((sensor) => {
            const data = sensorData[sensor];
            const prev = previousValues[sensor] || {};
            const thresh = thresholds[sensor] || {};
            const crit = criticalThresholds[sensor] || {};

            const elMap = {
                temperature: { val: 'tempValue', trend: 'tempTrend', status: 'tempStatus' },
                humidity: { val: 'humidityValue', trend: 'humidityTrend', status: 'humidityStatus' },
                pressure: { val: 'pressureValue', trend: 'pressureTrend', status: 'pressureStatus' },
            };

            const valueEl = this.#elements[elMap[sensor].val];
            const trendEl = this.#elements[elMap[sensor].trend];
            const statusEl = this.#elements[elMap[sensor].status];

            if (!data || typeof data.current !== 'number' || !Number.isFinite(data.current)) {
                valueEl.textContent = sensor === 'pressure' ? '----.-' : '--.-';
                trendEl.textContent = '';
                statusEl.textContent = 'Awaiting data';
                statusEl.className = 'sensor-status';
                return;
            }

            const rawCurrent = data.current;
            const rawPrev = typeof prev.current === 'number' ? prev.current : rawCurrent;
            const displayCurrent = sensor === 'temperature'
                ? UnitUtils.toDisplayTemp(rawCurrent, tempUnit)
                : rawCurrent;
            valueEl.textContent = displayCurrent.toFixed(1);

            if (rawCurrent > rawPrev) {
                trendEl.textContent = '↑';
                trendEl.style.color = 'var(--color-success)';
            } else if (rawCurrent < rawPrev) {
                trendEl.textContent = '↓';
                trendEl.style.color = 'var(--color-error)';
            } else {
                trendEl.textContent = '→';
                trendEl.style.color = 'var(--color-text-secondary)';
            }

            let status = 'normal';
            let statusText = 'Normal';
            if (rawCurrent <= crit.critical_min || rawCurrent >= crit.critical_max) {
                status = 'critical';
                statusText = 'Critical';
            } else if (rawCurrent <= thresh.min || rawCurrent >= thresh.max) {
                status = 'warning';
                statusText = 'Warning';
            }
            statusEl.className = `sensor-status ${status}`;
            statusEl.textContent = statusText;
        });
    }

    updateDerivedMetrics(reading, tempUnit = 'C', seaLevelHpa = 1013.25) {
        this.#elements.qnhDisplay.textContent = `(QNH ${seaLevelHpa.toFixed(1)})`;
        if (!reading) {
            this.#elements.dewPointValue.textContent = '--.-';
            this.#elements.heatIndexValue.textContent = '--.-';
            this.#elements.altitudeValue.textContent = '---';
            return;
        }
        const dpC = WeatherMetrics.dewPoint(reading.temperature, reading.humidity);
        const hiC = WeatherMetrics.heatIndex(reading.temperature, reading.humidity);
        const alt = WeatherMetrics.altitude(reading.pressure, seaLevelHpa);

        const dp = dpC !== null ? UnitUtils.toDisplayTemp(dpC, tempUnit) : null;
        const hi = hiC !== null ? UnitUtils.toDisplayTemp(hiC, tempUnit) : null;

        this.#elements.dewPointValue.textContent = dp !== null ? dp.toFixed(1) : '--.-';
        this.#elements.heatIndexValue.textContent = hi !== null ? hi.toFixed(1) : '--.-';
        this.#elements.altitudeValue.textContent = alt !== null ? Math.round(alt).toString() : '---';
    }

    updateSensorPeaks(filteredData = [], tempUnit = 'C') {
        const symbol = UnitUtils.unitSymbol(tempUnit);
        let maxT = -Infinity;
        let maxH = -Infinity;
        let maxP = -Infinity;
        for (const d of filteredData) {
            if (typeof d.temperature === 'number' && Number.isFinite(d.temperature)) {
                const t = UnitUtils.toDisplayTemp(d.temperature, tempUnit);
                if (t > maxT) maxT = t;
            }
            if (typeof d.humidity === 'number' && Number.isFinite(d.humidity) && d.humidity > maxH) {
                maxH = d.humidity;
            }
            if (typeof d.pressure === 'number' && Number.isFinite(d.pressure) && d.pressure > maxP) {
                maxP = d.pressure;
            }
        }
        if (this.#elements.tempPeak) {
            this.#elements.tempPeak.textContent = Number.isFinite(maxT) ? `Peak ${maxT.toFixed(1)}${symbol}` : 'Peak --.-';
        }
        if (this.#elements.humidityPeak) {
            this.#elements.humidityPeak.textContent = Number.isFinite(maxH) ? `Peak ${maxH.toFixed(1)}%` : 'Peak --.-%';
        }
        if (this.#elements.pressurePeak) {
            this.#elements.pressurePeak.textContent = Number.isFinite(maxP) ? `Peak ${maxP.toFixed(1)}` : 'Peak ----.-';
        }
    }

    updateChartStats(filteredData, tempUnit = 'C', timeRange = '1H') {
        if (this.#elements.statWindow) {
            this.#elements.statWindow.textContent = `Last ${timeRange}`;
        }
        const valid = filteredData.filter(
            (d) =>
                typeof d.temperature === 'number' &&
                typeof d.humidity === 'number' &&
                typeof d.pressure === 'number'
        );
        if (valid.length === 0) {
            this.#elements.statTempAvg.textContent = '--.-';
            this.#elements.statHumAvg.textContent = '--.-';
            this.#elements.statPressAvg.textContent = '----.-';
            this.#elements.statTempRange.textContent = 'Min --.- / Max --.-';
            this.#elements.statHumRange.textContent = 'Min --.- / Max --.-';
            this.#elements.statPressRange.textContent = 'Min ----.- / Max ----.-';
            this.#elements.statCount.textContent = '0';
            return;
        }

        const statsFor = (vals) => {
            let min = Infinity;
            let max = -Infinity;
            let sum = 0;
            for (const v of vals) {
                if (v < min) min = v;
                if (v > max) max = v;
                sum += v;
            }
            return { avg: sum / vals.length, min, max };
        };

        const tStats = statsFor(valid.map((d) => UnitUtils.toDisplayTemp(d.temperature, tempUnit)));
        const hStats = statsFor(valid.map((d) => d.humidity));
        const pStats = statsFor(valid.map((d) => d.pressure));

        this.#elements.statTempAvg.textContent = tStats.avg.toFixed(1);
        this.#elements.statTempRange.textContent = `Min ${tStats.min.toFixed(1)} / Max ${tStats.max.toFixed(1)}`;
        this.#elements.statHumAvg.textContent = hStats.avg.toFixed(1);
        this.#elements.statHumRange.textContent = `Min ${hStats.min.toFixed(1)} / Max ${hStats.max.toFixed(1)}`;
        this.#elements.statPressAvg.textContent = pStats.avg.toFixed(1);
        this.#elements.statPressRange.textContent = `Min ${pStats.min.toFixed(1)} / Max ${pStats.max.toFixed(1)}`;
        this.#elements.statCount.textContent = String(valid.length);
    }

    updateDeviceInfo(deviceInfo) {
        const health = UnitUtils.computeHealth(deviceInfo.lastUpdate, deviceInfo.control);
        this.#elements.nodeHealth.className = `node-health node-health--${health} mono`;
        this.#elements.nodeHealth.textContent = health.toUpperCase();

        this.#elements.deviceId.textContent = deviceInfo.deviceId || 'N/A';
        this.#elements.firmwareVersion.textContent = deviceInfo.firmwareVersion || 'N/A';
        this.#elements.lastUpdate.textContent = UnitUtils.formatAge(deviceInfo.lastUpdate);

        const hasSignal = typeof deviceInfo.signalStrength === 'number' && Number.isFinite(deviceInfo.signalStrength);
        const signalStrength = hasSignal ? Math.max(0, Math.min(100, Math.round(deviceInfo.signalStrength))) : 0;
        this.#elements.signalStrength.textContent = hasSignal ? `${signalStrength}%` : '--%';
        this.#elements.signalBars.forEach((bar, index) => {
            bar.classList.toggle('active', hasSignal && (index + 1) * 20 <= signalStrength);
        });

        const hasBattery = typeof deviceInfo.batteryLevel === 'number' && Number.isFinite(deviceInfo.batteryLevel);
        const batteryLevel = hasBattery ? Math.max(0, Math.min(100, Math.round(deviceInfo.batteryLevel))) : 0;
        this.#elements.batteryLevel.textContent = hasBattery ? `${batteryLevel}%` : '--%';
        if (this.#elements.batteryFill) {
            this.#elements.batteryFill.style.width = `${hasBattery ? batteryLevel : 0}%`;
            if (batteryLevel > 50) this.#elements.batteryFill.style.background = 'var(--color-success)';
            else if (batteryLevel > 20) this.#elements.batteryFill.style.background = 'var(--color-warning)';
            else this.#elements.batteryFill.style.background = 'var(--color-error)';
        }
    }

    updateAlertsDisplay(alerts) {
        if (!alerts || alerts.length === 0) {
            this.#elements.alertsList.innerHTML = '<div class="alert-item info"><div class="alert-content"><div class="alert-message">No alerts recorded in this session.</div></div></div>';
            return;
        }
        const allowedTypes = new Set(['info', 'warning', 'critical']);
        this.#elements.alertsList.innerHTML = alerts.slice(0, 20).map((alert) => {
            const safeType = allowedTypes.has(alert.type) ? alert.type : 'info';
            const sensorName = String(alert.sensor || 'System');
            const deviceSuffix = alert.deviceId ? ` (${alert.deviceId})` : '';
            const title = `${safeType.charAt(0).toUpperCase() + safeType.slice(1)} - ${sensorName.charAt(0).toUpperCase() + sensorName.slice(1)}${deviceSuffix}`;
            const ackControl = alert.acknowledged
                ? '<span class="alert-ack-label">Acked</span>'
                : alert.id
                ? `<button type="button" class="btn btn--outline alert-ack-btn" data-ack-id="${this.#escapeHtml(alert.id)}">Ack</button>`
                : '';

            return `
            <div class="alert-item ${safeType}${alert.acknowledged ? ' acknowledged' : ''}">
                <div class="alert-time">${this.#escapeHtml(alert.timestamp)}</div>
                <div class="alert-content">
                    <div class="alert-type">${this.#escapeHtml(title)}</div>
                    <div class="alert-message">${this.#escapeHtml(alert.message)}</div>
                </div>
                ${ackControl}
            </div>
        `;
        }).join('');
    }

    updateRangeVisuals(reading, previous, thresholds, criticalRanges, tempUnit = 'C') {
        const configs = [
            {
                key: 'temperature',
                boundsEl: this.#elements.rangeTempBounds,
                bandEl: this.#elements.rangeTempBand,
                markerEl: this.#elements.rangeTempMarker,
                fmt: (v) => `${UnitUtils.toDisplayTemp(v, tempUnit).toFixed(1)}`,
                unit: UnitUtils.unitSymbol(tempUnit),
            },
            {
                key: 'humidity',
                boundsEl: this.#elements.rangeHumBounds,
                bandEl: this.#elements.rangeHumBand,
                markerEl: this.#elements.rangeHumMarker,
                fmt: (v) => `${Math.round(v)}`,
                unit: '%',
            },
            {
                key: 'pressure',
                boundsEl: this.#elements.rangePressBounds,
                bandEl: this.#elements.rangePressBand,
                markerEl: this.#elements.rangePressMarker,
                fmt: (v) => `${Math.round(v)}`,
                unit: 'hPa',
            },
        ];

        configs.forEach(({ key, boundsEl, bandEl, markerEl, fmt, unit }) => {
            const thresh = thresholds[key];
            const crit = criticalRanges[key];
            if (!boundsEl || !bandEl || !markerEl || !thresh || !crit) return;

            const span = Math.max(0.0001, crit.critical_max - crit.critical_min);
            const leftPct = Math.max(0, Math.min(100, ((thresh.min - crit.critical_min) / span) * 100));
            const rightPct = Math.max(0, Math.min(100, ((crit.critical_max - thresh.max) / span) * 100));

            bandEl.style.left = `${leftPct.toFixed(1)}%`;
            bandEl.style.right = `${rightPct.toFixed(1)}%`;
            boundsEl.textContent = `${fmt(crit.critical_min)} .. ${fmt(crit.critical_max)} ${unit}`;

            const val = reading?.[key];
            if (typeof val === 'number' && Number.isFinite(val)) {
                const posPct = Math.max(0, Math.min(100, ((val - crit.critical_min) / span) * 100));
                markerEl.style.left = `${posPct.toFixed(1)}%`;
                markerEl.classList.add('visible');
            } else {
                markerEl.classList.remove('visible');
            }
        });

        if (this.#elements.baroTrendLabel && this.#elements.rangeDeltaText) {
            const currP = reading?.pressure;
            const prevP = previous?.pressure?.current;
            if (typeof currP === 'number' && typeof prevP === 'number') {
                const delta = currP - prevP;
                const sign = delta > 0 ? '+' : '';
                this.#elements.rangeDeltaText.textContent = `ΔP ${sign}${delta.toFixed(2)} hPa`;
                if (delta >= 0.15) {
                    this.#elements.baroTrendLabel.textContent = 'RISING';
                    this.#elements.baroTrendLabel.className = 'baro-trend mono baro-trend--rising';
                } else if (delta <= -0.15) {
                    this.#elements.baroTrendLabel.textContent = 'FALLING';
                    this.#elements.baroTrendLabel.className = 'baro-trend mono baro-trend--falling';
                } else {
                    this.#elements.baroTrendLabel.textContent = 'STABLE';
                    this.#elements.baroTrendLabel.className = 'baro-trend mono';
                }
            } else {
                this.#elements.rangeDeltaText.textContent = 'ΔP --.- hPa';
                this.#elements.baroTrendLabel.textContent = 'STABLE';
                this.#elements.baroTrendLabel.className = 'baro-trend mono';
            }
        }
    }

    updateRawLog(entries) {
        if (!this.#elements.rawLogList) return;
        if (!entries || entries.length === 0) {
            this.#elements.rawLogList.innerHTML = '<div class="raw-log-empty">Awaiting telemetry frames...</div>';
            return;
        }
        this.#elements.rawLogList.innerHTML = entries.slice(0, 40).map((row) => `
            <div class="raw-log-row">
                <span class="raw-log-time">${this.#escapeHtml(row.time)}</span>
                <span class="raw-log-src">${this.#escapeHtml(row.source)}</span>
                <span class="raw-log-data">${this.#escapeHtml(row.payload)}</span>
            </div>
        `).join('');
    }

    setConsoleTab(tab) {
        const isSerial = tab === 'serial';
        if (this.#elements.tabTelemetryBtn) {
            this.#elements.tabTelemetryBtn.classList.toggle('active', !isSerial);
            this.#elements.tabTelemetryBtn.setAttribute('aria-selected', String(!isSerial));
        }
        if (this.#elements.tabSerialBtn) {
            this.#elements.tabSerialBtn.classList.toggle('active', isSerial);
            this.#elements.tabSerialBtn.setAttribute('aria-selected', String(isSerial));
        }
        if (this.#elements.telemetryPane) {
            this.#elements.telemetryPane.classList.toggle('hidden', isSerial);
        }
        if (this.#elements.serialPane) {
            this.#elements.serialPane.classList.toggle('hidden', !isSerial);
        }
        if (this.#elements.downloadSerialBtn) {
            this.#elements.downloadSerialBtn.classList.toggle('hidden', !isSerial);
        }
    }

    setSerialConnectedState(connected) {
        if (this.#elements.serialInput) {
            this.#elements.serialInput.disabled = !connected;
        }
        if (this.#elements.serialSendBtn) {
            this.#elements.serialSendBtn.disabled = !connected;
        }
        if (this.#elements.serialBaudRate) {
            this.#elements.serialBaudRate.disabled = Boolean(connected);
        }
    }

    clearSerialInput() {
        if (this.#elements.serialInput) this.#elements.serialInput.value = '';
    }

    setSerialAutoscroll(enabled) {
        if (!this.#elements.serialAutoscrollBtn) return;
        this.#elements.serialAutoscrollBtn.classList.toggle('active', Boolean(enabled));
        this.#elements.serialAutoscrollBtn.setAttribute('aria-pressed', String(Boolean(enabled)));
    }

    updateSerialMonitor(entries, autoscroll = true) {
        const container = this.#elements.serialMonitorList;
        if (!container) return;
        if (!entries || entries.length === 0) {
            container.innerHTML = '<div class="raw-log-empty">USB Serial disconnected. Connect USB to stream device output.</div>';
            return;
        }
        container.innerHTML = entries.slice(-250).map((row) => {
            const dir = row.dir === 'TX' ? 'tx' : row.dir === 'SYS' ? 'sys' : 'rx';
            return `
            <div class="serial-line serial-line--${dir}">
                <span class="serial-line__time">${this.#escapeHtml(row.time)}</span>
                <span class="serial-line__dir serial-line__dir--${dir}">${this.#escapeHtml(row.dir)}</span>
                <span class="serial-line__text">${this.#escapeHtml(row.text)}</span>
            </div>`;
        }).join('');
        if (autoscroll) {
            container.scrollTop = container.scrollHeight;
        }
    }

    updateClock() {
        const now = new Date();
        const timeString = now.toLocaleString('en-US', {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hour12: false,
        }).replace(',', '');
        this.#elements.currentTime.textContent = timeString;
    }

    showAlertFormError(message) {
        if (!message) {
            this.#elements.alertFormError.textContent = '';
            this.#elements.alertFormError.classList.add('hidden');
            return;
        }
        this.#elements.alertFormError.textContent = message;
        this.#elements.alertFormError.classList.remove('hidden');
    }

    openAlertSettings(thresholds, criticalRanges, seaLevelHpa, tempUnit = 'C') {
        const fmtT = (c) => Number(UnitUtils.toDisplayTemp(c, tempUnit).toFixed(1));
        this.#elements.modalTempUnit.textContent = UnitUtils.unitSymbol(tempUnit);
        this.#elements.tempCritMin.value = fmtT(criticalRanges.temperature.critical_min);
        this.#elements.tempMin.value = fmtT(thresholds.temperature.min);
        this.#elements.tempMax.value = fmtT(thresholds.temperature.max);
        this.#elements.tempCritMax.value = fmtT(criticalRanges.temperature.critical_max);

        this.#elements.humidityCritMin.value = criticalRanges.humidity.critical_min;
        this.#elements.humidityMin.value = thresholds.humidity.min;
        this.#elements.humidityMax.value = thresholds.humidity.max;
        this.#elements.humidityCritMax.value = criticalRanges.humidity.critical_max;

        this.#elements.pressureCritMin.value = criticalRanges.pressure.critical_min;
        this.#elements.pressureMin.value = thresholds.pressure.min;
        this.#elements.pressureMax.value = thresholds.pressure.max;
        this.#elements.pressureCritMax.value = criticalRanges.pressure.critical_max;

        this.#elements.seaLevelHpa.value = seaLevelHpa.toFixed(2);
        this.showAlertFormError('');
        this.#elements.alertModal.classList.remove('hidden');
    }

    closeAlertSettings() {
        this.#elements.alertModal.classList.add('hidden');
    }

    getAlertSettingsValues(tempUnit = 'C') {
        const toC = (raw) => Number(UnitUtils.toCanonicalTemp(parseFloat(raw), tempUnit).toFixed(2));
        return {
            temperature: {
                critical_min: toC(this.#elements.tempCritMin.value),
                min: toC(this.#elements.tempMin.value),
                max: toC(this.#elements.tempMax.value),
                critical_max: toC(this.#elements.tempCritMax.value),
            },
            humidity: {
                critical_min: parseFloat(this.#elements.humidityCritMin.value),
                min: parseFloat(this.#elements.humidityMin.value),
                max: parseFloat(this.#elements.humidityMax.value),
                critical_max: parseFloat(this.#elements.humidityCritMax.value),
            },
            pressure: {
                critical_min: parseFloat(this.#elements.pressureCritMin.value),
                min: parseFloat(this.#elements.pressureMin.value),
                max: parseFloat(this.#elements.pressureMax.value),
                critical_max: parseFloat(this.#elements.pressureCritMax.value),
            },
            seaLevelHpa: parseFloat(this.#elements.seaLevelHpa.value),
        };
    }

    updateActiveTimeRangeButton(timeRange) {
        this.#elements.timeRangeButtons.forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.time === timeRange);
        });
    }
}

/**
 * @class ChartManager
 * Encapsulates Chart.js lifecycle and theme styling.
 */
class ChartManager {
    #chart = null;
    #ctx;
    #tempUnit = 'C';
    #chartView = 'all';
    #extrema = {
        temperature: { minIdx: -1, maxIdx: -1 },
        humidity: { minIdx: -1, maxIdx: -1 },
        pressure: { minIdx: -1, maxIdx: -1 },
        dewpoint: { minIdx: -1, maxIdx: -1 },
    };

    constructor(canvasId) {
        this.#ctx = document.getElementById(canvasId).getContext('2d');
    }

    init(initialData, tempUnit = 'C', chartView = 'all') {
        this.#tempUnit = tempUnit;
        this.#chartView = chartView || 'all';
        this.#computeExtrema(initialData);
        this.#chart = new Chart(this.#ctx, {
            type: 'line',
            data: {
                labels: initialData.map((d) => d.timestamp),
                datasets: this.#createDatasets(initialData),
            },
            options: this.#createChartOptions(),
        });
        this.updateTheme();
        this.#applyViewAxes();
    }

    #findExtrema(values) {
        let minIdx = -1;
        let maxIdx = -1;
        let minVal = Infinity;
        let maxVal = -Infinity;
        let validCount = 0;
        values.forEach((val, idx) => {
            if (typeof val !== 'number' || !Number.isFinite(val)) return;
            validCount += 1;
            if (val < minVal) {
                minVal = val;
                minIdx = idx;
            }
            if (val > maxVal) {
                maxVal = val;
                maxIdx = idx;
            }
        });
        if (validCount < 2 || minVal === maxVal) return { minIdx: -1, maxIdx: -1 };
        return { minIdx, maxIdx };
    }

    #computeExtrema(data) {
        const dpVals = data.map((d) => {
            const dpC = WeatherMetrics.dewPoint(d.temperature, d.humidity);
            return dpC !== null ? UnitUtils.toDisplayTemp(dpC, this.#tempUnit) : null;
        });
        this.#extrema = {
            temperature: this.#findExtrema(data.map((d) => d.temperature)),
            humidity: this.#findExtrema(data.map((d) => d.humidity)),
            pressure: this.#findExtrema(data.map((d) => d.pressure)),
            dewpoint: this.#findExtrema(dpVals),
        };
    }

    #pointRadiusFn(seriesKey) {
        return (ctx) => {
            const ex = this.#extrema[seriesKey];
            if (ctx.dataIndex === ex.minIdx || ctx.dataIndex === ex.maxIdx) return 5;
            return this.#chartView === 'all' ? 1.25 : 1.75;
        };
    }

    #pointStyleFn(seriesKey) {
        return (ctx) => {
            const ex = this.#extrema[seriesKey];
            if (ctx.dataIndex === ex.minIdx || ctx.dataIndex === ex.maxIdx) return 'rectRot';
            return 'circle';
        };
    }

    #pressureDataForView(data) {
        const isSingle = this.#chartView === 'pressure';
        return data.map((d) => {
            if (d.pressure === null || d.pressure === undefined) return null;
            return isSingle ? d.pressure : d.pressure - 1000;
        });
    }

    #dewPointData(data) {
        return data.map((d) => {
            const dpC = WeatherMetrics.dewPoint(d.temperature, d.humidity);
            return dpC !== null ? UnitUtils.toDisplayTemp(dpC, this.#tempUnit) : null;
        });
    }

    #createDatasets(data) {
        const styles = getComputedStyle(document.body);
        const unitLabel = UnitUtils.unitSymbol(this.#tempUnit);
        const view = this.#chartView;
        return [{
            label: `Temperature (${unitLabel})`,
            data: data.map((d) => UnitUtils.toDisplayTemp(d.temperature, this.#tempUnit)),
            borderColor: styles.getPropertyValue('--chart-color-temp').trim(),
            backgroundColor: styles.getPropertyValue('--chart-bg-temp').trim(),
            borderWidth: 2,
            pointRadius: this.#pointRadiusFn('temperature'),
            pointStyle: this.#pointStyleFn('temperature'),
            pointHoverRadius: 5,
            pointBorderWidth: 1.5,
            tension: 0.22,
            spanGaps: true,
            fill: view === 'temperature',
            hidden: view !== 'all' && view !== 'temperature',
        }, {
            label: 'Humidity (%)',
            data: data.map((d) => d.humidity),
            borderColor: styles.getPropertyValue('--chart-color-humidity').trim(),
            backgroundColor: styles.getPropertyValue('--chart-bg-humidity').trim(),
            borderWidth: 2,
            pointRadius: this.#pointRadiusFn('humidity'),
            pointStyle: this.#pointStyleFn('humidity'),
            pointHoverRadius: 5,
            pointBorderWidth: 1.5,
            tension: 0.22,
            spanGaps: true,
            fill: view === 'humidity',
            hidden: view !== 'all' && view !== 'humidity',
        }, {
            label: 'Pressure (hPa)',
            data: this.#pressureDataForView(data),
            borderColor: styles.getPropertyValue('--chart-color-pressure').trim(),
            backgroundColor: styles.getPropertyValue('--chart-bg-pressure').trim(),
            borderWidth: 2,
            pointRadius: this.#pointRadiusFn('pressure'),
            pointStyle: this.#pointStyleFn('pressure'),
            pointHoverRadius: 5,
            pointBorderWidth: 1.5,
            tension: 0.22,
            yAxisID: view === 'pressure' ? 'y' : 'pressure',
            spanGaps: true,
            fill: view === 'pressure',
            hidden: view !== 'all' && view !== 'pressure',
        }, {
            label: `Dew Point (${unitLabel})`,
            data: this.#dewPointData(data),
            borderColor: styles.getPropertyValue('--chart-color-dewpoint').trim(),
            backgroundColor: styles.getPropertyValue('--chart-bg-dewpoint').trim(),
            borderWidth: 2,
            pointRadius: this.#pointRadiusFn('dewpoint'),
            pointStyle: this.#pointStyleFn('dewpoint'),
            pointHoverRadius: 5,
            pointBorderWidth: 1.5,
            tension: 0.22,
            spanGaps: true,
            fill: view === 'dewpoint',
            hidden: view !== 'dewpoint',
        }];
    }

    #createChartOptions() {
        const self = this;
        return {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { intersect: false, mode: 'index' },
            plugins: {
                legend: { display: false },
                tooltip: {
                    padding: 10,
                    cornerRadius: 4,
                    titleFont: { family: "'IBM Plex Mono', monospace", size: 11 },
                    bodyFont: { family: "'IBM Plex Mono', monospace", size: 12 },
                    callbacks: {
                        label(context) {
                            const label = context.dataset.label || '';
                            if (context.parsed.y === null) return label;
                            const keyMap = ['temperature', 'humidity', 'pressure', 'dewpoint'];
                            const key = keyMap[context.datasetIndex] || 'temperature';
                            const ex = self.#extrema[key];
                            const tag = context.dataIndex === ex.maxIdx ? ' [MAX]' : context.dataIndex === ex.minIdx ? ' [MIN]' : '';
                            if (key === 'pressure' && self.#chartView !== 'pressure') {
                                return `${label}: ${(context.parsed.y + 1000).toFixed(1)}${tag}`;
                            }
                            return `${label}: ${context.parsed.y.toFixed(1)}${tag}`;
                        },
                    },
                },
            },
            scales: {
                x: {
                    title: { display: false },
                    ticks: {
                        maxRotation: 0,
                        autoSkipPadding: 18,
                        font: { family: "'IBM Plex Mono', monospace", size: 11 },
                    },
                    grid: { display: false },
                },
                y: {
                    type: 'linear',
                    position: 'left',
                    title: {
                        display: true,
                        text: `${UnitUtils.unitSymbol(this.#tempUnit)} / % RH`,
                        font: { family: "'Manrope', sans-serif", size: 11, weight: '600' },
                    },
                    ticks: { font: { family: "'IBM Plex Mono', monospace", size: 11 } },
                    border: { display: false },
                },
                pressure: {
                    type: 'linear',
                    position: 'right',
                    title: {
                        display: true,
                        text: 'hPa (offset −1000)',
                        font: { family: "'Manrope', sans-serif", size: 11, weight: '600' },
                    },
                    ticks: { font: { family: "'IBM Plex Mono', monospace", size: 11 } },
                    grid: { drawOnChartArea: false },
                    border: { display: false },
                },
            },
        };
    }

    #applyViewAxes() {
        if (!this.#chart) return;
        const unitLabel = UnitUtils.unitSymbol(this.#tempUnit);
        const axisTitles = {
            all: `${unitLabel} / % RH`,
            temperature: `Temperature (${unitLabel})`,
            humidity: 'Relative Humidity (%)',
            pressure: 'Pressure (hPa)',
            dewpoint: `Dew Point (${unitLabel})`,
        };
        this.#chart.options.scales.y.display = true;
        this.#chart.options.scales.y.title.text = axisTitles[this.#chartView] || axisTitles.all;
        this.#chart.options.scales.pressure.display = this.#chartView === 'all';
    }

    update(data, tempUnit = this.#tempUnit, chartView = this.#chartView) {
        if (!this.#chart) return;
        this.#tempUnit = tempUnit;
        this.#chartView = chartView || 'all';
        this.#computeExtrema(data);

        const unitLabel = UnitUtils.unitSymbol(this.#tempUnit);
        const view = this.#chartView;
        this.#chart.data.labels = data.map((item) => item.timestamp);

        const ds = this.#chart.data.datasets;
        ds[0].label = `Temperature (${unitLabel})`;
        ds[0].data = data.map((item) => UnitUtils.toDisplayTemp(item.temperature, this.#tempUnit));
        ds[0].fill = view === 'temperature';
        ds[0].hidden = view !== 'all' && view !== 'temperature';

        ds[1].data = data.map((item) => item.humidity);
        ds[1].fill = view === 'humidity';
        ds[1].hidden = view !== 'all' && view !== 'humidity';

        ds[2].data = this.#pressureDataForView(data);
        ds[2].yAxisID = view === 'pressure' ? 'y' : 'pressure';
        ds[2].fill = view === 'pressure';
        ds[2].hidden = view !== 'all' && view !== 'pressure';

        ds[3].label = `Dew Point (${unitLabel})`;
        ds[3].data = this.#dewPointData(data);
        ds[3].fill = view === 'dewpoint';
        ds[3].hidden = view !== 'dewpoint';

        this.#applyViewAxes();
        this.#chart.update('none');
    }

    updateTheme() {
        if (!this.#chart) return;
        const styles = getComputedStyle(document.body);
        const textColor = styles.getPropertyValue('--color-text-secondary').trim();
        const gridColor = styles.getPropertyValue('--color-border').trim();
        const surfaceColor = styles.getPropertyValue('--color-surface').trim();
        const primaryText = styles.getPropertyValue('--color-text').trim();

        Object.values(this.#chart.options.scales).forEach((scale) => {
            if (scale.grid) scale.grid.color = gridColor;
            if (scale.ticks) scale.ticks.color = textColor;
            if (scale.title) scale.title.color = textColor;
        });

        this.#chart.options.plugins.tooltip.backgroundColor = surfaceColor;
        this.#chart.options.plugins.tooltip.titleColor = textColor;
        this.#chart.options.plugins.tooltip.bodyColor = primaryText;
        this.#chart.options.plugins.tooltip.borderColor = gridColor;
        this.#chart.options.plugins.tooltip.borderWidth = 1;

        const pairs = [
            ['--chart-color-temp', '--chart-bg-temp'],
            ['--chart-color-humidity', '--chart-bg-humidity'],
            ['--chart-color-pressure', '--chart-bg-pressure'],
            ['--chart-color-dewpoint', '--chart-bg-dewpoint'],
        ];
        pairs.forEach(([strokeVar, fillVar], i) => {
            const ds = this.#chart.data.datasets[i];
            if (!ds) return;
            const stroke = styles.getPropertyValue(strokeVar).trim();
            const fill = styles.getPropertyValue(fillVar).trim();
            ds.borderColor = stroke;
            ds.backgroundColor = fill;
            ds.pointBackgroundColor = surfaceColor;
            ds.pointBorderColor = stroke;
        });
        this.#chart.update();
    }
}

/**
 * @class IoTDashboard
 * Main orchestrator for multi-device telemetry, controls, persistence, alerts, and exports.
 */
class IoTDashboard {
    #criticalRanges = {
        temperature: { critical_min: 15, critical_max: 35 },
        humidity: { critical_min: 30, critical_max: 90 },
        pressure: { critical_min: 980, critical_max: 1030 },
    };
    #thresholds = {
        temperature: { min: 18, max: 28 },
        humidity: { min: 40, max: 80 },
        pressure: { min: 995, max: 1015 },
    };
    #devices = new Map();
    #allReadings = [];
    #alerts = [];
    #rawLog = [];
    #serialLog = [];
    #consoleTab = 'telemetry';
    #serialAutoscroll = true;
    #serialCmdHistory = [];
    #serialHistoryIdx = -1;
    #selectedDevice = 'all';
    #currentTimeRange = '1H';
    #tempUnit = 'C';
    #seaLevelHpa = 1013.25;
    #notificationsEnabled = false;
    #chartView = 'all';
    #refreshIntervalMs = 5000;
    #collecting = true;
    #serialConnected = false;
    #wsConnected = false;
    #hasLiveTelemetry = false;
    #mqttState = { connected: false, connecting: false, brokerUrl: '', topicPrefix: 'sensors', username: '', messagesReceived: 0, messagesPublished: 0, lastError: null };
    #cacheTimer = null;

    #ui;
    #chart;
    #connector;
    #wsConnector;
    #simulator;

    constructor() {
        this.#chart = new ChartManager('sensorChart');
        this.#ui = new UIManager(this.#chart);
        this.#connector = new SerialConnector(
            (data) => this.#handleIncomingReading(data, 'ESP32_USB', true),
            (isConnected) => this.#handleSerialStateChange(isConnected),
            (entry) => this.#appendSerialLine(entry)
        );
        this.#wsConnector = new WebSocketConnector(
            (data) => this.#handleWebSocketMessage(data),
            (isConnected) => this.#handleWebSocketStateChange(isConnected)
        );
        this.#simulator = new DemoSimulator((reading) => {
            this.#handleIncomingReading(reading, 'ESP32_DEMO', false);
        });
    }

    init() {
        this.#ui.initTheme();
        this.#loadLocalCache();
        this.#ui.setUnitState(this.#tempUnit);
        this.#ui.setChartViewState(this.#chartView);
        this.#syncNotificationButton();
        this.#chart.init(this.#getFilteredReadings(), this.#tempUnit, this.#chartView);

        this.#ui.bindEventListeners({
            onConnect: () => this.#handleConnect(),
            onToggleDemo: () => this.#handleToggleDemo(),
            onChangeUnit: (unit) => this.#changeUnit(unit),
            onChangeTimeRange: (time) => this.#changeTimeRange(time),
            onChangeChartView: (view) => this.#changeChartView(view),
            onClearChart: () => this.#clearChartData(),
            onSelectDevice: (deviceId) => this.#selectDevice(deviceId),
            onChangeRefreshRate: (ms) => this.#changeRefreshRate(ms),
            onStartAction: () => this.#startAction(),
            onStopAction: () => this.#stopAction(),
            onClearHistory: () => this.#clearChartData(),
            onResetData: () => this.#resetData(),
            onToggleCollection: () => this.#toggleCollection(),
            onToggleNotifications: () => this.#toggleNotifications(),
            onAcknowledgeAlert: (id) => this.#acknowledgeAlert(id),
            onClearAlerts: () => this.#clearAlerts(),
            onClearLog: () => this.#clearActiveConsole(),
            onChangeConsoleTab: (tab) => this.#changeConsoleTab(tab),
            onDownloadSerialLog: () => this.#downloadSerialLog(),
            onChangeBaudRate: (rate) => this.#connector.setBaudRate(rate),
            onToggleAutoscroll: () => this.#toggleSerialAutoscroll(),
            onSendSerial: (text, lineEnding) => this.#sendSerialLine(text, lineEnding),
            onSerialHistoryNav: (delta) => this.#navigateSerialHistory(delta),
            onExportJson: () => this.#exportJson(),
            onExportCsv: () => this.#exportCsv(),
            onOpenAlertSettings: () => this.#ui.openAlertSettings(this.#thresholds, this.#criticalRanges, this.#seaLevelHpa, this.#tempUnit),
            onCloseAlertSettings: () => this.#ui.closeAlertSettings(),
            onSaveAlertSettings: () => this.#saveAlertSettings(),
            onOpenMqttModal: () => this.#openMqttModal(),
            onCloseMqttModal: () => this.#ui.closeMqttModal(),
            onConnectMqtt: () => this.#connectMqtt(),
            onDisconnectMqtt: () => this.#disconnectMqtt(),
        });

        this.#ui.updateClock();
        setInterval(() => this.#ui.updateClock(), 1000);
        // Periodically refresh node health & packet age without requiring new data
        setInterval(() => {
            this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
            const active = this.#getActiveDeviceSnapshot();
            if (active) this.#ui.updateDeviceInfo(active);
        }, 5000);

        this.#ui.setControlState(this.#refreshIntervalMs, this.#collecting);
        this.#syncActionButtons();
        this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
        this.#renderActiveView();

        this.#hydrateFromBackend();
        this.#wsConnector.connect();
    }

    #loadLocalCache() {
        try {
            const savedUnit = localStorage.getItem(STORAGE_KEYS.tempUnit);
            if (savedUnit === 'C' || savedUnit === 'F') this.#tempUnit = savedUnit;

            const savedQnh = parseFloat(localStorage.getItem(STORAGE_KEYS.seaLevelHpa));
            if (Number.isFinite(savedQnh) && savedQnh >= 850 && savedQnh <= 1100) {
                this.#seaLevelHpa = savedQnh;
            }

            const savedNotify = localStorage.getItem(STORAGE_KEYS.notificationsEnabled);
            if (savedNotify === 'true' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                this.#notificationsEnabled = true;
            }

            const savedView = localStorage.getItem(STORAGE_KEYS.chartView);
            if (['all', 'temperature', 'humidity', 'pressure', 'dewpoint'].includes(savedView)) {
                this.#chartView = savedView;
            }

            const savedThresholds = localStorage.getItem(STORAGE_KEYS.thresholds);
            if (savedThresholds) {
                const parsed = JSON.parse(savedThresholds);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    for (const key of ['temperature', 'humidity', 'pressure']) {
                        if (parsed[key] && Number.isFinite(parsed[key].min) && Number.isFinite(parsed[key].max)) {
                            this.#thresholds[key] = { min: parsed[key].min, max: parsed[key].max };
                            if (Number.isFinite(parsed[key].critical_min) && Number.isFinite(parsed[key].critical_max)) {
                                this.#criticalRanges[key] = {
                                    critical_min: parsed[key].critical_min,
                                    critical_max: parsed[key].critical_max,
                                };
                            }
                        }
                    }
                }
            }
            const savedDevice = localStorage.getItem(STORAGE_KEYS.selectedDevice);
            if (savedDevice && savedDevice !== 'ESP32_DEMO') this.#selectedDevice = savedDevice;
        } catch {
            // Ignore corrupted cache
        }
    }

    #scheduleLocalCacheSave() {
        if (this.#cacheTimer) return;
        this.#cacheTimer = setTimeout(() => {
            this.#cacheTimer = null;
            try {
                const toCache = this.#allReadings.slice(-200).map((r) => ({
                    deviceId: r.deviceId,
                    timestamp: r.fullTimestamp.getTime(),
                    temperature: r.temperature,
                    humidity: r.humidity,
                    pressure: r.pressure,
                    firmware: r.firmware,
                    signal: r.signal,
                    battery: r.battery,
                }));
                const combinedThresholds = {};
                for (const key of ['temperature', 'humidity', 'pressure']) {
                    combinedThresholds[key] = { ...this.#thresholds[key], ...this.#criticalRanges[key] };
                }
                localStorage.setItem(STORAGE_KEYS.readingsCache, JSON.stringify(toCache));
                localStorage.setItem(STORAGE_KEYS.thresholds, JSON.stringify(combinedThresholds));
                localStorage.setItem(STORAGE_KEYS.selectedDevice, this.#selectedDevice);
                localStorage.setItem(STORAGE_KEYS.tempUnit, this.#tempUnit);
                localStorage.setItem(STORAGE_KEYS.seaLevelHpa, String(this.#seaLevelHpa));
                localStorage.setItem(STORAGE_KEYS.notificationsEnabled, String(this.#notificationsEnabled));
                localStorage.setItem(STORAGE_KEYS.chartView, this.#chartView);
            } catch {
                // Storage quota reached or unavailable
            }
        }, 600);
    }

    async #hydrateFromBackend() {
        try {
            const [historyRes, threshRes, devicesRes, alertsRes, mqttRes] = await Promise.all([
                fetch('/api/sensors?limit=5000').catch(() => null),
                fetch('/api/thresholds').catch(() => null),
                fetch('/api/devices').catch(() => null),
                fetch('/api/alerts').catch(() => null),
                fetch('/api/mqtt/status').catch(() => null),
            ]);

            if (mqttRes?.ok) {
                this.#mqttState = await mqttRes.json();
                this.#ui.updateMqttStatus(this.#mqttState);
                this.#updateConnectionBanner();
            }

            if (historyRes?.ok) {
                const history = await historyRes.json();
                if (Array.isArray(history)) {
                    history
                        .filter((r) => this.#isValidReading(r))
                        .forEach((r) => this.#storeReading(r, 'ESP32_WIFI', false));
                    this.#allReadings.sort((a, b) => a.fullTimestamp - b.fullTimestamp);
                }
            }

            if (threshRes?.ok) {
                const data = await threshRes.json();
                for (const key of ['temperature', 'humidity', 'pressure']) {
                    if (data[key] && Number.isFinite(data[key].min) && Number.isFinite(data[key].max)) {
                        this.#thresholds[key] = { min: data[key].min, max: data[key].max };
                        if (Number.isFinite(data[key].critical_min) && Number.isFinite(data[key].critical_max)) {
                            this.#criticalRanges[key] = {
                                critical_min: data[key].critical_min,
                                critical_max: data[key].critical_max,
                            };
                        }
                    }
                }
            }

            if (devicesRes?.ok) {
                const devList = await devicesRes.json();
                if (Array.isArray(devList)) {
                    devList.forEach((dev) => {
                        const existing = this.#ensureDevice(dev.device_id);
                        existing.firmwareVersion = dev.firmware_version || existing.firmwareVersion;
                        existing.lastUpdate = dev.last_seen || existing.lastUpdate;
                        if (typeof dev.signal === 'number') existing.signalStrength = dev.signal;
                        if (typeof dev.battery === 'number') existing.batteryLevel = dev.battery;
                        if (dev.control) existing.control = dev.control;
                    });
                }
            }

            if (alertsRes?.ok) {
                const serverAlerts = await alertsRes.json();
                if (Array.isArray(serverAlerts)) {
                    this.#alerts = serverAlerts.map((a) => this.#normalizeServerAlert(a));
                }
            }

            this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
            this.#syncControlsToSelectedDevice();
            this.#updateConnectionBanner();
            this.#renderActiveView();
        } catch {
            // Standalone/offline fallback uses local cache
        }
    }

    #normalizeServerAlert(a) {
        const parsed = a.timestamp ? new Date(a.timestamp) : new Date();
        const dt = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
        return {
            id: a.id,
            deviceId: a.device_id,
            timestamp: dt.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' }),
            fullTimestamp: dt,
            type: a.severity || 'warning',
            sensor: a.alert_type || 'system',
            message: a.message || '',
            acknowledged: Boolean(a.acknowledged),
        };
    }

    #ensureDevice(deviceId) {
        if (!this.#devices.has(deviceId)) {
            this.#devices.set(deviceId, {
                deviceId,
                firmwareVersion: 'N/A',
                lastUpdate: null,
                signalStrength: null,
                batteryLevel: null,
                previous: {},
                latest: null,
                control: { publishIntervalMs: this.#refreshIntervalMs, collecting: this.#collecting },
            });
        }
        return this.#devices.get(deviceId);
    }

    #updateConnectionBanner() {
        const demoRunning = this.#simulator.isRunning();
        const liveParts = [];
        if (this.#serialConnected) liveParts.push('USB');
        if (this.#wsConnected && this.#hasLiveTelemetry) liveParts.push('WebSocket');
        if (this.#mqttState?.connected) liveParts.push('MQTT');

        if (liveParts.length > 0) {
            const suffix = demoRunning ? ' + Demo' : '';
            this.#ui.setConnectionState('live', `Connected (${liveParts.join(' + ')}${suffix})`, this.#serialConnected);
            this.#ui.setSidebarBanner('live', `Live Stream Active (${liveParts.join(' + ')}${suffix})`);
        } else if (demoRunning) {
            this.#ui.setConnectionState('demo', 'DEMO', this.#serialConnected);
            this.#ui.setSidebarBanner('demo', 'Demo Active — Connect USB for live ESP32');
        } else {
            this.#ui.setConnectionState('idle', 'Idle', this.#serialConnected);
            this.#ui.setSidebarBanner('standby', 'Standby — Start Demo or Connect USB for live ESP32');
        }
        this.#syncActionButtons();
    }

    #syncActionButtons() {
        const demoRunning = this.#simulator.isRunning();
        const hasLive = this.#serialConnected || (this.#wsConnected && this.#hasLiveTelemetry) || Boolean(this.#mqttState?.connected);
        const isStreaming = (demoRunning || hasLive) && this.#collecting;
        this.#ui.setActionButtonsState({
            canStart: !isStreaming,
            canStop: demoRunning || hasLive,
        });
    }

    async #handleConnect() {
        if (!this.#connector.isSupported()) {
            const msg = 'Web Serial API is not supported in this browser. Use Chrome/Edge, or connect over WiFi HTTP/WebSocket or Start Demo.';
            this.#appendSerialLine({ dir: 'SYS', text: msg });
            this.#addLocalAlert('warning', 'System', msg);
            this.#renderActiveView();
            return;
        }
        if (!this.#connector.isConnected() && !this.#connector.isAllowedByPolicy()) {
            const msg = 'USB Serial is blocked inside embedded preview frames. Open this app directly in a new Chrome/Edge tab for USB, or use WiFi HTTP/WebSocket or Start Demo.';
            this.#appendSerialLine({ dir: 'SYS', text: msg });
            this.#addLocalAlert('warning', 'System', msg);
            this.#renderActiveView();
            return;
        }
        const result = await this.#connector.toggleConnection();
        if (result && !result.ok && result.message) {
            this.#appendSerialLine({ dir: 'SYS', text: result.message });
            this.#addLocalAlert('warning', 'System', result.message);
            this.#renderActiveView();
        }
    }

    #handleToggleDemo() {
        if (this.#simulator.isRunning()) {
            this.#simulator.stop();
            this.#ui.setDemoState(false);
        } else {
            this.#collecting = true;
            this.#simulator.start(this.#refreshIntervalMs);
            this.#ui.setDemoState(true);
            this.#ui.setControlState(this.#refreshIntervalMs, true);
            this.#selectedDevice = 'ESP32_DEMO';
        }
        this.#updateConnectionBanner();
        this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
        this.#renderActiveView();
    }

    #handleSerialStateChange(isConnected) {
        this.#serialConnected = isConnected;
        this.#ui.setSerialConnectedState(isConnected);
        this.#updateConnectionBanner();
        if (isConnected) {
            this.#changeConsoleTab('serial');
            this.#connector.sendCommand({
                cmd: 'config',
                interval: this.#refreshIntervalMs,
                collecting: this.#collecting,
            });
        }
    }

    #handleWebSocketStateChange(isConnected) {
        this.#wsConnected = isConnected;
        this.#updateConnectionBanner();
    }

    #handleWebSocketMessage(data) {
        switch (data.type) {
            case 'status': {
                if (data.device_id) {
                    const dev = this.#ensureDevice(data.device_id);
                    if (data.firmware_version) dev.firmwareVersion = data.firmware_version;
                    if (data.last_seen) dev.lastUpdate = data.last_seen;
                    this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
                    this.#renderActiveView();
                }
                return;
            }
            case 'control': {
                if (data.deviceId) {
                    const dev = this.#ensureDevice(data.deviceId);
                    dev.control = {
                        publishIntervalMs: data.publishIntervalMs,
                        collecting: data.collecting,
                    };
                    if (this.#selectedDevice === data.deviceId || this.#selectedDevice === 'all') {
                        this.#refreshIntervalMs = data.publishIntervalMs;
                        this.#collecting = data.collecting;
                        this.#ui.setControlState(this.#refreshIntervalMs, this.#collecting);
                    }
                    this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
                    this.#renderActiveView();
                }
                return;
            }
            case 'thresholds': {
                if (data.thresholds) {
                    for (const key of ['temperature', 'humidity', 'pressure']) {
                        const entry = data.thresholds[key];
                        if (!entry) continue;
                        this.#thresholds[key] = { min: entry.min, max: entry.max };
                        if (Number.isFinite(entry.critical_min) && Number.isFinite(entry.critical_max)) {
                            this.#criticalRanges[key] = {
                                critical_min: entry.critical_min,
                                critical_max: entry.critical_max,
                            };
                        }
                    }
                    this.#scheduleLocalCacheSave();
                    this.#renderActiveView();
                }
                return;
            }
            case 'alert': {
                if (data.alert && !this.#alerts.some((a) => a.id === data.alert.id)) {
                    const normalized = this.#normalizeServerAlert(data.alert);
                    this.#alerts.unshift(normalized);
                    if (this.#alerts.length > 200) this.#alerts.pop();
                    this.#maybeNotify(normalized);
                    this.#renderActiveView();
                }
                return;
            }
            case 'alert_ack': {
                const target = this.#alerts.find((a) => a.id === data.id);
                if (target) {
                    target.acknowledged = true;
                    this.#renderActiveView();
                }
                return;
            }
            case 'alerts_cleared': {
                if (data.deviceId === 'all') {
                    this.#alerts = [];
                } else {
                    this.#alerts = this.#alerts.filter((a) => a.deviceId !== data.deviceId);
                }
                this.#renderActiveView();
                return;
            }
            case 'mqtt_status': {
                if (data.mqtt) {
                    this.#mqttState = data.mqtt;
                    this.#ui.updateMqttStatus(this.#mqttState);
                    this.#updateConnectionBanner();
                }
                return;
            }
            default:
                this.#handleIncomingReading(data, 'ESP32_WIFI', false);
        }
    }

    async #openMqttModal() {
        try {
            const res = await fetch('/api/mqtt/status');
            if (res.ok) this.#mqttState = await res.json();
        } catch {
            // Keep cached state
        }
        this.#ui.openMqttModal(this.#mqttState);
    }

    async #connectMqtt() {
        const values = this.#ui.getMqttFormValues();
        try {
            const res = await fetch('/api/mqtt/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(values),
            });
            const data = await res.json();
            if (!res.ok) {
                this.#mqttState = { ...this.#mqttState, connected: false, connecting: false, lastError: data.error || 'Failed to connect' };
            } else {
                this.#mqttState = data;
            }
        } catch {
            this.#mqttState = { ...this.#mqttState, lastError: 'Server unreachable.' };
        }
        this.#ui.updateMqttStatus(this.#mqttState);
        this.#updateConnectionBanner();
    }

    async #disconnectMqtt() {
        try {
            const res = await fetch('/api/mqtt/disconnect', { method: 'POST' });
            if (res.ok) this.#mqttState = await res.json();
        } catch {
            // Ignore
        }
        this.#ui.updateMqttStatus(this.#mqttState);
        this.#updateConnectionBanner();
    }

    #isValidReading(data) {
        return (
            data &&
            typeof data.temperature === 'number' &&
            Number.isFinite(data.temperature) &&
            typeof data.humidity === 'number' &&
            Number.isFinite(data.humidity) &&
            typeof data.pressure === 'number' &&
            Number.isFinite(data.pressure)
        );
    }

    #storeReading(data, fallbackDeviceId, checkLocalAlerts) {
        const rawId = data.deviceId || fallbackDeviceId;
        const deviceId = String(rawId ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64) || fallbackDeviceId;
        const dev = this.#ensureDevice(deviceId);
        const dt = data.timestamp && data.timestamp > 1000000000000 ? new Date(data.timestamp) : new Date();

        if (dev.latest) {
            dev.previous = {
                temperature: { current: dev.latest.temperature },
                humidity: { current: dev.latest.humidity },
                pressure: { current: dev.latest.pressure },
            };
        }

        const entry = {
            deviceId,
            timestamp: dt.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' }),
            fullTimestamp: dt,
            temperature: data.temperature,
            humidity: data.humidity,
            pressure: data.pressure,
            firmware: data.firmware || dev.firmwareVersion,
            signal: typeof data.signal === 'number' && Number.isFinite(data.signal) ? data.signal : dev.signalStrength,
            battery: typeof data.battery === 'number' && Number.isFinite(data.battery) ? data.battery : dev.batteryLevel,
        };

        dev.latest = entry;
        dev.lastUpdate = dt.toISOString();
        if (data.firmware) dev.firmwareVersion = data.firmware;
        if (typeof data.signal === 'number' && Number.isFinite(data.signal)) dev.signalStrength = data.signal;
        if (typeof data.battery === 'number' && Number.isFinite(data.battery)) dev.batteryLevel = data.battery;

        this.#allReadings.push(entry);
        if (this.#allReadings.length > 5000) this.#allReadings.shift();

        if (checkLocalAlerts) {
            this.#evaluateLocalAlerts(deviceId, entry);
        }
    }

    #appendRawLog(source, payload) {
        const time = new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
        this.#rawLog.unshift({ time, source, payload });
        if (this.#rawLog.length > 80) this.#rawLog.pop();
    }

    #changeConsoleTab(tab) {
        this.#consoleTab = tab === 'serial' ? 'serial' : 'telemetry';
        this.#ui.setConsoleTab(this.#consoleTab);
        if (this.#consoleTab === 'serial') {
            this.#ui.updateSerialMonitor(this.#serialLog, this.#serialAutoscroll);
        }
    }

    #appendSerialLine({ dir, text }) {
        const now = new Date();
        const time = `${now.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}.${String(now.getMilliseconds()).padStart(3, '0')}`;
        this.#serialLog.push({ time, dir, text: String(text ?? '') });
        if (this.#serialLog.length > 500) this.#serialLog.shift();
        if (this.#consoleTab === 'serial') {
            this.#ui.updateSerialMonitor(this.#serialLog, this.#serialAutoscroll);
        }
    }

    #toggleSerialAutoscroll() {
        this.#serialAutoscroll = !this.#serialAutoscroll;
        this.#ui.setSerialAutoscroll(this.#serialAutoscroll);
        if (this.#serialAutoscroll) {
            this.#ui.updateSerialMonitor(this.#serialLog, true);
        }
    }

    async #sendSerialLine(text, lineEnding) {
        if (!this.#connector.isConnected()) return;
        const ok = await this.#connector.sendRaw(text, lineEnding);
        if (ok) {
            if (text && this.#serialCmdHistory[this.#serialCmdHistory.length - 1] !== text) {
                this.#serialCmdHistory.push(text);
                if (this.#serialCmdHistory.length > 50) this.#serialCmdHistory.shift();
            }
            this.#serialHistoryIdx = this.#serialCmdHistory.length;
            this.#ui.clearSerialInput();
        }
    }

    #navigateSerialHistory(delta) {
        if (this.#serialCmdHistory.length === 0) return null;
        if (this.#serialHistoryIdx === -1) this.#serialHistoryIdx = this.#serialCmdHistory.length;
        const nextIdx = Math.max(0, Math.min(this.#serialCmdHistory.length, this.#serialHistoryIdx + delta));
        this.#serialHistoryIdx = nextIdx;
        return nextIdx === this.#serialCmdHistory.length ? '' : this.#serialCmdHistory[nextIdx];
    }

    #downloadSerialLog() {
        const lines = this.#serialLog.map((row) => `[${row.time}] [${row.dir}] ${row.text}`);
        const content = lines.join('\n') || 'No serial output recorded.';
        this.#downloadFile(content, this.#exportFilename('log'), 'text/plain;charset=utf-8;');
    }

    #clearActiveConsole() {
        if (this.#consoleTab === 'serial') {
            this.#serialLog = [];
            this.#ui.updateSerialMonitor(this.#serialLog, this.#serialAutoscroll);
            return;
        }
        this.#rawLog = [];
        this.#ui.updateRawLog(this.#rawLog);
    }

    #handleIncomingReading(data, fallbackDeviceId, checkLocalAlerts) {
        if (!this.#isValidReading(data)) return;
        const isDemo = (data.deviceId || fallbackDeviceId) === 'ESP32_DEMO';
        if (!isDemo) {
            this.#hasLiveTelemetry = true;
            this.#updateConnectionBanner();
        }
        const srcId = String(data.deviceId || fallbackDeviceId || 'ESP32').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 16);
        this.#appendRawLog(srcId, `T:${data.temperature.toFixed(1)}C RH:${data.humidity.toFixed(1)}% P:${data.pressure.toFixed(1)}hPa`);
        this.#storeReading(data, fallbackDeviceId, checkLocalAlerts || isDemo);
        this.#ui.updateDeviceOptions(Array.from(this.#devices.values()), this.#selectedDevice);
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #selectDevice(deviceId) {
        this.#selectedDevice = deviceId || 'all';
        this.#syncControlsToSelectedDevice();
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #syncControlsToSelectedDevice() {
        if (this.#selectedDevice !== 'all' && this.#devices.has(this.#selectedDevice)) {
            const dev = this.#devices.get(this.#selectedDevice);
            if (dev.control) {
                this.#refreshIntervalMs = dev.control.publishIntervalMs || this.#refreshIntervalMs;
                this.#collecting = typeof dev.control.collecting === 'boolean' ? dev.control.collecting : this.#collecting;
            }
        }
        this.#ui.setControlState(this.#refreshIntervalMs, this.#collecting);
    }

    async #pushControlUpdate() {
        this.#ui.setControlState(this.#refreshIntervalMs, this.#collecting);
        this.#simulator.setIntervalMs(this.#refreshIntervalMs);
        this.#simulator.setPaused(!this.#collecting);

        if (this.#serialConnected) {
            this.#connector.sendCommand({
                cmd: 'config',
                interval: this.#refreshIntervalMs,
                collecting: this.#collecting,
            });
        }

        const targets =
            this.#selectedDevice !== 'all' && this.#selectedDevice !== 'ESP32_DEMO'
                ? [this.#selectedDevice]
                : Array.from(this.#devices.keys()).filter((id) => id !== 'ESP32_DEMO');

        if (this.#wsConnector.isBrokerMode()) {
            targets.forEach((deviceId) => this.#wsConnector.send({
                cmd: 'control',
                deviceId,
                publishIntervalMs: this.#refreshIntervalMs,
                collecting: this.#collecting,
            }));
            return;
        }

        await Promise.all(
            targets.map((deviceId) =>
                fetch(`/api/devices/${encodeURIComponent(deviceId)}/control`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        publishIntervalMs: this.#refreshIntervalMs,
                        collecting: this.#collecting,
                    }),
                }).catch(() => null)
            )
        );
    }

    #changeRefreshRate(ms) {
        if (!Number.isFinite(ms)) return;
        this.#refreshIntervalMs = ms;
        this.#pushControlUpdate();
    }

    #toggleCollection() {
        this.#collecting = !this.#collecting;
        this.#pushControlUpdate();
        this.#syncActionButtons();
    }

    #startAction() {
        const demoRunning = this.#simulator.isRunning();
        const hasLive = this.#serialConnected || (this.#wsConnected && this.#hasLiveTelemetry) || Boolean(this.#mqttState?.connected);
        if (!demoRunning && !hasLive) {
            this.#handleToggleDemo();
            return;
        }
        this.#collecting = true;
        this.#pushControlUpdate();
        this.#syncActionButtons();
    }

    #stopAction() {
        if (this.#simulator.isRunning()) {
            this.#simulator.stop();
            this.#ui.setDemoState(false);
        }
        const hasLive = this.#serialConnected || (this.#wsConnected && this.#hasLiveTelemetry) || Boolean(this.#mqttState?.connected);
        if (hasLive) {
            this.#collecting = false;
            this.#pushControlUpdate();
        }
        this.#updateConnectionBanner();
        this.#renderActiveView();
    }

    #resetData() {
        if (this.#simulator.isRunning()) {
            this.#simulator.stop();
            this.#ui.setDemoState(false);
        }
        this.#collecting = true;
        this.#allReadings = [];
        this.#rawLog = [];
        this.#alerts = [];
        this.#serialLog = [];
        this.#devices.clear();
        this.#selectedDevice = 'all';
        this.#hasLiveTelemetry = false;
        try {
            localStorage.removeItem(STORAGE_KEYS.readingsCache);
            localStorage.removeItem(STORAGE_KEYS.selectedDevice);
        } catch {
            // Ignore storage errors
        }
        this.#ui.setControlState(this.#refreshIntervalMs, true);
        this.#ui.updateDeviceOptions([], 'all');
        this.#ui.updateSerialMonitor([], this.#serialAutoscroll);
        this.#ui.resetDashboard();
        this.#updateConnectionBanner();
        this.#renderActiveView();
    }

    #changeUnit(unit) {
        if (unit !== 'C' && unit !== 'F') return;
        this.#tempUnit = unit;
        this.#ui.setUnitState(unit);
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #changeChartView(view) {
        if (!['all', 'temperature', 'humidity', 'pressure', 'dewpoint'].includes(view)) return;
        this.#chartView = view;
        this.#ui.setChartViewState(this.#chartView);
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #clearChartData() {
        this.#allReadings = [];
        this.#rawLog = [];
        this.#devices.forEach((dev) => {
            dev.latest = null;
            dev.previous = {};
        });
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #syncNotificationButton() {
        if (typeof Notification === 'undefined') {
            this.#ui.setNotificationButtonState(false, 'Unsupported');
            return;
        }
        if (Notification.permission === 'denied') {
            this.#notificationsEnabled = false;
            this.#ui.setNotificationButtonState(false, 'Blocked');
            return;
        }
        this.#ui.setNotificationButtonState(this.#notificationsEnabled);
    }

    async #toggleNotifications() {
        if (typeof Notification === 'undefined') {
            this.#addLocalAlert('warning', 'System', 'Browser notifications are not supported in this environment.');
            this.#renderActiveView();
            return;
        }
        if (this.#notificationsEnabled) {
            this.#notificationsEnabled = false;
            this.#syncNotificationButton();
            this.#scheduleLocalCacheSave();
            return;
        }
        if (Notification.permission === 'granted') {
            this.#notificationsEnabled = true;
            this.#syncNotificationButton();
            this.#scheduleLocalCacheSave();
            return;
        }
        try {
            const permission = await Notification.requestPermission();
            this.#notificationsEnabled = permission === 'granted';
            if (permission === 'denied') {
                this.#addLocalAlert('warning', 'System', 'Desktop alert permission was denied by the browser.');
                this.#renderActiveView();
            }
        } catch {
            this.#notificationsEnabled = false;
            this.#addLocalAlert('warning', 'System', 'Unable to request notification permission inside this browser frame.');
            this.#renderActiveView();
        }
        this.#syncNotificationButton();
        this.#scheduleLocalCacheSave();
    }

    #maybeNotify(alert) {
        if (!this.#notificationsEnabled || (alert.type !== 'warning' && alert.type !== 'critical')) return;
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        try {
            const prefix = alert.type === 'critical' ? 'CRITICAL' : 'WARNING';
            const device = alert.deviceId ? ` (${alert.deviceId})` : '';
            new Notification(`${prefix}: ${alert.sensor}${device}`, {
                body: alert.message,
                tag: `${alert.deviceId || 'sys'}:${alert.sensor}:${alert.type}`,
            });
        } catch {
            // Ignore notification errors in restricted contexts
        }
    }

    #evaluateLocalAlerts(deviceId, reading) {
        ['temperature', 'humidity', 'pressure'].forEach((sensor) => {
            const current = reading[sensor];
            const threshold = this.#thresholds[sensor];
            const critical = this.#criticalRanges[sensor];
            const displayVal = sensor === 'temperature'
                ? UnitUtils.toDisplayTemp(current, this.#tempUnit)
                : current;
            const unit = sensor === 'temperature'
                ? UnitUtils.unitSymbol(this.#tempUnit)
                : sensor === 'humidity' ? '%' : 'hPa';
            const name = sensor.charAt(0).toUpperCase() + sensor.slice(1);

            if (current <= critical.critical_min || current >= critical.critical_max) {
                this.#addLocalAlert('critical', sensor, `${name} in critical range: ${displayVal.toFixed(1)}${unit}`, deviceId);
            } else if (current <= threshold.min || current >= threshold.max) {
                this.#addLocalAlert('warning', sensor, `${name} outside normal range: ${displayVal.toFixed(1)}${unit}`, deviceId);
            }
        });
    }

    #addLocalAlert(type, sensor, message, deviceId = null) {
        const duplicate = this.#alerts.find(
            (alert) =>
                alert.sensor === sensor &&
                alert.deviceId === deviceId &&
                Date.now() - new Date(alert.fullTimestamp).getTime() < 60000
        );
        if (duplicate) return;

        const now = new Date();
        const alertObj = {
            id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            deviceId,
            timestamp: now.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' }),
            fullTimestamp: now,
            type,
            sensor,
            message,
            acknowledged: false,
        };
        this.#alerts.unshift(alertObj);
        if (this.#alerts.length > 200) this.#alerts.pop();
        this.#maybeNotify(alertObj);
    }

    async #acknowledgeAlert(id) {
        const alert = this.#alerts.find((a) => a.id === id);
        if (!alert) return;
        alert.acknowledged = true;
        this.#renderActiveView();
        if (this.#wsConnector.isBrokerMode()) {
            this.#wsConnector.send({ cmd: 'ack_alert', id: String(id) });
        } else if (!String(id).startsWith('local-')) {
            await fetch(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST' }).catch(() => null);
        }
    }

    async #clearAlerts() {
        const deviceId = this.#selectedDevice;
        if (deviceId === 'all') {
            this.#alerts = [];
        } else {
            this.#alerts = this.#alerts.filter((a) => a.deviceId !== deviceId);
        }
        this.#renderActiveView();
        const query = deviceId === 'all' ? '' : `?deviceId=${encodeURIComponent(deviceId)}`;
        if (this.#wsConnector.isBrokerMode()) {
            this.#wsConnector.send({ cmd: 'clear_alerts', deviceId });
            return;
        }
        await fetch(`/api/alerts${query}`, { method: 'DELETE' }).catch(() => null);
    }

    async #saveAlertSettings() {
        const next = this.#ui.getAlertSettingsValues(this.#tempUnit);
        for (const key of ['temperature', 'humidity', 'pressure']) {
            const b = next[key];
            if (
                !Number.isFinite(b.critical_min) ||
                !Number.isFinite(b.min) ||
                !Number.isFinite(b.max) ||
                !Number.isFinite(b.critical_max) ||
                b.critical_min > b.min ||
                b.min >= b.max ||
                b.max > b.critical_max
            ) {
                this.#ui.showAlertFormError(`Invalid ${key} limits: require Crit. Min <= Warn Min < Warn Max <= Crit. Max.`);
                return;
            }
        }
        if (!Number.isFinite(next.seaLevelHpa) || next.seaLevelHpa < 850 || next.seaLevelHpa > 1100) {
            this.#ui.showAlertFormError('Sea-level reference pressure (QNH) must be between 850 and 1100 hPa.');
            return;
        }

        const payload = {};
        for (const key of ['temperature', 'humidity', 'pressure']) {
            payload[key] = {
                min: next[key].min,
                max: next[key].max,
                critical_min: next[key].critical_min,
                critical_max: next[key].critical_max,
            };
        }

        if (this.#wsConnector.isBrokerMode()) {
            this.#wsConnector.send({ cmd: 'set_thresholds', thresholds: payload });
        } else {
            try {
                const res = await fetch('/api/thresholds', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                if (!res.ok) {
                    const errBody = await res.json().catch(() => ({}));
                    this.#ui.showAlertFormError(errBody.error || `Failed to save limits (HTTP ${res.status}).`);
                    return;
                }
            } catch {
                // Standalone/offline fallback saves locally
            }
        }

        for (const key of ['temperature', 'humidity', 'pressure']) {
            this.#thresholds[key] = { min: next[key].min, max: next[key].max };
            this.#criticalRanges[key] = {
                critical_min: next[key].critical_min,
                critical_max: next[key].critical_max,
            };
        }
        this.#seaLevelHpa = next.seaLevelHpa;

        this.#ui.closeAlertSettings();
        this.#addLocalAlert('info', 'System', `Thresholds updated (QNH ${this.#seaLevelHpa.toFixed(1)} hPa).`);
        this.#scheduleLocalCacheSave();
        this.#renderActiveView();
    }

    #getFilteredReadings() {
        const now = Date.now();
        let cutoffMs;
        switch (this.#currentTimeRange) {
            case '6H': cutoffMs = now - 6 * 3600000; break;
            case '24H': cutoffMs = now - 24 * 3600000; break;
            case '7D': cutoffMs = now - 7 * 24 * 3600000; break;
            case '1H':
            default: cutoffMs = now - 3600000; break;
        }
        return this.#allReadings.filter((item) => {
            const matchesDevice = this.#selectedDevice === 'all' || item.deviceId === this.#selectedDevice;
            return matchesDevice && item.fullTimestamp && item.fullTimestamp.getTime() >= cutoffMs;
        });
    }

    #getVisibleAlerts() {
        if (this.#selectedDevice === 'all') return this.#alerts;
        return this.#alerts.filter((a) => !a.deviceId || a.deviceId === this.#selectedDevice);
    }

    #getActiveDeviceSnapshot() {
        if (this.#selectedDevice !== 'all' && this.#devices.has(this.#selectedDevice)) {
            return this.#devices.get(this.#selectedDevice);
        }
        const filtered = this.#getFilteredReadings();
        if (filtered.length > 0) {
            return this.#devices.get(filtered[filtered.length - 1].deviceId) || null;
        }
        const all = Array.from(this.#devices.values());
        return all.length > 0 ? all[all.length - 1] : null;
    }

    #renderActiveView() {
        const filtered = this.#getFilteredReadings();
        const activeDevice = this.#getActiveDeviceSnapshot();

        if (activeDevice?.latest) {
            const latest = activeDevice.latest;
            const sensorData = {
                temperature: { current: latest.temperature },
                humidity: { current: latest.humidity },
                pressure: { current: latest.pressure },
            };
            this.#ui.updateSensorCards(sensorData, activeDevice.previous || {}, this.#thresholds, this.#criticalRanges, this.#tempUnit);
            this.#ui.updateDerivedMetrics(latest, this.#tempUnit, this.#seaLevelHpa);
            this.#ui.updateDeviceInfo(activeDevice);
            this.#ui.updateRangeVisuals(latest, activeDevice.previous || {}, this.#thresholds, this.#criticalRanges, this.#tempUnit);
        } else {
            this.#ui.updateSensorCards({}, {}, this.#thresholds, this.#criticalRanges, this.#tempUnit);
            this.#ui.updateDerivedMetrics(null, this.#tempUnit, this.#seaLevelHpa);
            this.#ui.updateDeviceInfo(activeDevice || {});
            this.#ui.updateRangeVisuals(null, {}, this.#thresholds, this.#criticalRanges, this.#tempUnit);
        }

        this.#ui.updateSensorPeaks(filtered, this.#tempUnit);
        this.#ui.updateChartStats(filtered, this.#tempUnit, this.#currentTimeRange);
        this.#chart.update(filtered, this.#tempUnit, this.#chartView);
        this.#ui.updateAlertsDisplay(this.#getVisibleAlerts());
        this.#ui.updateRawLog(this.#rawLog);
        if (this.#consoleTab === 'serial') {
            this.#ui.updateSerialMonitor(this.#serialLog, this.#serialAutoscroll);
        }
    }

    #changeTimeRange(timeRange) {
        this.#currentTimeRange = timeRange;
        this.#ui.updateActiveTimeRangeButton(timeRange);
        this.#renderActiveView();
    }

    #downloadFile(content, filename, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    #exportFilename(ext) {
        const scope = this.#selectedDevice === 'all' ? 'all_devices' : this.#selectedDevice.replace(/[^a-zA-Z0-9_-]/g, '_');
        const date = new Date().toISOString().split('T')[0];
        return `esp32_iot_data_${scope}_${date}.${ext}`;
    }

    #exportJson() {
        const filtered = this.#getFilteredReadings();
        const activeDevice = this.#getActiveDeviceSnapshot();
        const fullThresholds = {};
        for (const key of ['temperature', 'humidity', 'pressure']) {
            fullThresholds[key] = { ...this.#thresholds[key], ...this.#criticalRanges[key] };
        }
        const dataToExport = {
            exportedAt: new Date().toISOString(),
            deviceFilter: this.#selectedDevice,
            displayUnit: this.#tempUnit,
            seaLevelPressureHpa: this.#seaLevelHpa,
            thresholds: fullThresholds,
            deviceInfo: activeDevice
                ? {
                    deviceId: activeDevice.deviceId,
                    health: UnitUtils.computeHealth(activeDevice.lastUpdate, activeDevice.control),
                    firmwareVersion: activeDevice.firmwareVersion,
                    lastUpdate: activeDevice.lastUpdate,
                    signalStrength: activeDevice.signalStrength,
                    batteryLevel: activeDevice.batteryLevel,
                }
                : null,
            readings: filtered.map((r) => {
                const dp = WeatherMetrics.dewPoint(r.temperature, r.humidity);
                const hi = WeatherMetrics.heatIndex(r.temperature, r.humidity);
                const alt = WeatherMetrics.altitude(r.pressure, this.#seaLevelHpa);
                return {
                    deviceId: r.deviceId,
                    timestamp: r.fullTimestamp.toISOString(),
                    temperature: r.temperature,
                    humidity: r.humidity,
                    pressure: r.pressure,
                    dewPoint: dp !== null ? Number(dp.toFixed(2)) : null,
                    heatIndex: hi !== null ? Number(hi.toFixed(2)) : null,
                    estimatedAltitudeM: alt !== null ? Math.round(alt) : null,
                    signal: r.signal,
                    battery: r.battery,
                };
            }),
            alerts: this.#getVisibleAlerts().slice(0, 100),
        };
        this.#downloadFile(JSON.stringify(dataToExport, null, 2), this.#exportFilename('json'), 'application/json');
    }

    #exportCsv() {
        const filtered = this.#getFilteredReadings();
        const headers = [
            'device_id',
            'timestamp',
            'temperature_c',
            'humidity_pct',
            'pressure_hpa',
            'dew_point_c',
            'heat_index_c',
            'est_altitude_m',
            'qnh_hpa',
            'signal_pct',
            'battery_pct',
        ];
        const escapeCell = (val, isText = false) => {
            let text = String(val ?? '');
            if (isText && /^[=+\-@\t\r]/.test(text)) {
                text = `'${text}`;
            }
            return `"${text.replace(/"/g, '""')}"`;
        };
        const rows = filtered.map((r) => {
            const dp = WeatherMetrics.dewPoint(r.temperature, r.humidity);
            const hi = WeatherMetrics.heatIndex(r.temperature, r.humidity);
            const alt = WeatherMetrics.altitude(r.pressure, this.#seaLevelHpa);
            return [
                escapeCell(r.deviceId, true),
                escapeCell(r.fullTimestamp.toISOString()),
                escapeCell(r.temperature.toFixed(2)),
                escapeCell(r.humidity.toFixed(2)),
                escapeCell(r.pressure.toFixed(2)),
                escapeCell(dp !== null ? dp.toFixed(2) : ''),
                escapeCell(hi !== null ? hi.toFixed(2) : ''),
                escapeCell(alt !== null ? Math.round(alt) : ''),
                escapeCell(this.#seaLevelHpa.toFixed(2)),
                escapeCell(r.signal ?? ''),
                escapeCell(r.battery ?? ''),
            ].join(',');
        });

        const csv = [headers.join(','), ...rows].join('\n');
        this.#downloadFile(csv, this.#exportFilename('csv'), 'text/csv;charset=utf-8;');
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const app = new IoTDashboard();
    app.init();
});
