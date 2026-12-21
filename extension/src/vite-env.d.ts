/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

declare module '*.css?inline' {
  const css: string;
  export default css;
}

declare module '@fontsource-variable/inter/wght.css';
