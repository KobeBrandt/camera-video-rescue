<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import DropZone from './components/DropZone.vue';
import LogPanel from './components/LogPanel.vue';
import { DiagnosticLog, describeError } from './core/log';
import { analyse, extract, type Analysis, type ExtractReport } from './core/rescue';
import { memorySink, pickDiskSink } from './core/sink';

type Phase = 'idle' | 'analysing' | 'analysed' | 'extracting' | 'done' | 'error';

const REPO_URL = 'https://github.com/KobeBrandt/camera-video-rescue';

const file = shallowRef<File | null>(null);
const reference = shallowRef<File | null>(null);
const frameRate = ref(25);
const phase = ref<Phase>('idle');
const progress = ref(0);
const stage = ref('');
const analysis = shallowRef<Analysis | null>(null);
const report = shallowRef<ExtractReport | null>(null);
const errorMessage = ref('');
const resultUrl = ref('');
const resultName = ref('');
const savedToDisk = ref(false);
let controller: AbortController | null = null;

// ---- diagnostic log (copied by the user when something goes wrong) ----
const diag = new DiagnosticLog();
const logText = ref('');

function environment(): Record<string, string> {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    version: __APP_VERSION__,
    date: new Date().toISOString(),
    browser: navigator.userAgent,
    'disk output (File System Access)': String(typeof (window as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'),
    'device memory (GB)': String(nav.deviceMemory ?? 'unknown'),
    cores: String(navigator.hardwareConcurrency ?? 'unknown'),
  };
}

function refreshLog() {
  logText.value = diag.text(environment());
}

/** Issue link; the log is pre-filled when it fits in a URL, otherwise the user pastes it. */
const issueUrl = computed(() => {
  const base = `${REPO_URL}/issues/new?template=bug_report.yml`;
  const withLog = `${base}&log=${encodeURIComponent(logText.value)}`;
  return withLog.length < 7500 ? withLog : base;
});

window.addEventListener('error', (e) => {
  diag.add(`window error: ${e.message} at ${e.filename}:${e.lineno}`);
  refreshLog();
});
window.addEventListener('unhandledrejection', (e) => {
  diag.add(`unhandled rejection: ${describeError(e.reason)}`);
  refreshLog();
});

const busy = computed(() => phase.value === 'analysing' || phase.value === 'extracting');
const percent = computed(() => Math.round(progress.value * 100));

function clearResult() {
  if (resultUrl.value) URL.revokeObjectURL(resultUrl.value);
  resultUrl.value = '';
  report.value = null;
}

function reset() {
  clearResult();
  analysis.value = null;
  errorMessage.value = '';
  phase.value = 'idle';
}

function extensionOf(f: File): string {
  return /\.([^.]+)$/.exec(f.name)?.[1]?.toLowerCase() ?? '(none)';
}

function selectFile(f: File | null) {
  file.value = f;
  reset();
  diag.clear();
  if (f) diag.add(`file selected: extension=${extensionOf(f)} size=${f.size} type=${f.type || 'unknown'} lastModified=${new Date(f.lastModified).toISOString()}`);
  refreshLog();
}

function selectReference(f: File | null) {
  reference.value = f;
  diag.add(f ? `reference selected: extension=${extensionOf(f)} size=${f.size}` : 'reference removed');
  if (analysis.value) reset();
}

function fail(e: unknown) {
  if (e instanceof DOMException && e.name === 'AbortError') {
    diag.add('cancelled by user');
    refreshLog();
    phase.value = analysis.value ? 'analysed' : 'idle';
    return;
  }
  diag.add(`ERROR during ${phase.value}: ${describeError(e)}`);
  refreshLog();
  errorMessage.value = e instanceof Error ? e.message : String(e);
  phase.value = 'error';
}

async function runAnalysis() {
  if (!file.value) return;
  reset();
  controller = new AbortController();
  phase.value = 'analysing';
  stage.value = 'Reading the file';
  progress.value = 0;
  try {
    analysis.value = await analyse(file.value, {
      reference: reference.value ?? undefined,
      frameRate: frameRate.value,
      onProgress: (f) => (progress.value = f),
      signal: controller.signal,
      log: diag.add,
    });
    refreshLog();
    phase.value = 'analysed';
  } catch (e) {
    fail(e);
  }
}

async function runExtraction() {
  if (!file.value || !analysis.value) return;
  clearResult();
  errorMessage.value = '';
  const name = file.value.name.replace(/\.[^.]*$/, '') + '-recovered.mp4';
  let sink;
  try {
    // must be the first await in the click handler (browsers require a user gesture)
    sink = (await pickDiskSink(name)) ?? memorySink();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return; // picker closed
    diag.add(`save picker failed, using memory: ${describeError(e)}`);
    sink = memorySink();
  }
  diag.add(`output: ${sink.onDisk ? 'disk (File System Access)' : 'memory'}`);
  controller = new AbortController();
  phase.value = 'extracting';
  progress.value = 0;
  stage.value = 'Starting';
  try {
    analysis.value = { ...analysis.value, video: { ...analysis.value.video!, frameRate: frameRate.value } };
    report.value = await extract(
      file.value,
      analysis.value,
      sink.writable,
      (f) => (progress.value = f),
      controller.signal,
      (s) => {
        stage.value = s;
        diag.add(`stage: ${s}`);
      },
      diag.add,
    );
    const blob = await sink.result();
    resultUrl.value = URL.createObjectURL(blob);
    resultName.value = name;
    savedToDisk.value = sink.onDisk;
    diag.add(`done: output size=${blob.size}`);
    refreshLog();
    phase.value = 'done';
  } catch (e) {
    await sink.writable.abort().catch(() => {});
    fail(e);
  }
}

function cancel() {
  controller?.abort();
}

/** SMPTE-style timecode, HH:MM:SS:FF. */
function timecode(seconds: number, fps = frameRate.value): string {
  const pad = (n: number) => Math.floor(n).toString().padStart(2, '0');
  const frames = Math.round((seconds % 1) * fps) % Math.round(fps);
  return `${pad(seconds / 3600)}:${pad((seconds / 60) % 60)}:${pad(seconds % 60)}:${pad(frames)}`;
}

/** Number of frames in the film-strip progress indicator. */
const STRIP = 28;
const litFrames = computed(() => Math.round(progress.value * STRIP));

onBeforeUnmount(clearResult);
</script>

<template>
  <header class="top">
    <div class="brand mono">
      <span class="rec" :class="{ live: busy }" aria-hidden="true" />
      <span>{{ busy ? 'REC' : 'STBY' }}</span>
      <span class="sep" aria-hidden="true">/</span>
      <span class="brand-name">Camera Video Rescue</span>
    </div>
    <a class="gh mono" :href="REPO_URL" target="_blank" rel="noopener">Source ↗</a>
  </header>

  <main class="wrap">
    <section class="intro">
      <p class="kicker mono">Recovered a “photo” that is 2&nbsp;GB?</p>
      <h1>Your footage is <em>still&nbsp;in&nbsp;there.</em></h1>
      <p class="lede">
        SD-card recovery often saves a camera video as <code>.jpg</code>. It opens as the clip’s thumbnail, but
        the H.264 video and AAC sound are still behind it. Drop the file here: the tool finds the frames and
        rebuilds a normal <code>.mp4</code>.
      </p>
      <ul class="specs mono" aria-label="Key facts">
        <li><span>100%</span> on your computer</li>
        <li><span>0</span> uploads</li>
        <li><span>H.264</span> + AAC</li>
        <li><span>GPL</span> open source</li>
      </ul>
    </section>

    <section class="panel" aria-labelledby="step1">
      <h2 id="step1" class="step mono"><span>01</span> Load the recovered file</h2>
      <DropZone
        title="Drop the recovered file in the frame"
        hint="or click to browse · .jpg .mp4 .mov .dat · multi-GB OK"
        :file="file"
        :disabled="busy"
        @select="selectFile"
      />

      <details class="advanced" :open="analysis?.plan === 'needs-reference'">
        <summary class="mono">Settings · reference clip &amp; frame rate</summary>
        <p class="help">
          Without the camera’s index the tool needs the stream’s video settings (SPS/PPS). They are often inside
          the data. If not, add any healthy clip from the <strong>same camera</strong> at the
          <strong>same resolution and frame rate</strong>.
        </p>
        <DropZone
          title="Add a reference clip"
          hint="optional · a short healthy .MP4 from the same camera"
          accept="video/mp4,video/quicktime,.mp4,.mov"
          :file="reference"
          :disabled="busy"
          compact
          @select="selectReference"
        />
        <label class="fps mono">
          Frame rate (when the index is missing)
          <select v-model.number="frameRate" :disabled="busy">
            <option :value="23.976">23.976p</option>
            <option :value="24">24p</option>
            <option :value="25">25p · PAL</option>
            <option :value="29.97">29.97p · NTSC</option>
            <option :value="30">30p</option>
            <option :value="50">50p</option>
            <option :value="59.94">59.94p</option>
            <option :value="60">60p</option>
          </select>
        </label>
      </details>

      <div class="actions">
        <button class="btn btn-primary" type="button" :disabled="!file || busy" @click="runAnalysis">
          {{ analysis ? 'Analyse again' : 'Analyse' }}
        </button>
      </div>
    </section>

    <section v-if="busy" class="panel" aria-live="polite">
      <div class="progress-head mono">
        <span><span class="rec live" aria-hidden="true" /> {{ phase === 'analysing' ? 'Inspecting the file' : stage }}</span>
        <span class="lcd">{{ percent.toString().padStart(3, '0') }}%</span>
      </div>
      <div class="strip" role="progressbar" :aria-valuenow="percent" aria-valuemin="0" aria-valuemax="100">
        <span v-for="i in STRIP" :key="i" class="cell" :class="{ lit: i <= litFrames }" />
      </div>
      <div>
        <button class="btn btn-secondary" type="button" @click="cancel">Cancel</button>
      </div>
    </section>

    <section v-if="analysis && !busy" class="panel" aria-labelledby="step2">
      <h2 id="step2" class="step mono"><span>02</span> Inspection report</h2>
      <div class="verdict" :class="analysis.plan">
        <span class="verdict-tag mono">{{
          analysis.plan === 'index' ? 'INDEX FOUND' : analysis.plan === 'carve' ? 'NO INDEX' : 'NEEDS REFERENCE'
        }}</span>
        <span v-if="analysis.plan === 'index'">The camera’s own index survived: video and audio come back exactly.</span>
        <span v-else-if="analysis.plan === 'carve'">The video and audio frames will be rebuilt from the raw data.</span>
        <span v-else>Open “Settings” above and add a reference clip.</span>
      </div>
      <div v-for="(w, i) in analysis.warnings" :key="'w' + i" class="verdict needs-reference" role="alert">
        <span class="verdict-tag mono">WARNING</span>
        <span>{{ w }}</span>
      </div>
      <div v-if="analysis.indexedDuration" class="tc">
        <span class="mono tc-label">Duration in index</span>
        <span class="lcd tc-value">{{ timecode(analysis.indexedDuration) }}</span>
      </div>
      <ul class="readout mono">
        <li v-for="(n, i) in analysis.notes" :key="i">{{ n }}</li>
      </ul>
      <div class="actions">
        <button
          class="btn btn-primary"
          type="button"
          :disabled="analysis.plan === 'needs-reference'"
          @click="runExtraction"
        >
          Extract video
        </button>
      </div>
      <LogPanel :text="logText" :issue-url="issueUrl" :open="analysis.plan === 'needs-reference'" />
    </section>

    <section v-if="phase === 'error'" class="panel" role="alert">
      <div class="verdict needs-reference">
        <span class="verdict-tag mono">ERROR</span>
        <span>{{ errorMessage }}</span>
      </div>
      <p class="help">
        Copy the diagnostic log below and send it to the developer (or paste it into a GitHub issue). Never attach
        private footage.
      </p>
      <LogPanel :text="logText" :issue-url="issueUrl" open />
    </section>

    <section v-if="phase === 'done' && report" class="panel" aria-labelledby="step3">
      <h2 id="step3" class="step mono"><span>03</span> Playback</h2>
      <div class="tc">
        <span class="mono tc-label">Recovered</span>
        <span class="lcd tc-value">{{ timecode(report.duration) }}</span>
        <span class="mono tc-sub">
          {{ report.videoPackets.toLocaleString() }} frames ·
          {{ report.audioPackets ? report.audioPackets.toLocaleString() + ' audio frames' : 'no audio' }}
        </span>
      </div>
      <p v-if="savedToDisk" class="help">Saved as <strong>{{ resultName }}</strong>.</p>
      <p v-if="report.missingVideo || report.dropped" class="help">
        {{ report.missingVideo + report.dropped }} frame(s) could not be found or were damaged and were skipped.
      </p>
      <div class="screen">
        <video :src="resultUrl" controls preload="metadata" />
      </div>
      <div class="actions">
        <a v-if="!savedToDisk" class="btn btn-primary" :href="resultUrl" :download="resultName">Save MP4</a>
        <button class="btn btn-secondary" type="button" @click="selectFile(null)">Rescue another file</button>
      </div>
      <p class="help">Video looks wrong, or parts are missing? Send the log below.</p>
      <LogPanel :text="logText" :issue-url="issueUrl" />
    </section>

    <section class="faq" aria-labelledby="how">
      <h2 id="how" class="step mono"><span>NB</span> Field notes</h2>
      <details>
        <summary>Why does my video open as a picture?</summary>
        <p>
          Camera MP4 files carry a small JPEG thumbnail. When the card’s file table is lost, recovery tools hunt for
          known signatures. They hit the JPEG one first and save everything as <code>.jpg</code>. The video data is
          usually still behind it.
        </p>
      </details>
      <details>
        <summary>What does the tool do with my file?</summary>
        <p>
          It reads the file in pieces, inside this tab. First it looks for the camera’s index (the
          <code>moov</code> box) and, if found, copies every listed frame, with audio, into a new MP4. Without the
          index it scans for H.264 frames, checks every header field and keeps the longest chain of frames whose
          numbering is consistent. The MP4 is written with
          <a href="https://mediabunny.dev" target="_blank" rel="noopener">Mediabunny</a>.
        </p>
      </details>
      <details>
        <summary>How is the sound found without the index?</summary>
        <p>
          Camera AAC audio is stored as bare frames without headers: normally only the index knows where one frame
          ends and the next begins. The tool parses the AAC bitstream itself (every Huffman-coded field, up to the
          end-of-frame marker) to find each frame’s length in the bytes between the video frames. Use a reference clip
          so the exact audio format is known; otherwise 48 kHz stereo is assumed.
        </p>
      </details>
      <details>
        <summary>Which cameras work?</summary>
        <p>
          Cameras that record H.264 in MP4/MOV, such as the Canon PowerShot G9 X (1920×1080, 25p, AAC 48 kHz). Not
          H.265/HEVC, MJPEG or AVCHD (.MTS), and nothing brings back data that was overwritten.
        </p>
      </details>
      <details>
        <summary>Which browser?</summary>
        <p>
          Chrome, Edge or Opera on a computer write straight to disk, which is best for multi-GB files. Firefox and
          Safari work too, but hold the result in memory until you save it.
        </p>
      </details>
    </section>
  </main>

  <footer class="foot mono">
    <span>GPL-3.0-or-later</span>
    <span>No cookies · no tracking · no uploads</span>
    <a :href="REPO_URL" target="_blank" rel="noopener">github.com/KobeBrandt/camera-video-rescue</a>
  </footer>
</template>

<style scoped>
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  max-width: 820px;
  margin: 0 auto;
  padding: 1.1rem 1.25rem;
  font-size: 0.8rem;
}

.brand {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  color: var(--muted);
}

.brand-name {
  color: var(--text);
  font-weight: 700;
  text-transform: uppercase;
}

.sep {
  opacity: 0.4;
}

.rec {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--muted);
  vertical-align: middle;
}

.rec.live {
  background: var(--rec);
  box-shadow: 0 0 10px var(--rec);
  animation: blink 1s steps(2, start) infinite;
}

@keyframes blink {
  to {
    visibility: hidden;
  }
}

.gh {
  color: var(--muted);
  text-decoration: none;
}

.gh:hover {
  color: var(--lcd);
}

.wrap {
  max-width: 820px;
  margin: 0 auto;
  padding: 0 1.25rem 2rem;
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.intro {
  padding: 2.5rem 0 1rem;
}

.kicker {
  color: var(--lcd);
  font-size: 0.8rem;
  text-transform: uppercase;
  margin: 0 0 0.8rem;
}

.intro h1 {
  font-family: var(--display);
  font-weight: 400;
  font-size: clamp(2.4rem, 7vw, 4.2rem);
  line-height: 1.02;
  letter-spacing: -0.02em;
  margin: 0 0 1.2rem;
}

.intro h1 em {
  color: var(--rec);
  font-style: italic;
}

.lede {
  color: var(--muted);
  max-width: 62ch;
  margin: 0 0 1.4rem;
}

.specs {
  display: flex;
  flex-wrap: wrap;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  font-size: 0.75rem;
  color: var(--muted);
  text-transform: uppercase;
}

.specs li {
  flex: 1 1 140px;
  padding: 0.7rem 0.9rem;
  border-right: 1px solid var(--line);
}

.specs li:last-child {
  border-right: 0;
}

.specs span {
  display: block;
  color: var(--text);
  font-size: 1.05rem;
  font-weight: 700;
}

.panel {
  position: relative;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 1.4rem;
  display: flex;
  flex-direction: column;
  gap: 1.1rem;
}

.step {
  display: flex;
  align-items: baseline;
  gap: 0.8rem;
  margin: 0;
  font-size: 0.82rem;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text);
}

.step span {
  color: var(--rec);
}

.advanced summary {
  cursor: pointer;
  font-size: 0.78rem;
  color: var(--muted);
  text-transform: uppercase;
}

.advanced summary:hover {
  color: var(--text);
}

.advanced[open] summary {
  margin-bottom: 0.9rem;
}

.help {
  color: var(--muted);
  font-size: 0.92rem;
  margin: 0 0 0.9rem;
}

.fps {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.7rem;
  margin-top: 1rem;
  font-size: 0.78rem;
  color: var(--muted);
  text-transform: uppercase;
}

.fps select {
  font: inherit;
  min-height: 40px;
  padding: 0.3rem 0.6rem;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: #0c0c0b;
  color: var(--lcd);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.8rem;
}

.progress-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 0.82rem;
  text-transform: uppercase;
}

.lcd {
  font-family: var(--mono);
  color: var(--lcd);
  text-shadow: 0 0 12px rgba(244, 182, 63, 0.35);
  font-variant-numeric: tabular-nums;
}

/* film strip: sprocket holes top and bottom, frames light up as work progresses */
.strip {
  display: flex;
  gap: 3px;
  padding: 10px 6px;
  background:
    radial-gradient(circle, var(--panel) 2px, transparent 2.5px) 0 3px / 12px 100% repeat-x,
    radial-gradient(circle, var(--panel) 2px, transparent 2.5px) 0 calc(100% - 3px) / 12px 100% repeat-x,
    #050505;
  background-size: 12px 8px, 12px 8px, auto;
  background-position: 0 1px, 0 calc(100% - 1px), 0 0;
  background-repeat: repeat-x, repeat-x, no-repeat;
  border-radius: 3px;
}

.cell {
  flex: 1;
  height: 30px;
  border-radius: 2px;
  background: #1d1d1b;
  transition: background 0.2s;
}

.cell.lit {
  background: linear-gradient(160deg, #ffcf6b, var(--lcd) 60%, #c4861f);
}

.verdict {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem 0.9rem;
  padding: 0.9rem 1rem;
  border-radius: 4px;
  border-left: 3px solid;
}

.verdict.index {
  background: var(--ok-dim);
  border-color: var(--ok);
}

.verdict.carve {
  background: var(--lcd-dim);
  border-color: var(--lcd);
}

.verdict.needs-reference {
  background: var(--rec-dim);
  border-color: var(--rec);
}

.verdict-tag {
  font-size: 0.72rem;
  font-weight: 700;
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.35);
}

.index .verdict-tag {
  color: var(--ok);
}

.carve .verdict-tag {
  color: var(--lcd);
}

.needs-reference .verdict-tag {
  color: var(--rec);
}

.tc {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.4rem 1rem;
  padding: 1rem 1.1rem;
  background: #0c0c0b;
  border-radius: 4px;
}

.tc-label,
.tc-sub {
  font-size: 0.75rem;
  text-transform: uppercase;
  color: var(--muted);
}

.tc-value {
  font-size: clamp(1.8rem, 6vw, 2.6rem);
  font-weight: 600;
  letter-spacing: 0.04em;
}

.readout {
  margin: 0;
  padding: 1rem 1.1rem;
  list-style: none;
  background: #0c0c0b;
  border-radius: 4px;
  font-size: 0.8rem;
  color: #d9d4c6;
}

.readout li {
  padding-left: 1.3rem;
  position: relative;
}

.readout li::before {
  content: '›';
  position: absolute;
  left: 0;
  color: var(--lcd);
}

.readout li + li {
  margin-top: 0.45rem;
}

.screen {
  padding: 10px;
  border-radius: 8px;
  background: #050505;
  box-shadow: inset 0 0 0 1px var(--line);
}

.screen video {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #000;
  border-radius: 3px;
}

.faq {
  margin-top: 1.5rem;
}

.faq .step {
  margin-bottom: 0.6rem;
}

.faq details {
  border-bottom: 1px solid var(--line);
  padding: 0.95rem 0;
}

.faq summary {
  cursor: pointer;
  font-family: var(--display);
  font-size: 1.15rem;
}

.faq summary:hover {
  color: var(--lcd);
}

.faq p {
  color: var(--muted);
  margin: 0.6rem 0 0;
  max-width: 68ch;
}

.foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.6rem 1.5rem;
  max-width: 820px;
  margin: 0 auto;
  padding: 1.5rem 1.25rem 2.5rem;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 0.72rem;
  text-transform: uppercase;
}

.foot a {
  color: var(--muted);
}

code {
  font-family: var(--mono);
  font-size: 0.85em;
  padding: 0.1em 0.35em;
  border-radius: 3px;
  background: #0c0c0b;
  color: var(--lcd);
}
</style>
