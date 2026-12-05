# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.1.0] - 2026-12-05

### Added

- Diagnostic log with a “Copy log” button and a pre-filled GitHub issue link, shown when something goes wrong.

## [1.0.0] - 2026-12-05

### Added

- Recovery using the camera's surviving index (`moov`): video and audio, robust to shifted data.
- Index-less H.264 frame carving with full slice-header validation and frame-sequence chain optimisation.
- Reference-clip support to borrow SPS/PPS when they are not in the stream.
- Streaming MP4 output to disk (File System Access API) with in-memory fallback.
- Vue 3 single-page UI deployed to GitHub Pages. Everything runs locally in the browser.
