# Changelog

## 0.1.0 - 2026-12-24

First release.

- Web app: two pictures in (PNG, JPEG, WebP), one PNG out. Compare slider, drift view, regions to switch on and off,
  sensitivity, edge softness and a brush. Everything runs in the browser tab.
- Command line: `pixback original.png edited.png -o out.png`, with `--mask`, `--sensitivity`, `--feather` and `--json`.
- Engine: corrects shift, scale and rotation of the whole frame and overall colour drift, finds the edit as separate regions, and
  copies every pixel outside them from the original byte for byte.
- Refuses edits that change the whole picture, and pictures that do not line up.
