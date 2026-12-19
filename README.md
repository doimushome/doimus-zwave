# doimus-zwave

Z-Wave devices via Z-Wave JS USB controller.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-zwave", "source": "github", "native": true`
2. Requires a Z-Wave USB stick (Aeotec Z-Stick 7, Home Assistant Connect ZWA-2, Zooz ZST39).

## Config

| Field | Type | Description |
|---|---|---|
| `serialPort` | string | USB stick serial port path |
| `networkKey` | string | 32-byte hex network key for S2 security |

## Devices

Auto-discovers all nodes on the Z-Wave network. Device type is mapped from command classes:

| Command classes | Doimus type |
|---|---|
| Thermostat Mode/Setpoint supporting Cool or Auto | air_conditioner |
| Thermostat Mode/Setpoint (heat-only) | thermostat |
| Door Lock | lock |
| Multilevel Switch | light |
| Binary Switch | switch |
| Multilevel/Binary Sensor | sensor |

Cooling capability comes from the node's reported Thermostat Mode `supportedModes`
value, or from its node-specific mode metadata when that value is absent. If
zwave-js has not interviewed the node yet (no supported-mode information), the
node is registered conservatively as `thermostat` — it will not advertise Cool.
`thermostat` and `air_conditioner` share the same state keys and numeric mode
values, so commands are unchanged.

## License

MIT — see [LICENSE.md](./LICENSE.md).
Based on [zwave-js](https://github.com/zwave-js/zwave-js) (MIT), used as a dependency and protocol reference.