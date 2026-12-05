/// <reference types="vite/client" />
declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<object, object, unknown>;
  export default component;
}

/** Version and commit of this build, e.g. "1.0.0+abc1234" (set in vite.config.ts). */
declare const __APP_VERSION__: string;
