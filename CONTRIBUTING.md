# Contributing

Thanks for helping people get their videos back!

## Ground rules

- **Privacy first.** The tool must never send user data over the network. No analytics, no
  uploads, no third-party requests at runtime.
- **Never share private footage** in issues or pull requests. If a file does not work, describe it
  (camera, settings, size, what the tool reported). A maintainer may ask for a small hex dump of
  the first bytes.
- Be kind: see the [Code of Conduct](CODE_OF_CONDUCT.md).

## Getting started

```bash
npm install
npm run dev
```

Tests need `ffmpeg`/`ffprobe` on your `PATH`; they generate synthetic damaged camera files:

```bash
npm test
npm run typecheck
npm run build
```

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep changes focused; add or update tests in `test/` for behaviour changes in `src/core/`.
3. Make sure `npm run typecheck`, `npm test` and `npm run build` pass.
4. Describe what you changed and how you tested it.

By contributing you agree that your contributions are licensed under the
GNU GPL v3 or later, like the rest of the project.

## Adding support for another camera

The most useful thing you can provide is a **healthy** short test clip from that camera (one you
are happy to share publicly) and a description of the recording settings. Please open an issue first.
