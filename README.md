# Pixback

Pixback keeps a local AI edit and restores the rest of the photo from the original. Images stay on your device.

[Live demo](https://vikivanov.github.io/pixback/) · [npm](https://www.npmjs.com/package/pixback-cli)

![Original mug, AI edit with unintended changes highlighted in orange, and Pixback result with the yellow mug](docs/before-after.png)

The request was to make the mug yellow. In the browser example (1024 x 1024), **0.11%** of pixels in the AI edit matched the original exactly. After Pixback, **91.21%** matched.

## Browser

Pixback aligns the two images, corrects colour drift and blends the selected changes into the original. Every pixel outside the blend mask stays identical to the original.

Open the original and the edited image, or try the mug example. Review the detected regions, switch off unwanted changes and use the brush to refine the edges. Save the result as a PNG.

To run locally, serve the repository root and open <http://127.0.0.1:5179/>.

```sh
python -m http.server 5179 --bind 127.0.0.1
```

## Command line

Run with Node.js 22.2 or newer.

```sh
npx pixback-cli original.png edited.png -o result.png
```

For repeated use, install with `npm install -g pixback-cli` and run `pixback`. From a clone, use `node bin/pixback.js`.

The CLI accepts 8-bit PNG files. The browser also accepts JPEG and WebP.

| Option | Description |
| --- | --- |
| `-o, --output FILE` | Save the result |
| `--mask FILE` | Save the blend mask as a greyscale PNG |
| `--sensitivity 0-100` | Higher values detect subtler changes (default 50) |
| `--feather PX` | Soften edges (default 0.6% of the longest side) |
| `--json` | Print measurements and detected regions as JSON |

Specify an output, a mask or both. Exit codes are `0` for success, `1` for invalid input and `2` when Pixback declines the edit.

## Limitations

Pixback works best when most of the scene stays the same. It can reject images that fail to align or edits that affect the whole frame. A moved object can count as an edit, and touching changes can merge into one region. A low-resolution edit may look soft on a larger original.

The [test fixtures](test/fixtures/real/) include seven Qwen-Image 2.1 edits. In a separate check of six ChatGPT edits, four changed the wider scene and two stayed local. Gemini is untested.

## Development

Run `node --test` for the test suite, `npm run eval` for per-image measurements and `npm run bench` for timings.

[Contributing](CONTRIBUTING.md) | [Architecture](docs/architecture.md) | [MIT licence](LICENSE)
