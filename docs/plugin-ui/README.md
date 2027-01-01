# plugin-ui: a shared look for Decaid plugin pages

`plugin-ui.css` and `plugin-ui.js` give pages that a Decaid plugin serves (setup wizards, settings, diagnostics)
the Streamline look. Pages built with them follow the host's theme and language when the host passes them, use
tablet-sized touch targets, and return correctly whether they run in a Streamline overlay, in a Decaid surface
sheet, in Decaid's in-app browser, or in a plain browser tab. There are no dependencies and no build step. A
plugin copies the two files into its `plugin.js` with `vendor.mjs` and serves them inline.

Open [`demo.html`](demo.html) for every component and a four-step wizard. `?theme=dark`, `?lang=de` and
`?embed=1` show the variants.

## Page parameters

A page reads these from its own URL. Unknown or missing values fall back to the defaults.

| Parameter | Sent by | Effect |
|---|---|---|
| `theme=light\|dark` | Streamline overlays (`data-theme`); hosts that add it, including the Decaid surface sheet in decentespresso/decaid#1535 | Sets `data-theme` on `<html>`. Without it, `prefers-color-scheme` decides. |
| `lang=<bcp47>` | the host's current language (Streamline overlays; Decaid surface sheets in decentespresso/decaid#1535) | Picks the `pu.t()` table. Only the primary subtag is used. Defaults to English. |
| `embed=1` | Streamline overlays and surface dialogs; Decaid plugin and device surface sheets in decentespresso/decaid#1535 | Hides `[data-pu-done]` because the host draws its own close button, and makes `body` transparent. `pu.init()` posts `streamline:ready` when `embed=1`. |
| `returnTo`, `return` | Streamline Extensions "Open"; a skin's own link | Where `pu.done()` goes in a plain tab. Validated as described under `pu.done()`. |
| `ui=1`, `deviceId`, `deviceName` | Decaid device surfaces | Unchanged; for the page itself. |

Current Decaid hosts send only `ui=1`, `deviceId` and `deviceName` on a native per-device surface URL, without
`embed`, `theme` or `lang`; such a page keeps its Done button and should work standalone in the in-app browser.
decentespresso/decaid#1535 adds `embed`, `theme` and `lang` to plugin-level and device surface sheets;
decentespresso/decaid#1537 builds on that for notification actions. Pages should handle both: hide the page's
own Done button only when `embed=1` is present, and keep the standalone Done path otherwise.

## Markup

Put `class="pu"` on `<body>` and wrap the content in `.pu-page`.

| Class / attribute | Use |
|---|---|
| `.pu-header` + `[data-pu-done]` | Title row with a Done button (hidden when embedded) |
| `.pu-card`, `.pu-row` | Grouped settings. A row is label, control and optional `.pu-hint`; one column below 600px, two columns above. At least 48px high (`--pu-row`). |
| `.pu-btn`, `.pu-secondary`, `.pu-danger` | Buttons, at least 56px high (`--pu-tap`) |
| `.pu-actions`, `.pu-sticky` | Button bar, optionally pinned to the bottom |
| `input.pu-switch[type=checkbox][role=switch]` | On/off switch, at least 48px high (`--pu-row`) |
| `fieldset.pu-choice` with radio `label`s | Plain-language choice cards for enums, using `<b>` for the title |
| `.pu-pill.pu-ok\|pu-warn\|pu-error` | Status chips |
| `.pu-alert.pu-ok\|pu-warn\|pu-error` | Inline messages |
| `.pu-code` | Fingerprints and other machine text; wraps anywhere |
| `details.pu-details` | Collapsed Advanced sections |
| `.pu-secure` + `[data-pu-reveal]` | Secret input with a Show/Hide button |
| `[data-pu-step]`, `[data-pu-stepper]`, `[data-pu-back]`, `[data-pu-next]` | Wizard steps, progress dots ("Step 2 of 5") and navigation |
| `[data-pu-t="key"]` | Text replaced with `pu.t(key)` on `pu.init()` |

Rows (`.pu-row`), switches (`.pu-switch`) and form fields are at least 48px high (`--pu-row`), and buttons
are at least 56px high (`--pu-tap`). `check.mjs` enforces both sizes on the demo at phone and tablet widths
in both themes.

## Tokens

`--pu-bg`, `--pu-surface`, `--pu-text`, `--pu-muted`, `--pu-border`, `--pu-accent`, `--pu-link`,
`--pu-on-accent`, `--pu-on-danger`, `--pu-ok`, `--pu-warn`, `--pu-danger`, `--pu-radius`, `--pu-tap`, `--pu-row`, `--pu-scheme`.
Light and dark values follow Streamline's palette (`src/css/main.css`, `src/css/dark-mode.css`).

`<html>` never gets `color-scheme: dark`, because a framed page would then paint an opaque canvas (see
[plugin-surfaces.md](../plugin-surfaces.md), Actions > `open`). Form controls get `color-scheme` one by one
instead.

## Script: `window.pu`

- `pu.init({strings, fit})` adds translation tables (`{de: {"Key": "Schlüssel"}}`) and applies `[data-pu-t]`.
  With `embed=1` and a parent frame it posts `streamline:ready`. With `fit: true` (also only when embedded) it
  posts `streamline:size` for `.pu-page` now and whenever its size changes; pair it with `"fit": true` on the
  skin's `open` action.
- `pu.t(key, vars)` translates and fills `{name}` placeholders. Missing keys fall back to the key itself, so the
  English text is the key.
- `pu.done()` closes the page in whatever opened it:
  - inside a frame (Streamline overlays and surface dialogs): posts `streamline:close`;
  - otherwise: goes to `returnTo` or `return` when valid, then closes the page:
    - when the page is embedded (`embed=1`) and `window.flutter_inappwebview.callHandler` exists, calls
      `window.flutter_inappwebview.callHandler("pluginSurface", { type: "close" })` (the Decaid surface sheet
      contract in decentespresso/decaid#1535, used for notification actions in decentespresso/decaid#1537;
      only `{ type: "close" }` is understood and the sheet also draws its own close button);
    - otherwise falls back to `history.back()`.
  - Current Decaid per-device pages open in the platform in-app browser; that browser supplies its own close
    control, and those hosts expose no JavaScript close handler. A standalone page should still provide a Done
    or Close control that calls `pu.done()` (or relies on the browser back action).
  - Only same-host HTTP(S) targets without credentials are followed. `returnTo` is an absolute URL on the
    current hostname; any port on that host is allowed because the skin runs on a different port than the
    Decaid API origin. A skin-local `return` path must start with a single `/` (no `//` or `\`), is resolved
    against the live skin port from `GET /api/v1/webui/server/status`, and must resolve to exactly that skin
    origin, as
    [Decaid's plugin guide](https://github.com/decentespresso/decaid/blob/main/doc/Plugins.md#the-return-parameter)
    requires.
- `pu.api(path, {method, body})` is a same-origin JSON fetch; a path that resolves to another origin is
  rejected before fetching. On a non-2xx answer it throws an `Error` whose `status` and `data` hold the
  response.
- `pu.secureValue(input, wasSet)` returns the value to send for a secure setting: the typed text, or
  `{"isSet": true}` to keep a stored secret, or `undefined` (leave the key out) when nothing is stored and
  nothing was typed. Decaid never returns secure values, so a page only knows `wasSet` from
  `GET /api/v1/plugins/<id>/settings`. Clear the input after saving.
- `pu.fingerprint(hex)` formats a SHA-256 digest as `91:B4:...` for display.
- `pu.wizard(container, onNext)` runs the `[data-pu-step]` sections. `onNext(index, section)` may return
  `false` (or a promise of `false`) to stay on the current step. `Next` is disabled while an async check runs,
  and a late result is ignored if the user moved to another step meanwhile. Moving to a step focuses its `<h2>`.

## Using it from a plugin

Serve the page from your `__httpRequestHandler` with both files inline. Add an empty marker block to
`plugin.js` once:

```js
/* plugin-ui:begin */
/* plugin-ui:end */
```

then vendor the kit into it:

```sh
node /path/to/streamline-js/docs/plugin-ui/vendor.mjs inject plugin.js
# or straight from GitHub, pinned to a commit:
node vendor.mjs inject plugin.js https://raw.githubusercontent.com/decentespresso/streamline-js/<commit>/docs/plugin-ui
```

The block becomes `const PLUGIN_UI = {version, sha256: {css, js}, css, js};`. Build pages with it:

```js
function page(title, body, script) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>${PLUGIN_UI.css}</style><body class="pu"><main class="pu-page">${body}</main>
<script>${PLUGIN_UI.js}</script><script>${script}</script></body></html>`;
}
```

Escape everything you interpolate that is not your own constant text. `vendor.mjs` refuses kit text that
contains `</style` or `</script`.

Guard the copy in your CI:

```sh
node vendor.mjs check plugin.js                  # the block was not edited by hand
node vendor.mjs check plugin.js <kitDir|kitUrl>  # the block matches that kit version
node vendor.mjs hash                             # print this kit's sha256 values
```

Change the kit here, never in a vendored copy, then re-run `inject` in each plugin.

## Checking changes to the kit

```sh
node docs/plugin-ui/check.mjs
```

It tests inject and check (a hand edit, a stale copy, missing markers, remote download HTTP failures) and
runs the script checks for `pu.done()` target validation, frame close, embedded Decaid bridge close,
`pu.secureValue`, `pu.api`, `pu.init`, an empty `pu.wizard()` and the async `onNext`/Back race. When Playwright
is available it renders `demo.html` at 320px, 412px and 1280px in both themes, and checks touch-target sizes,
horizontal overflow, secure-input shrinking with the German Show/Hide labels, theme background and the German
strings. It uses Playwright's browser, or the installed Chrome when Playwright's browser is not downloaded.
