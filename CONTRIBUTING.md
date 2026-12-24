# Contributing

## Reporting bugs

Describe what you expected, what happened and how to reproduce it. Include your browser or Node.js version. For image issues, mention the editor and the requested change. Only attach images you have permission to share publicly.

## Pull requests

Keep changes focused. Run `node --test` with Node.js 22.2 or newer. No installation is needed. Include a regression test for bug fixes.

- Keep the project dependency-free and build-free.
- Keep [the core](docs/architecture.md) independent of browser and Node.js APIs. Preserve every pixel outside the blend mask.
- Process images locally. Never transmit images or their metadata.

For engine changes, compare `npm run eval` and `npm run bench` before and after. Include the results in your pull request.

For interface changes, follow the [local setup](README.md#browser). Check a narrow screen, both themes and keyboard navigation. Use `test/viewport.html` to check layout and exported pixels.
