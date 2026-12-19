const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

// ── USB serial port auto-detection ────────────────────────────────────
// Same idea as doimus-zigbee's `port`: an explicit config wins, otherwise
// scan /dev for a USB-attached serial device so the user types nothing.
const SERIAL_PORT_PATTERNS = [
  /^ttyACM\d+$/, // Linux CDC-ACM (native Z-Wave sticks)
  /^ttyUSB\d+$/, // Linux USB-serial bridge
  /^cu\.usb(modem|serial).*$/, // macOS
  /^tty\.usb(modem|serial).*$/, // macOS
];

function detectSerialPort() {
  let entries;
  try {
    entries = fs.readdirSync("/dev");
  } catch (_) {
    return null;
  }
  const matches = entries.filter((name) =>
    SERIAL_PORT_PATTERNS.some((re) => re.test(name)),
  );
  // Prefer a native CDC-ACM stick over a USB-serial bridge.
  matches.sort((a, b) => Number(b.startsWith("ttyACM")) - Number(a.startsWith("ttyACM")));
  return matches.length ? path.join("/dev", matches[0]) : null;
}

// ── S2 network key ────────────────────────────────────────────────────
// The 16-byte (32-hex) S2 key is generated on first run and persisted next to
// the driver cache, so users never have to invent one. A key in the config
// wins, for anyone migrating an existing network.
const NETWORK_KEY_FILE = path.join(
  process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus"),
  "zwave-network-key",
);

function isValidNetworkKey(key) {
  return typeof key === "string" && /^[0-9a-fA-F]{32}$/.test(key.trim());
}

function getNetworkKey(config) {
  if (isValidNetworkKey(config.networkKey)) return config.networkKey.trim();

  try {
    const stored = fs.readFileSync(NETWORK_KEY_FILE, "utf8").trim();
    if (isValidNetworkKey(stored)) return stored;
  } catch (_) {
    // First run — fall through and generate one.
  }

  const key = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(path.dirname(NETWORK_KEY_FILE), { recursive: true });
    fs.writeFileSync(NETWORK_KEY_FILE, key, { mode: 0o600 });
    log("info", "Generated and stored a new S2 network key.");
  } catch (e) {
    log("warn", `Could not persist the generated network key: ${e.message}`);
  }
  return key;
}

// Connection test surfaced by the app's "Test connection" button
// (`doimus.test_action`). Never opens the port, so it is safe to run while the
// driver is live.
async function testConfig(config) {
  const port = config.serialPort || detectSerialPort();
  if (!port) {
    return { ok: false, message: "No Z-Wave USB stick detected — plug it in or set the serial port." };
  }
  if (driver && driver.controller) {
    const nodes = driver.controller.nodes?.size ?? 0;
    return { ok: true, message: `Z-Wave stick at ${port} is running (${nodes} node(s) known).` };
  }
  return { ok: true, message: `Z-Wave USB stick found at ${port}.` };
}

let savedApi = null;
let log = () => {};
let driver = null;
const nodeDeviceIds = new Map();
// Last state pushed per device, so an unchanged update is not re-sent.
const lastKnown = new Map();

/**
 * Publish a state only when something actually changed. Values are compared
 * with JSON so object-valued capabilities (lock_state, thermostat modes) work
 * without special-casing each one.
 */
function guardUpdate(deviceId, updates, api) {
  if (Object.keys(updates).length === 0) return;
  const prev = lastKnown.get(deviceId);
  const changed =
    !prev || Object.entries(updates).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(prev[k]));
  if (!changed) return;
  api.updateDeviceState(deviceId, updates);
  lastKnown.set(deviceId, { ...prev, ...updates });
}

const COMMAND_CLASSES = {
  BINARY_SWITCH: 0x25,
  MULTILEVEL_SWITCH: 0x26,
  BINARY_SENSOR: 0x30,
  MULTILEVEL_SENSOR: 0x31,
  THERMOSTAT_MODE: 0x40,
  THERMOSTAT_SETPOINT: 0x43,
  DOOR_LOCK: 0x62,
  BATTERY: 0x80,
};

// Thermostat Mode enum values that imply cooling capability. Auto/auto
// changeover are included because they switch between heating and cooling.
const COOL_CAPABLE_MODES = new Set([2, 3, 10]); // Cool, Auto, Auto changeover
// zwave-js falls back to the full Thermostat Mode enum as metadata when the
// node never reported its supported modes. That is not node-specific, so it
// must not be read as "this node supports Cool".
const GENERIC_MODE_STATE_COUNT = 16;

function sameValueId(a, b) {
  return (
    !!a && !!b &&
    a.commandClass === b.commandClass &&
    a.property === b.property &&
    (a.endpoint ?? 0) === (b.endpoint ?? 0) &&
    a.propertyKey === b.propertyKey
  );
}

/** [valueId, value] pairs — works with both the old node.values map and zwave-js 15+. */
function nodeValueEntries(node) {
  if (node?.values && typeof node.values[Symbol.iterator] === "function") {
    return [...node.values].map(([key, value]) =>
      value && value.commandClass !== undefined ? [value, value] : [key, value],
    );
  }
  if (typeof node?.getDefinedValueIDs === "function" && typeof node.getValue === "function") {
    let ids;
    try {
      ids = node.getDefinedValueIDs() || [];
    } catch (_) {
      return [];
    }
    return ids.map((id) => [id, node.getValue(id)]).filter(([, value]) => value !== undefined);
  }
  return [];
}

function valueForId(node, id, entries) {
  if (typeof node?.getValue === "function") {
    try {
      const value = node.getValue(id);
      if (value !== undefined) return value;
    } catch (_) {
      // Fall through to the local map (test doubles / older API).
    }
  }
  const match = entries.find(([entryId]) => sameValueId(entryId, id));
  return match ? match[1] : undefined;
}

function numericStates(states) {
  if (!states) return null;
  const keys = Object.keys(states);
  const values = keys.map(Number).filter(Number.isInteger);
  // A full enum listing is zwave-js' generic fallback, not evidence of support.
  if (values.length >= GENERIC_MODE_STATE_COUNT) return null;
  return values.length ? values : null;
}

/**
 * Supported Thermostat Mode values reported by the node itself: first the
 * "supportedModes" value, then the node-specific "mode" metadata states.
 * Returns null when neither is available.
 */
function supportedThermostatModes(node) {
  const entries = nodeValueEntries(node);
  const modeIds = entries
    .map(([id]) => id)
    .filter((id) => id?.commandClass === COMMAND_CLASSES.THERMOSTAT_MODE && id.property === "mode");
  if (!modeIds.length) return null;

  const reported = [];
  let sawReported = false;
  for (const modeId of modeIds) {
    const value = valueForId(node, {
      commandClass: COMMAND_CLASSES.THERMOSTAT_MODE,
      property: "supportedModes",
      endpoint: modeId.endpoint ?? 0,
    }, entries);
    if (Array.isArray(value)) {
      sawReported = true;
      reported.push(...value);
    }
  }
  if (sawReported) return [...new Set(reported.map(Number).filter(Number.isInteger))];

  const fromMetadata = [];
  for (const modeId of modeIds) {
    let metadata;
    if (typeof node?.getValueMetadata === "function") {
      try {
        metadata = node.getValueMetadata(modeId);
      } catch (_) {
        // Fall back to metadata attached to the value ID below.
      }
    }
    metadata = metadata || modeId.metadata || entries.find(([id]) => sameValueId(id, modeId))?.[1]?.metadata;
    const states = numericStates(metadata?.states);
    if (states) fromMetadata.push(...states);
  }
  return fromMetadata.length ? [...new Set(fromMetadata)] : null;
}

function nodeType(node) {
  const cc = nodeValueEntries(node).map(([id]) => id?.commandClass);
  if (cc.includes(COMMAND_CLASSES.THERMOSTAT_MODE)) {
    const modes = supportedThermostatModes(node);
    return modes?.some((mode) => COOL_CAPABLE_MODES.has(mode)) ? "air_conditioner" : "thermostat";
  }
  if (cc.includes(COMMAND_CLASSES.DOOR_LOCK)) return "lock";
  if (cc.includes(COMMAND_CLASSES.MULTILEVEL_SWITCH)) return "light";
  if (cc.includes(COMMAND_CLASSES.BINARY_SWITCH)) return "switch";
  if (cc.includes(COMMAND_CLASSES.MULTILEVEL_SENSOR)) return "sensor";
  if (cc.includes(COMMAND_CLASSES.BINARY_SENSOR)) return "sensor";
  return "switch";
}

function nodeCapabilities(type) {
  if (type === "thermostat" || type === "air_conditioner")
    return ["temperature", "target_temp", "heating_mode"];
  if (type === "lock") return ["locked"];
  if (type === "light") return ["on", "brightness"];
  if (type === "sensor")
    return ["temperature", "humidity", "motion", "contact", "illuminance", "battery", "battery_low"];
  return ["on"];
}

// Declarative UI descriptor — rendered generically by the mobile app.
function climateDescriptor(title) {
  return {
    ui: {
      sections: [
        {
          title,
          rows: [
            {
              type: "segment",
              key: "heating_mode",
              label: "Mode",
              options: [
                { value: 0, label: "Off" },
                { value: 1, label: "Heat" },
                { value: 2, label: "Cool" },
                { value: 3, label: "Auto" },
              ],
            },
            {
              type: "stepper",
              key: "target_temp",
              label: "Target temperature",
              min: 5,
              max: 35,
              step: 0.5,
              unit: "celsius",
            },
            {
              type: "value",
              key: "temperature",
              label: "Temperature",
              unit: "celsius",
            },
          ],
        },
      ],
    },
  };
}

function buildDescriptor(type, state) {
  if (type === "thermostat") return climateDescriptor("Thermostat");
  if (type === "air_conditioner") return climateDescriptor("Air conditioner");
  if (type === "sensor" && state.illuminance !== undefined) {
    const rows = [];
    if (state.temperature !== undefined)
      rows.push({ type: "value", key: "temperature", label: "Temperature", unit: "celsius" });
    if (state.humidity !== undefined)
      rows.push({ type: "value", key: "humidity", label: "Humidity", format: "percent" });
    if (state.illuminance !== undefined)
      rows.push({ type: "value", key: "illuminance", label: "Illuminance", unit: "lux" });
    if (state.battery !== undefined)
      rows.push({ type: "value", key: "battery", label: "Battery", unit: "%" });
    return { ui: { sections: [{ title: "Sensor", rows }] } };
  }
  return undefined;
}

// command class + property → state key lookup
const STATE_LOOKUP = {
  [COMMAND_CLASSES.THERMOSTAT_MODE]: { mode: "heating_mode" },
  [COMMAND_CLASSES.THERMOSTAT_SETPOINT]: { setpoint: "target_temp" },
  [COMMAND_CLASSES.DOOR_LOCK]: { locked: "locked" },
  [COMMAND_CLASSES.BINARY_SWITCH]: { currentValue: "on" },
  [COMMAND_CLASSES.MULTILEVEL_SWITCH]: { currentValue: "on" },
  [COMMAND_CLASSES.MULTILEVEL_SENSOR]: {
    "Air temperature": "temperature",
    Humidity: "humidity",
    Luminance: "illuminance",
  },
  [COMMAND_CLASSES.BINARY_SENSOR]: { state: "motion" },
  [COMMAND_CLASSES.BATTERY]: { level: "battery", isLow: "battery_low" },
};

function extractState(node, type) {
  const state = {};
  for (const [id, value] of nodeValueEntries(node)) {
    const props = STATE_LOOKUP[id?.commandClass];
    if (!props) continue;
    const stateKey = props[id.property];
    if (!stateKey) continue;

    if (stateKey === "heating_mode") state.heating_mode = Number(value) || 0;
    else if (stateKey === "target_temp") state.target_temp = Number(value) || 0;
    else if (stateKey === "locked") state.locked = value === true;
    else if (stateKey === "on") {
      state.on = id.commandClass === COMMAND_CLASSES.MULTILEVEL_SWITCH
        ? Number(value) > 0
        : value === true;
      if (id.commandClass === COMMAND_CLASSES.MULTILEVEL_SWITCH && type === "light" && typeof value === "number") {
        state.brightness = value;
      }
    } else if (stateKey === "motion") {
      state.motion = value === true;
      state.contact = value === true;
    } else if (stateKey === "battery") {
      state.battery = Number(value) || 0;
    } else if (stateKey === "battery_low") {
      state.battery_low = value === true;
    } else if (stateKey === "temperature") {
      state.temperature = Number(value);
    } else if (stateKey === "humidity") {
      state.humidity = Number(value);
    } else if (stateKey === "illuminance") {
      state.illuminance = Number(value);
    }
  }
  return state;
}

function findValue(node, commandClass, property) {
  for (const [id] of nodeValueEntries(node)) {
    if (id?.commandClass === commandClass && id.property === property) return id;
  }
  return null;
}

function findOnValue(node, type) {
  if (type === "switch") return findValue(node, COMMAND_CLASSES.BINARY_SWITCH, "targetValue");
  if (type === "light") return findValue(node, COMMAND_CLASSES.MULTILEVEL_SWITCH, "targetValue");
  if (type === "lock") return findValue(node, COMMAND_CLASSES.DOOR_LOCK, "locked");
  return null;
}

function registerNode(node, api) {
  const type = nodeType(node);
  const deviceId = `zwave-${node.nodeId}`;
  const name = `Z-Wave ${node.nodeId}`;
  const state = extractState(node, type);

  api.registerDevice({
    id: deviceId,
    name,
    type,
    capabilities: nodeCapabilities(type),
    state,
    metadata: buildDescriptor(type, state),
  });
  nodeDeviceIds.set(node.nodeId, deviceId);
  lastKnown.set(deviceId, { ...state });
  log("info", `Registered ${type}: Node ${node.nodeId}`);
}

/**
 * Wire a node up: publish its state whenever it changes, and register it as
 * soon as it is ready.
 */
function attachNode(node, api) {
  const publish = (n) => {
    const devId = nodeDeviceIds.get(n.nodeId);
    if (!devId) return;
    const type = nodeType(n);
    const state = extractState(n, type);
    guardUpdate(devId, state, api);
  };

  node.on("value updated", publish);

  if (node.ready) {
    registerNode(node, api);
  } else {
    node.once("ready", (n) => {
      registerNode(n, api);
    });
  }
}

module.exports = {
  // Exposed for the plugin's own tests; start() still owns registration.
  nodeType,
  nodeCapabilities,
  buildDescriptor,
  supportedThermostatModes,
  registerNode,
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Z-Wave] ${msg}`);

    api.onAction(async (action) => {
      if (action === "testConfig") return testConfig(config);
      throw new Error(`unknown action: ${action}`);
    });

    const serialPort = config.serialPort || detectSerialPort();
    if (!serialPort) {
      log("error", "No Z-Wave serial port found — plug in the USB stick or set it in plugin settings.");
      return;
    }

    const nk = getNetworkKey(config);
    const cacheDir = path.join(process.cwd(), "cache", "zwave");

    // Required lazily so an unconfigured/disabled plugin does not pay the
    // zwave-js load cost at module load time.
    const { Driver } = require("zwave-js");

    driver = new Driver(serialPort, {
      networkKey: Buffer.from(nk, "hex"),
      securityKeys: {
        S2_Authenticated: Buffer.from(nk, "hex"),
        S2_Unauthenticated: Buffer.from(nk, "hex"),
        S2_AccessControl: Buffer.from(nk, "hex"),
      },
      storage: {
        cacheDir,
        lockDir: path.join(process.cwd(), "cache"),
      },
    });

    driver.on("error", (err) => {
      log("error", `Driver error: ${err.message}`);
    });

    driver.controller.on("node added", (node) => {
      log("info", `Node added: ${node.nodeId}`);
      if (node.status === "Dead" || node.status === "Unknown") return;
      attachNode(node, api);
    });

    driver.controller.on("node removed", (node) => {
      const deviceId = nodeDeviceIds.get(node.nodeId);
      if (deviceId) {
        log("info", `Node removed: ${deviceId}`);
        nodeDeviceIds.delete(node.nodeId);
      }
    });

    try {
      await driver.start();
      log("info", "Z-Wave driver started");
    } catch (err) {
      log("error", `Failed to start Z-Wave driver: ${err.message}`);
      driver = null;
      return;
    }

    const nodes = [...driver.controller.nodes.values()];

    for (const node of nodes) {
      if (node.status === "Dead" || node.status === "Unknown") continue;
      attachNode(node, api);
    }

    api.onCommand(async (deviceId, key, value) => {
      for (const [nodeId, devId] of nodeDeviceIds) {
        if (devId !== deviceId) continue;
        const node = driver.controller.nodes.get(nodeId);
        if (!node || !node.ready) return;

        try {
          const type = nodeType(node);
          const onValue = findOnValue(node, type);

          if (key === "on") {
            if (onValue) await node.setValue(onValue, !!value);
          } else if (key === "brightness") {
            if (onValue) await node.setValue(onValue, Math.min(99, Math.max(0, Number(value))));
          } else if (key === "target_temp") {
            const vid = findValue(node, COMMAND_CLASSES.THERMOSTAT_SETPOINT, "setpoint");
            if (vid) await node.setValue(vid, Number(value));
          } else if (key === "heating_mode") {
            const vid = findValue(node, COMMAND_CLASSES.THERMOSTAT_MODE, "mode");
            if (vid) await node.setValue(vid, Number(value));
          } else if (key === "locked") {
            if (onValue) await node.setValue(onValue, !!value);
          }

          // Deliberately not guarded: this is the user acting, so it is always
          // published, and it seeds the baseline the node event will confirm.
          api.updateDeviceState(deviceId, { [key]: value });
        } catch (err) {
          log("error", `Command error node ${nodeId}: ${err.message}`);
        }
      }
    });

    log("info", `Z-Wave plugin started with ${nodeDeviceIds.size} node(s)`);
  },

  stop() {
    if (driver) {
      driver.destroy();
      driver = null;
    }
    nodeDeviceIds.clear();
    lastKnown.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
