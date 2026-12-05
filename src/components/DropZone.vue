<script setup lang="ts">
import { ref, useId } from 'vue';

const props = defineProps<{
  title: string;
  hint: string;
  accept?: string;
  file: File | null;
  disabled?: boolean;
  compact?: boolean;
}>();

const emit = defineEmits<{ select: [file: File | null] }>();
const dragging = ref(false);
const inputId = useId();

function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1e3)} kB`;
}

function extension(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toUpperCase().slice(0, 4) : 'FILE';
}

function onChange(e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.files?.[0]) emit('select', input.files[0]);
  input.value = '';
}

function onDrop(e: DragEvent) {
  dragging.value = false;
  if (props.disabled) return;
  const f = e.dataTransfer?.files?.[0];
  if (f) emit('select', f);
}
</script>

<template>
  <div v-if="file" class="file-row">
    <span class="ext mono" aria-hidden="true">{{ extension(file.name) }}</span>
    <div class="file-meta">
      <span class="file-name">{{ file.name }}</span>
      <span class="file-size mono">{{ formatSize(file.size) }}</span>
    </div>
    <button type="button" class="btn btn-secondary remove" :disabled="disabled" @click="emit('select', null)">
      Eject<span class="visually-hidden"> {{ file.name }}</span>
    </button>
  </div>
  <label
    v-else
    :for="inputId"
    class="finder"
    :class="{ dragging, compact, disabled }"
    @dragover.prevent="dragging = !disabled"
    @dragleave="dragging = false"
    @drop.prevent="onDrop"
  >
    <span class="corner tl" aria-hidden="true" />
    <span class="corner tr" aria-hidden="true" />
    <span class="corner bl" aria-hidden="true" />
    <span class="corner br" aria-hidden="true" />
    <template v-if="!compact">
      <span class="hud hud-top mono" aria-hidden="true"><span class="dot" />STBY</span>
      <span class="hud hud-right mono" aria-hidden="true">H.264 · MP4</span>
      <span class="reticle" aria-hidden="true" />
    </template>
    <span class="finder-title">{{ title }}</span>
    <span class="finder-hint mono">{{ hint }}</span>
    <input :id="inputId" class="visually-hidden" type="file" :accept="accept" :disabled="disabled" @change="onChange" />
  </label>
</template>

<style scoped>
.finder {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 250px;
  padding: 3rem 1.5rem;
  border-radius: var(--radius);
  background:
    linear-gradient(transparent 49.6%, rgba(255, 255, 255, 0.05) 50%, transparent 50.4%),
    linear-gradient(90deg, transparent 49.8%, rgba(255, 255, 255, 0.05) 50%, transparent 50.2%),
    #0c0c0b;
  text-align: center;
  cursor: pointer;
  overflow: hidden;
}

.finder.compact {
  min-height: 0;
  padding: 1.3rem 1rem;
  background: #0c0c0b;
}

.corner {
  position: absolute;
  width: 26px;
  height: 26px;
  border: 0 solid var(--muted);
  transition: all 0.2s ease;
}

.compact .corner {
  width: 14px;
  height: 14px;
}

.tl { top: 12px; left: 12px; border-top-width: 2px; border-left-width: 2px; }
.tr { top: 12px; right: 12px; border-top-width: 2px; border-right-width: 2px; }
.bl { bottom: 12px; left: 12px; border-bottom-width: 2px; border-left-width: 2px; }
.br { bottom: 12px; right: 12px; border-bottom-width: 2px; border-right-width: 2px; }

.finder:hover .corner,
.finder.dragging .corner,
.finder:focus-within .corner {
  border-color: var(--lcd);
}

.finder:hover .tl, .finder.dragging .tl { top: 20px; left: 20px; }
.finder:hover .tr, .finder.dragging .tr { top: 20px; right: 20px; }
.finder:hover .bl, .finder.dragging .bl { bottom: 20px; left: 20px; }
.finder:hover .br, .finder.dragging .br { bottom: 20px; right: 20px; }

.hud {
  position: absolute;
  top: 18px;
  font-size: 0.72rem;
  color: var(--muted);
}

.hud-top {
  left: 50px;
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.hud-right {
  right: 50px;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
}

.finder.dragging .dot {
  background: var(--rec);
}

.reticle {
  width: 34px;
  height: 34px;
  border: 1.5px solid var(--muted);
  border-radius: 50%;
  margin-bottom: 0.6rem;
  position: relative;
}

.reticle::after {
  content: '';
  position: absolute;
  inset: 13px;
  border-radius: 50%;
  background: var(--lcd);
}

.finder-title {
  font-family: var(--display);
  font-size: 1.35rem;
  font-weight: 500;
}

.compact .finder-title {
  font-size: 1.05rem;
}

.finder-hint {
  color: var(--muted);
  font-size: 0.78rem;
}

.finder.disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.file-row {
  display: flex;
  align-items: center;
  gap: 0.9rem;
  padding: 0.8rem;
  border-radius: var(--radius);
  background: #0c0c0b;
  border-left: 3px solid var(--lcd);
}

.ext {
  display: grid;
  place-items: center;
  width: 52px;
  height: 40px;
  flex: none;
  border-radius: 4px;
  background: var(--lcd-dim);
  color: var(--lcd);
  font-size: 0.75rem;
  font-weight: 700;
}

.file-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}

.file-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  color: var(--muted);
  font-size: 0.8rem;
}

.remove {
  min-height: 36px;
  padding: 0.3rem 0.9rem;
  font-size: 0.72rem;
}
</style>
