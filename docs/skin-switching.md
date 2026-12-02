# Switching skins from inside the webview

Ask Decaid to do it. One synchronous call:

```js
if (switchSkinNatively(window.decentApp, skinId)) return; // Decaid navigates
```

`window.decentApp.switchSkin(skinId)` (decaid#1108) returns `true` when the
host accepted the request and is driving the navigation itself, persisting the
new default in-process. It is **not** a Promise, and `true` is the only
acceptance — see `switchSkinNatively` in `src/modules/skin-version.js`, which
is also the feature probe: no host, no native nonce, not the trusted main-frame
SkinView, or an unknown skin all answer `false`.

Pass the installed skin's **ID**, never its name, URL or repo slug.

No token is involved. Do not reach for the management REST endpoints instead:
`PUT /api/v1/webui/skins/default` and `POST /api/v1/webui/server/{stop,start}`
are gated on an `extensions:manage` bearer token (decaid#1142), the skin holds
only an `account:proxy` one, and the refusal reaches the user as a bare 401.
Never expose an `extensions:manage` token to the skin to get around that.

## There is no fallback, on purpose

`window.setActiveSkin` (`src/settings/settings.js`) shows an error and stops
when the hook refuses. A host without the hook cannot switch skins from the
skin; the way out is Decaid's own Skins page, which runs the same switch
in-process. Do not add a fallback back:

- The management REST route (`setDefaultSkin` → `/webui/server/stop` →
  `/webui/server/start`) needs an `extensions:manage` token the skin does not
  hold, so it answers 401 on any current host, and it cannot work at all in
  protected café mode.
- Re-entering through the `:3000` redirector after a restart raced Decaid's
  webview: the view classifies a navigation as external until it has picked up
  the new ephemeral port, so the skin opened in the **system browser** (#186).
  No readiness signal is exposed to the page, so no delay closes that window.
- `exitToDashboard()` cannot end a switch either: `classifySkinNavigation()`
  requires the exit URL to match the port Decaid serves right now *and* the
  page's own top-level URL to be on that port (`skin_view.dart`), and a restart
  breaks one or the other.

The plain "Go" exit button elsewhere in Settings is unaffected: it exits a skin
whose server has not been restarted, which is the case the host gate was
written for.
