(globalThis as any).window = globalThis;
(globalThis as any).activeDocument = { visibilityState: "visible" };
// Keeps timer callbacks so a test can fire them without waiting.
export const ticks: (() => void)[] = [];
const realSetInterval = globalThis.setInterval;
(globalThis as any).setInterval = (fn: () => void, ms: number) => { ticks.push(fn); return realSetInterval(fn, ms); };
