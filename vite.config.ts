import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

// Relative base so the build works on GitHub Pages under /<repo>/ and anywhere else.
export default defineConfig({
  base: './',
  plugins: [vue()],
  build: { target: 'es2022' },
  test: { environment: 'node', testTimeout: 120_000 },
});
