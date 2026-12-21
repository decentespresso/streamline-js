# Grinders

Streamline.js can show and set your grinder's setting, but the skin never talks to a grinder itself. **Decaid connects to a grinder through a grinder plugin.** No plugin for your grinder, no connection: the Grinder page (Settings > Connection > 3. Grinder) says "No grinder found".

## 1. Install the plugin for your grinder

1. Find your grinder's plugin. Decaid keeps its list of device plugins under ["External device plugins"](https://github.com/decentespresso/decaid/blob/main/doc/Plugins.md#external-device-plugins); the table below adds the ones we know of.
2. Install it in Decaid: Settings > Extensions > Plugins, or from the plugin's own instructions.
3. Turn the plugin on. Turn the grinder on and bring it close to the tablet.
4. Open Settings > Connection > 3. Grinder, press **Search**, then **Connect** next to your grinder. **Preferred** makes Decaid connect to it by itself next time.

Known grinder plugins:

| Grinder | Plugin |
|---|---|
| Bookoo MT80 | [decaid-bookoo-mt80](https://github.com/Sofronio/decaid-bookoo-mt80) |
| xBloom Studio | [decaid-xbloom-grinder](https://github.com/tadelv/decaid-xbloom-grinder) |
| E64 (read-only, over WebSocket) | [decaid-e64ws-plugin](https://github.com/MaxRink/decaid-e64ws-plugin) |

Writing a plugin for another grinder: see "Grinder Registration" in Decaid's [`doc/Plugins.md`](https://github.com/decentespresso/decaid/blob/main/doc/Plugins.md#grinder-registration). A grinder plugin publishes a state and, optionally, a setting and rpm; it can declare the setting read-only (an observation) or settable.

## 2. Keep the Grind tile and the grinder in step

The Grind tile is a recipe value (remembered per profile). The grinder has its own reading. They are separate numbers, and the skin does not link them: **the grinder's plugin does**, because only the plugin knows what its grinder can do safely. Look for these options in the plugin's own settings, opened from the grinder's card on the Grinder page or from Settings > Extensions > Plugins:

- **Follow:** the Grind tile takes the grinder's reading when it changes.
- **Send:** changing the Grind tile sets the grinder.

What each plugin offers is up to its author. Skins up to v0.2.46 had their own **Follow Grinder** and **Send Grind** switches; they are gone and their saved values are ignored.

One thing the skin does on its own: the tile's - / + uses the connected grinder's declared step (`controls.grindSetting.step` of a settable grinder).

The Grinder page also opens the plugin's own settings and diagnostics pages when the plugin offers them, in the plugin overlay (`plugin-overlay.js`) with its close button (a tap outside it or Escape closes it too). The page must allow the skin to frame it (see below); it gets `embed=1` and `theme=light|dark` like a plugin's `ui` page, but needs none of the overlay's `streamline:` messages, and the dialog stays up however long the page takes. **Open anyway** under the frame opens the page in place of the skin for a page that refuses to be framed (the kiosk then leaves the skin).

## For plugin authors

### Follow and Send

Offer both as settings of your plugin, **off by default**, and label them "Follow Grinder" and "Send Grind" so users find the same words in every plugin. Offer only what the grinder can do: a hand-set grinder has nothing to send to.

| | You need | How |
|---|---|---|
| **Follow** (grinder to tile) | `api` and `emit`, an http endpoint `skin`, a websocket endpoint for `live` | Answer `skin` with a [`tile-sync`](plugin-surfaces.md#tile-sync) surface holding the reading, and emit on the `live` socket when it changes |
| **Send** (tile to grinder) | `events.workflow` | Decaid delivers `workflowUpdated` with the whole workflow. When `context.grinderSetting` changes, set your grinder |

Why `tile-sync` and not a workflow write of your own: the skin writes the value as the user's own edit, so the active profile remembers it too. A plugin that writes `PUT /api/v1/workflow` itself changes the tile but not the profile's remembered grind.

Manifest parts (merge into your own):

```json
{
  "permissions": ["api", "emit", "events.workflow"],
  "settings": {
    "FollowGrinder": { "type": "boolean", "label": "Follow Grinder", "description": "The Grind tile follows the grinder.", "default": false },
    "SendGrind": { "type": "boolean", "label": "Send Grind", "description": "The Grind tile sets the grinder.", "default": false }
  },
  "api": [
    { "id": "skin", "type": "http", "data": {} },
    { "id": "changed", "type": "websocket", "data": {} }
  ]
}
```

This helper holds the rules that keep the two directions from fighting. Copy it into your `plugin.js`:

```js
function createGrindSync({ follow, send, min, max, step, setGrind, changed, travelMs = 30000 }) {
  const ECHO_MS = 5000;
  let started = false;
  let tile = null;
  let shown = null;
  let target = null;
  let targetUntil = 0;
  let echoUntil = 0;
  const same = (a, b) => a !== null && b !== null && Math.abs(a - b) < 0.005;
  const toSetting = (value) => {
    const steps = Math.round((Math.min(max, Math.max(min, value)) - min) / step);
    return Number(Math.min(max, min + steps * step).toFixed(2));
  };

  return {
    surfaces() {
      return follow && shown !== null
        ? [{ id: "grind-sync", kind: "tile-sync", tile: "grind", value: shown }]
        : [];
    },

    onReading(value) {
      if (!Number.isFinite(value)) return;
      if (target !== null && !same(value, target) && Date.now() < targetUntil) return;
      target = null;
      if (same(value, shown)) return;
      shown = value;
      if (!follow) return;
      if (!same(value, tile)) echoUntil = Date.now() + ECHO_MS;
      changed();
    },

    onWorkflow(workflow) {
      const number = parseFloat(workflow?.context?.grinderSetting);
      const previous = tile;
      tile = Number.isFinite(number) ? number : null;
      const first = !started;
      started = true;
      if (same(tile, shown)) echoUntil = 0;
      if (!send || first || tile === null || same(tile, previous)) return;
      if (Date.now() < echoUntil) return;
      const setting = toSetting(tile);
      if (same(setting, target === null ? shown : target)) return;
      target = setting;
      targetUntil = Date.now() + travelMs;
      Promise.resolve()
        .then(() => setGrind(String(setting)))
        .catch(() => { if (target === setting) target = null; });
    },

    onDisconnect() {
      shown = null;
      target = null;
    },
  };
}
```

Wire it to the rest of the plugin. `driver` is your own registered grinder driver, `respond` your own helper that builds an http response:

```text
onLoad(settings)
  sync = createGrindSync({
    follow: settings.FollowGrinder === true,
    send: settings.SendGrind === true,
    min: 1, max: 80, step: 1,                      // the same numbers as controls.grindSetting
    setGrind: (setting) => driver.setGrindSetting(setting),
    changed: () => host.emit("changed", { what: "skin" }),
  })

your driver, on every settled reading     sync.onReading(Number(reading))
your driver, on disconnect                sync.onDisconnect()
onEvent(event)                            if (event.name === "workflowUpdated") sync.onWorkflow(event.payload)
__httpRequestHandler(request) for "skin"  respond({ version: 1, surfaces: sync.surfaces(), live: { endpoint: "changed" } })
```

What the helper takes care of, if you write your own instead:

- **The first workflow is not an edit.** Decaid sends the current workflow each time your plugin loads. Only a later change should move the grinder.
- **A followed value comes back** as a workflow change. Do not send it to the grinder again: if the user is turning the dial, that pushes it back.
- **Readings while the grinder is still travelling** to a value you sent must not reach the tile, or the tile is dragged back to them. `travelMs` is the longest that can take; after it, readings count again.
- **Hold the value** to the grinder's range and step.
- **The setting may not be a number.** `context.grinderSetting` is a string, can be missing, and can be text such as `espresso/A`.

What stays with you:

- **A profile switch or a recipe also changes the Grind tile**, so Send moves the grinder then too. Say so in your setting's description.
- **Never move the burrs at a bad moment.** Refuse or hold a setting while the grinder is grinding, or whenever the maker says the burrs must not move.
- **`setGrindSetting` publishes the reading** once the grinder reports it; `tile-sync` then has nothing to change, because the tile already shows that number.
- **Settings in the manifest reload the plugin when saved**, which disconnects and reconnects the grinder. To avoid that, keep the two switches on your own settings page with `host.storage`.
- **To put the switches on the grinder's card** in the skin, give the driver a surface with `"role": "settings"` (Decaid's [`doc/Plugins.md`](https://github.com/decentespresso/decaid/blob/main/doc/Plugins.md#native-per-device-settings)). Its `label` is the button's text.
- **A failed command** leaves the tile and the grinder different. Tell the user in your own surface, for example a [`tile-line`](plugin-surfaces.md#kinds).

### Pages shown in the skin

A settings or diagnostics page shown in the dialog must send its own `Content-Security-Policy: frame-ancestors` naming the skin's origin (for example `frame-ancestors 'self' http://localhost:*`). Without it the frame is refused: Decaid's web server is built on `dart:io`, whose default response headers include `X-Frame-Options: SAMEORIGIN`, and the skin is served from another port than the API. Decaid passes a plugin's own response headers through, and a browser ignores `X-Frame-Options` when `frame-ancestors` is present (decentespresso/decaid#990). The refusal is invisible to the skin, which is why **Open anyway** stays under the frame.
