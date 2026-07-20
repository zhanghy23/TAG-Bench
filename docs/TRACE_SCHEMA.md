# HTML Game Replay Trace v1

This trace is meant for browser-native HTML games, especially canvas/WebGL games. It records player input, not agent reasoning. A generated game should be launched locally, then this trace can be replayed as real browser mouse and keyboard events.

## Design Rules

- Use absolute time in milliseconds with `t`, measured from after the page is ready.
- Keep events sorted by `t`.
- Use `key.down`/`key.up` for held movement keys in real-time games.
- Use `key.press` only for taps such as jump, attack, confirm, pause.
- Use `pointer.down`/`pointer.move`/`pointer.up` for drag gestures.
- Prefer `coordinates.space = "element"` for canvas games whose canvas is CSS-scaled.
- Keep demos deterministic: reset local storage/session state or provide game-level scenario hooks if needed.
- For games that use `Math.random()`, set `target.randomSeed`; the replayer injects a seeded replacement before page scripts run.

## Top-Level Shape

```json
{
  "version": 1,
  "name": "demo name",
  "viewport": {
    "width": 1280,
    "height": 720,
    "deviceScaleFactor": 1
  },
  "target": {
    "url": "http://127.0.0.1:8080/index.html",
    "waitUntil": "load",
    "readySelector": "canvas",
    "focusSelector": "canvas",
    "startDelayMs": 500,
    "resetStorage": false,
    "randomSeed": "demo-seed-001"
  },
  "coordinates": {
    "space": "element",
    "selector": "canvas",
    "width": 1280,
    "height": 720
  },
  "timing": {
    "unit": "ms",
    "fps": 60,
    "maxDurationMs": 20000
  },
  "events": []
}
```

## Coordinates

`coordinates.space = "viewport"` means `x` and `y` are viewport CSS pixels.

```json
{ "space": "viewport", "width": 1280, "height": 720 }
```

`coordinates.space = "element"` means `x` and `y` are logical game pixels inside an element, normally `canvas`. The replayer maps logical coordinates onto the current element bounding box.

```json
{ "space": "element", "selector": "canvas", "width": 1280, "height": 720 }
```

## Event Types

Mouse/pointer:

```json
{ "t": 0, "type": "pointer.move", "x": 640, "y": 360 }
{ "t": 50, "type": "pointer.down", "button": "left", "x": 640, "y": 360 }
{ "t": 90, "type": "pointer.up", "button": "left", "x": 640, "y": 360 }
{ "t": 200, "type": "pointer.click", "button": "left", "x": 640, "y": 360, "durationMs": 40 }
{ "t": 500, "type": "pointer.move", "x": 900, "y": 360, "durationMs": 300, "steps": 12 }
```

Keyboard:

```json
{ "t": 1000, "type": "key.down", "key": "ArrowRight" }
{ "t": 1200, "type": "key.press", "key": "Space", "durationMs": 35 }
{ "t": 1800, "type": "key.up", "key": "ArrowRight" }
```

Wheel, wait, marker, screenshot:

```json
{ "t": 2000, "type": "wheel", "deltaX": 0, "deltaY": 300 }
{ "t": 2500, "type": "wait" }
{ "t": 3000, "type": "marker", "label": "boss fight visible" }
{ "t": 3500, "type": "screenshot", "path": "artifacts/frame.png" }
```

Events may also use `frame` instead of `t`. In that case, the replayer converts it using top-level `timing.fps`.

```json
{ "frame": 60, "type": "key.press", "key": "Space" }
```

At `fps = 60`, `frame: 60` means `t = 1000ms`.

## Key Names

Use Playwright/DOM-style key names:

- `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`
- `Space`, `Enter`, `Escape`, `Tab`, `Shift`, `Control`, `Alt`
- Letter keys such as `A`, `D`, `W`, `S`, `Z`, `X`
- Digit keys such as `1`, `2`, `3`

## Recommended Agent Prompt Contract

Ask the agent to create:

```text
game/
  index.html
  ...
  demo_outputs/
    01_title.trace.json
    02_core_loop.trace.json
    03_late_game.trace.json
```

Each trace should demonstrate one feature cluster. Short, focused traces are better than one very long trace.
