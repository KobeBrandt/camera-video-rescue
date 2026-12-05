# Camera Video Rescue

[![CI](https://github.com/KobeBrandt/camera-video-rescue/actions/workflows/ci.yml/badge.svg)](https://github.com/KobeBrandt/camera-video-rescue/actions/workflows/ci.yml)
[![Deploy](https://github.com/KobeBrandt/camera-video-rescue/actions/workflows/deploy.yml/badge.svg)](https://github.com/KobeBrandt/camera-video-rescue/actions/workflows/deploy.yml)
[![License: GPL v3+](https://img.shields.io/badge/License-GPLv3+-blue.svg)](LICENSE)

**Use it here: https://rescue.kbrandt.dev/**

A free, open-source web tool that gets the video back out of a file recovered from a camera's SD card,
for example a 2 GB `.jpg` that only shows a picture when you open it. Everything happens **in your
browser, on your own computer**: the file is never uploaded anywhere.

It was written for a Canon PowerShot G9 X clip (H.264 1920×1080 25 fps, AAC 48 kHz 256 kb/s) that
recovery software had saved as `.jpg`, and that a paid online repair service said contained
8 min 46 s of footage. It works for any camera that records H.264 video in MP4/MOV files.

## Why does a video open as a picture?

Camera MP4 files contain a small JPEG thumbnail near the start. When the SD card's file table is
lost, recovery tools (PhotoRec, Recuva, …) look for known file signatures. They find the JPEG
signature first and save the data as `.jpg`. The image viewer shows the thumbnail and ignores the
gigabytes of video behind it.

## How to use it

1. Open the [web page](https://rescue.kbrandt.dev/). Chrome or Edge on a
   computer is best for large files.
2. Drop the recovered file on the page and click **Analyse file**.
3. Click **Extract video** and choose where to save the `.mp4`.

If something goes wrong, open **Diagnostic log**, click **Copy log** and paste it into a
[GitHub issue](https://github.com/KobeBrandt/camera-video-rescue/issues/new?template=bug_report.yml)
or a message to the developer. It contains sizes, positions, codec settings and errors. It never
contains the file name, video or sound.

If the page asks for a **reference clip**, add any healthy video recorded with the same camera at
the same resolution and frame rate. It only reads the video settings from it.

## What it does

The tool tries two strategies, in this order:

| Situation | What happens | Result |
| --- | --- | --- |
| The camera's index (`moov` box) is still in the file | Every frame listed in the index is located in the recovered data, even if the data was shifted by missing or extra clusters, and copied into a new MP4. | Video **and audio**, exact timing |
| The index is gone | The raw data is scanned for H.264 frames stored as length-prefixed NAL units. Each candidate's slice header is fully validated. The longest chain of non-overlapping frames with a consistent `frame_num` sequence is kept (dynamic programming), so audio bytes or garbage that happen to look like video are rejected. Display order is rebuilt from the picture order count. The bytes between video frames are split into AAC frames by parsing the AAC-LC bitstream up to each frame's END element. | Video **and audio** (audio format from the reference clip, else 48 kHz stereo) |

The MP4 is written with [Mediabunny](https://mediabunny.dev). It streams straight to disk with the
File System Access API (Chrome, Edge, Opera), so multi-gigabyte files work. Other browsers keep
the result as a Blob until you download it.

### Limitations

- Without the index, audio must be AAC-LC (what cameras record); HE-AAC and other formats are skipped.
- H.264 only: no H.265/HEVC, MJPEG or AVCHD (`.MTS`).
- Data that was overwritten on the card cannot be brought back by any tool.

## Development

Requirements: Node.js 20+ (24 recommended). The end-to-end tests also need `ffmpeg` and `ffprobe`
on your `PATH` to generate and check test videos.

```bash
npm install
npm run dev        # local dev server
npm test           # unit + end-to-end tests (synthetic damaged camera files)
npm run build      # production build in dist/
```

### Project layout

```
src/
  core/            recovery engine (framework-free TypeScript, runs in browser and Node)
    reader.ts      windowed random-access reader over a File/Blob
    scan.ts        finds moov/mdat boxes and in-band SPS/PPS
    mp4.ts         moov parser (sample tables, avcC, esds)
    locate.ts      maps indexed samples into the recovered file (handles shifts)
    h264.ts        SPS/PPS/slice-header parsing and validation
    carve.ts       index-less frame carving with chain optimisation
    mux.ts         writes the MP4 with Mediabunny
    sink.ts        output to disk (File System Access) or memory
    log.ts         diagnostic log the user can copy (no names, no media)
    aac.ts         AAC-LC frame-length parser (audio without the index)
    aactables.ts   AAC Huffman/band tables generated from FFmpeg
    rescue.ts      analyse() / extract() orchestration
  App.vue          the single-page UI
test/              Vitest tests
```

### Deployment

Every push to `main` builds the site and deploys it to GitHub Pages
(`.github/workflows/deploy.yml`). In the repository settings, under **Pages**, set the source to
**GitHub Actions**.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). **Never attach private footage to an issue.**

## License

Copyright (C) 2026 KobeBrandt and contributors.

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. See [LICENSE](LICENSE).

Canon and PowerShot are trademarks of Canon Inc. This project is not affiliated with or endorsed
by Canon. Mediabunny is used under the Mozilla Public License 2.0. The AAC Huffman tables in `src/core/aactables.ts` come from FFmpeg (LGPL-2.1-or-later).
