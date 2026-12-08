import type { BoxsvBridge } from "../../shared/api";

// The only global the preload exposes. Nothing else of Node or Electron reaches the renderer.
declare global {
  interface Window {
    boxsv: BoxsvBridge;
  }
}

export {};
