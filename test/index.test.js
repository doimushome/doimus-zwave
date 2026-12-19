const test = require("node:test");
const assert = require("node:assert/strict");

const {
  nodeType,
  nodeCapabilities,
  buildDescriptor,
  supportedThermostatModes,
  registerNode,
} = require("../index.js");

const THERMOSTAT_MODE = 0x40;
const THERMOSTAT_SETPOINT = 0x43;
const DOOR_LOCK = 0x62;

const modeId = (endpoint = 0) => ({
  commandClass: THERMOSTAT_MODE,
  property: "mode",
  endpoint,
});
const supportedModesId = (endpoint = 0) => ({
  commandClass: THERMOSTAT_MODE,
  property: "supportedModes",
  endpoint,
});

function sameId(a, b) {
  return (
    a.commandClass === b.commandClass &&
    a.property === b.property &&
    (a.endpoint ?? 0) === (b.endpoint ?? 0)
  );
}

/** Test double shaped like zwave-js' older node.values map. */
function legacyNode({ modes, states, extraValues = [], withMode = true }) {
  const id = modeId();
  if (states) id.metadata = { type: "number", states };
  const values = new Map(withMode ? [[id, 1]] : []);
  if (modes) values.set(supportedModesId(), modes);
  for (const [valueId, value] of extraValues) values.set(valueId, value);
  return {
    nodeId: 7,
    values,
    getValue(valueId) {
      for (const [key, value] of values) if (sameId(key, valueId)) return value;
      return undefined;
    },
    getValueMetadata(valueId) {
      for (const [key] of values) if (sameId(key, valueId)) return key.metadata;
      return undefined;
    },
  };
}

/** Test double shaped like zwave-js 15: value IDs and values are separate. */
function modernNode(modes) {
  const ids = [modeId(), { commandClass: THERMOSTAT_SETPOINT, property: "setpoint", endpoint: 0 }];
  const values = new Map([
    [modeId(), 1],
    [supportedModesId(), modes],
    [ids[1], 21],
  ]);
  return {
    nodeId: 8,
    getDefinedValueIDs: () => ids,
    getValue(valueId) {
      for (const [key, value] of values) if (sameId(key, valueId)) return value;
      return undefined;
    },
    getValueMetadata() {
      return undefined;
    },
  };
}

const ALL_MODES = {
  0: "Off",
  1: "Heat",
  2: "Cool",
  3: "Auto",
  4: "Auxiliary",
  5: "Resume (on)",
  6: "Fan",
  7: "Furnace",
  8: "Dry",
  9: "Moist",
  10: "Auto changeover",
  11: "Energy heat",
  12: "Energy cool",
  13: "Away",
  15: "Full power",
  31: "Manufacturer specific",
};

test("Cool + Auto support registers as air_conditioner", () => {
  const node = legacyNode({ modes: [0, 1, 2, 3] });
  assert.equal(nodeType(node), "air_conditioner");
  assert.deepEqual(supportedThermostatModes(node), [0, 1, 2, 3]);
});

test("Cool support alone is enough", () => {
  assert.equal(nodeType(legacyNode({ modes: [0, 1, 2] })), "air_conditioner");
});

test("node-specific mode metadata is used when supportedModes is absent", () => {
  const node = legacyNode({ states: { 0: "Off", 1: "Heat", 2: "Cool" } });
  assert.equal(nodeType(node), "air_conditioner");
  assert.deepEqual(supportedThermostatModes(node), [0, 1, 2]);
});

test("Auto / auto changeover without plain Cool still counts as cooling", () => {
  assert.equal(nodeType(legacyNode({ modes: [0, 1, 3] })), "air_conditioner");
  assert.equal(nodeType(legacyNode({ modes: [0, 1, 10] })), "air_conditioner");
});

test("cool-capable node registers as air_conditioner with its descriptor", () => {
  let registered;
  registerNode(legacyNode({ modes: [0, 1, 2, 3] }), {
    registerDevice(device) {
      registered = device;
    },
  });
  assert.equal(registered.id, "zwave-7");
  assert.equal(registered.type, "air_conditioner");
  assert.deepEqual(registered.capabilities, ["temperature", "target_temp", "heating_mode"]);
  assert.equal(registered.metadata.ui.sections[0].title, "Air conditioner");
});

test("heat-only nodes stay thermostat", () => {
  const node = legacyNode({ modes: [0, 1, 4] });
  assert.equal(nodeType(node), "thermostat");
  assert.equal(buildDescriptor(nodeType(node), {}).ui.sections[0].title, "Thermostat");
});

test("generic full-enum metadata is not mistaken for node-specific support", () => {
  assert.equal(nodeType(legacyNode({ states: ALL_MODES })), "thermostat");
  assert.equal(supportedThermostatModes(legacyNode({ states: ALL_MODES })), null);
});

test("missing supported-mode information falls back conservatively to thermostat", () => {
  const node = legacyNode({});
  assert.equal(supportedThermostatModes(node), null);
  assert.equal(nodeType(node), "thermostat");
});

test("zwave-js 15 node API reports cooling support", () => {
  assert.equal(nodeType(modernNode([0, 1, 2])), "air_conditioner");
  assert.equal(nodeType(modernNode([0, 1])), "thermostat");
});

test("non-thermostat command classes are unaffected", () => {
  const node = legacyNode({
    withMode: false,
    extraValues: [
      [{ commandClass: DOOR_LOCK, property: "locked", endpoint: 0 }, true],
    ],
  });
  assert.equal(nodeType(node), "lock");
});

test("air_conditioner descriptor is titled Air conditioner and keeps numeric modes", () => {
  const descriptor = buildDescriptor("air_conditioner", {});
  const section = descriptor.ui.sections[0];
  assert.equal(section.title, "Air conditioner");
  assert.deepEqual(section.rows[0], {
    type: "segment",
    key: "heating_mode",
    label: "Mode",
    options: [
      { value: 0, label: "Off" },
      { value: 1, label: "Heat" },
      { value: 2, label: "Cool" },
      { value: 3, label: "Auto" },
    ],
  });
  assert.deepEqual(nodeCapabilities("air_conditioner"), nodeCapabilities("thermostat"));
});
