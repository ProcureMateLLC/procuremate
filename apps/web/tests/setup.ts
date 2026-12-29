import '@testing-library/jest-dom';

// jsdom lacks ResizeObserver, which Radix's positioning primitives (Tooltip,
// Popover, …) require. Provide a no-op polyfill so those components can mount
// under test.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
