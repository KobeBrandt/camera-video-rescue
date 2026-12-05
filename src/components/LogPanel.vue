<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{
  /** The full log text. */
  text: string;
  /** Link to open a new GitHub issue. */
  issueUrl: string;
  /** Show the log expanded (used when something failed). */
  open?: boolean;
}>();

const copied = ref<'idle' | 'ok' | 'failed'>('idle');
const area = ref<HTMLTextAreaElement | null>(null);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.text);
    copied.value = 'ok';
  } catch {
    // older browsers / insecure contexts: select the text and use the legacy command
    area.value?.select();
    copied.value = document.execCommand?.('copy') ? 'ok' : 'failed';
  }
  setTimeout(() => (copied.value = 'idle'), 2500);
}
</script>

<template>
  <details class="log" :open="open">
    <summary class="mono">Diagnostic log</summary>
    <p class="why">
      This log helps the developer see what went wrong. It contains file sizes, positions, codec settings and error
      messages. It does <strong>not</strong> contain your file name, video or sound. Check it below before you send it.
    </p>
    <textarea ref="area" class="mono" readonly rows="10" :value="text" aria-label="Diagnostic log" />
    <div class="row">
      <button class="btn btn-primary" type="button" @click="copy">
        {{ copied === 'ok' ? 'Copied ✓' : copied === 'failed' ? 'Select & copy manually' : 'Copy log' }}
      </button>
      <a class="btn btn-secondary" :href="issueUrl" target="_blank" rel="noopener">Open an issue on GitHub</a>
    </div>
    <p class="mono hint" aria-live="polite">
      {{ copied === 'ok' ? 'Log copied: paste it into the issue or a message.' : 'Paste the copied log into a GitHub issue or a message.' }}
    </p>
  </details>
</template>

<style scoped>
.log {
  border-top: 1px dashed var(--line);
  padding-top: 0.9rem;
}

.log summary {
  cursor: pointer;
  font-size: 0.78rem;
  text-transform: uppercase;
  color: var(--muted);
}

.log summary:hover {
  color: var(--text);
}

.why {
  color: var(--muted);
  font-size: 0.9rem;
  margin: 0.8rem 0;
}

textarea {
  width: 100%;
  resize: vertical;
  padding: 0.8rem;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: #0c0c0b;
  color: #d9d4c6;
  font-size: 0.72rem;
  line-height: 1.5;
  white-space: pre;
}

.row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.8rem;
  margin-top: 0.8rem;
}

.hint {
  font-size: 0.72rem;
  color: var(--muted);
  margin: 0.6rem 0 0;
}
</style>
