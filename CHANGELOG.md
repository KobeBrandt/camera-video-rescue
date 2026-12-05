# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.2.1] - 2026-12-05

### Fixed

- Audio recovery without the index now handles cameras that pad every sample with zero bytes
  (for example to 8-byte boundaries): padding is skipped and the search resumes after non-audio bytes.

### Added

- Diagnostics: gap size distribution, the largest unparsed gaps, the reference clip's sample layout,
  and whether the reference clip's own AAC frames parse.

## [1.2.0] - 2026-12-05

### Added

- Audio recovery without the camera's index: the gaps between video frames are split into AAC frames by
  parsing the AAC-LC bitstream (Huffman tables from FFmpeg, LGPL-2.1+). Audio is anchored to the video timeline.
- Warning when a reference clip's video settings do not match the recovered stream.
- Diagnostics for frame ordering (GOP structure, dropped packets).

### Fixed

- When picture order counts would force dropping frames and the stream has no B-frames, frames are shown in decode order instead of being dropped.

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
