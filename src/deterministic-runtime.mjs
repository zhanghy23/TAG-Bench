export const DEFAULT_DETERMINISM_SEED = "html-game-eval-default-seed";
export const DEFAULT_FIXED_EPOCH_MS = Date.UTC(2024, 0, 1);
export const DETERMINISTIC_RUNTIME_VERSION = "callsite-streams-v2";

export function buildDeterminismInitScript({
  seed = DEFAULT_DETERMINISM_SEED,
  adapterInitScript = null
} = {}) {
  const adapter = typeof adapterInitScript === "string" ? adapterInitScript.trim() : "";
  return `
(() => {
  const seed = ${JSON.stringify(String(seed))};
  function hashString(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = h << 13 | h >>> 19;
    }
    h = Math.imul(h ^ h >>> 16, 2246822507);
    h = Math.imul(h ^ h >>> 13, 3266489909);
    return (h ^ h >>> 16) >>> 0;
  }
  let state = hashString(seed);
  let entropyHash = 2166136261;
  let mathRandomCalls = 0;
  let cryptoCalls = 0;
  const mathStreams = new Map();

  function nextUint32() {
    let t = state += 0x6D2B79F5;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    const value = (t ^ t >>> 14) >>> 0;
    entropyHash = Math.imul(entropyHash ^ value, 16777619) >>> 0;
    return value;
  }

  function deterministicRandom() {
    mathRandomCalls += 1;
    const stack = String(new Error().stack || "")
      .split("\\n")
      .slice(2, 4)
      .join("|")
      .replace(/https?:\\/\\/[^/\\s)]+/g, "<origin>");
    let streamState = mathStreams.get(stack);
    if (streamState == null) streamState = hashString(seed + "\\u0000" + stack);
    let t = streamState + 0x6D2B79F5;
    streamState = t;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    const value = (t ^ t >>> 14) >>> 0;
    mathStreams.set(stack, streamState);
    entropyHash = Math.imul(entropyHash ^ value, 16777619) >>> 0;
    return value / 4294967296;
  }

  const harnessState = {
    version: 1,
    seed,
    snapshot() {
      return {
        version: 1,
        seed,
        mathRandomCalls,
        mathRandomStreams: mathStreams.size,
        cryptoCalls,
        entropyHash: entropyHash.toString(16).padStart(8, "0")
      };
    }
  };
  Object.defineProperty(globalThis, "__HTML_GAME_DETERMINISM__", {
    value: harnessState,
    configurable: false,
    enumerable: false,
    writable: false
  });
  Object.defineProperty(Math, "random", {
    value: deterministicRandom,
    configurable: true,
    writable: true
  });

  if (globalThis.crypto) {
    const deterministicGetRandomValues = (array) => {
      if (!ArrayBuffer.isView(array) || array instanceof DataView) {
        throw new TypeError("Expected an integer TypedArray");
      }
      cryptoCalls += 1;
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let value = 0;
      for (let index = 0; index < bytes.length; index++) {
        if (index % 4 === 0) value = nextUint32();
        bytes[index] = value >>> (index % 4) * 8 & 0xff;
      }
      return array;
    };
    const deterministicRandomUUID = () => {
      const bytes = new Uint8Array(16);
      deterministicGetRandomValues(bytes);
      bytes[6] = bytes[6] & 0x0f | 0x40;
      bytes[8] = bytes[8] & 0x3f | 0x80;
      const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0"));
      return [
        hex.slice(0, 4).join(""),
        hex.slice(4, 6).join(""),
        hex.slice(6, 8).join(""),
        hex.slice(8, 10).join(""),
        hex.slice(10).join("")
      ].join("-");
    };
    Object.defineProperty(globalThis.crypto, "getRandomValues", {
      value: deterministicGetRandomValues,
      configurable: true
    });
    if (typeof globalThis.crypto.randomUUID === "function") {
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        value: deterministicRandomUUID,
        configurable: true
      });
    }
  }
})();
${adapter}
`;
}

export async function installDeterministicRuntime({
  context,
  page,
  seed = DEFAULT_DETERMINISM_SEED,
  fixedEpochMs = DEFAULT_FIXED_EPOCH_MS,
  adapterInitScript = null
}) {
  await context.addInitScript({
    content: buildDeterminismInitScript({ seed, adapterInitScript })
  });
  await page.clock.install({ time: Number(fixedEpochMs) });
  await page.clock.pauseAt(Number(fixedEpochMs));
}

export async function readDeterminismSnapshot(page) {
  return page.evaluate(() => {
    const state = globalThis.__HTML_GAME_DETERMINISM__;
    return typeof state?.snapshot === "function" ? state.snapshot() : null;
  });
}

export class VirtualTimeline {
  constructor(page, {
    frameStepped = false,
    paced = false,
    timeScale = 1,
    frameMs = 1000 / 60,
    virtualOffsetMs = 0,
    onAdvance = null
  } = {}) {
    this.page = page;
    this.elapsedMs = 0;
    this.frameStepped = frameStepped;
    this.paced = paced;
    this.timeScale = timeScale;
    this.frameMs = frameMs;
    this.virtualOffsetMs = Number(virtualOffsetMs) || 0;
    this.onAdvance = typeof onAdvance === "function" ? onAdvance : null;
  }

  get virtualTimeMs() {
    return this.virtualOffsetMs + this.elapsedMs;
  }

  async advanceTo(targetMs) {
    const delta = Number(targetMs) - this.elapsedMs;
    if (delta > 0) await this.advanceBy(delta);
  }

  async advanceBy(durationMs) {
    let remaining = Number(durationMs);
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    while (remaining > 0) {
      const step = this.frameStepped ? Math.min(remaining, this.frameMs) : remaining;
      await this.page.clock.runFor(step);
      this.elapsedMs += step;
      remaining -= step;
      this.onAdvance?.({
        virtualTimeMs: this.virtualTimeMs,
        timelineElapsedMs: this.elapsedMs,
        stepMs: step
      });
      if (this.paced) await realSleep(step / this.timeScale);
    }
  }
}

function realSleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
