import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const AUDIO_START_BINDING = "__replayAudioCaptureStarted";

export async function installPageAudioCapture(context, onStart = () => {}) {
  await context.exposeBinding(AUDIO_START_BINDING, ({ frame }) => {
    onStart({ url: frame.url() });
  });
  await context.addInitScript(audioCaptureInitScript);
}

export async function stopPageAudioCapture(page) {
  const result = await page.evaluate(async () => {
    const capture = globalThis.__replayAudioCapture;
    if (!capture) throw new Error("audio capture runtime is missing");
    return capture.stop();
  });
  if (!result?.base64) {
    const details = Array.isArray(result?.errors) && result.errors.length
      ? `: ${result.errors.join("; ")}`
      : "";
    throw new Error(`page audio capture returned no data${details}`);
  }
  return {
    bytes: Buffer.from(result.base64, "base64"),
    mimeType: result.mimeType || "audio/webm",
    errors: result.errors || []
  };
}

export async function muxReplayAudio({
  visualPath,
  audioPath,
  outputPath,
  audioOffsetMs = 0,
  exec = execFileAsync
}) {
  await exec("ffmpeg", buildAudioMuxArgs({
    visualPath,
    audioPath,
    outputPath,
    audioOffsetMs
  }), { maxBuffer: 10 * 1024 * 1024 });
}

export function buildAudioMuxArgs({
  visualPath,
  audioPath,
  outputPath,
  audioOffsetMs = 0
}) {
  const offsetSeconds = Math.max(0, Number(audioOffsetMs) || 0) / 1000;
  return [
    "-y", "-loglevel", "error",
    "-i", visualPath,
    "-itsoffset", offsetSeconds.toFixed(3), "-i", audioPath,
    "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "copy",
    "-c:a", "libopus", "-b:a", "128k",
    "-af", "apad",
    "-shortest",
    outputPath
  ];
}

export async function writeCapturedAudio(path, capture) {
  await writeFile(path, capture.bytes);
}

export async function probeMediaStreams(path, exec = execFileAsync) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error",
    "-show_entries", "stream=index,codec_type,codec_name,sample_rate,channels",
    "-of", "json",
    path
  ]);
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed.streams) ? parsed.streams : [];
}

export async function fileHasAudio(path, exec = execFileAsync) {
  return (await probeMediaStreams(path, exec)).some((stream) => stream.codec_type === "audio");
}

function audioCaptureInitScript() {
  if (globalThis.__replayAudioCapture) return;

  const NativeAudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
  const errors = [];
  const chunks = [];
  const mirroredContexts = new WeakMap();
  const retainedNodes = [];
  const wiredMedia = new WeakSet();
  let recorder;

  const recordError = (label, error) => {
    errors.push(`${label}: ${error?.message || String(error)}`);
  };

  if (!NativeAudioContext || typeof MediaRecorder === "undefined") {
    globalThis.__replayAudioCapture = {
      stop: async () => ({
        base64: "",
        mimeType: "",
        errors: ["Web Audio or MediaRecorder is unavailable"]
      })
    };
    return;
  }

  const captureContext = new NativeAudioContext();
  const captureDestination = captureContext.createMediaStreamDestination();

  const resumeCapture = () => {
    captureContext.resume().catch((error) => recordError("resume capture context", error));
  };
  for (const type of ["pointerdown", "mousedown", "touchstart", "keydown"]) {
    globalThis.addEventListener(type, resumeCapture, { capture: true });
  }

  const mirrorContext = (context) => {
    if (!context || context === captureContext || mirroredContexts.has(context)) return;
    try {
      const destination = context.createMediaStreamDestination();
      const source = captureContext.createMediaStreamSource(destination.stream);
      source.connect(captureDestination);
      mirroredContexts.set(context, destination);
      retainedNodes.push(destination, source);
    } catch (error) {
      recordError("mirror AudioContext", error);
    }
  };

  const wrapAudioContext = (name) => {
    const Native = globalThis[name];
    if (!Native) return;
    const Wrapped = new Proxy(Native, {
      construct(target, args) {
        const context = Reflect.construct(target, args);
        mirrorContext(context);
        return context;
      }
    });
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: Wrapped
    });
  };
  wrapAudioContext("AudioContext");
  if (globalThis.webkitAudioContext && globalThis.webkitAudioContext !== globalThis.AudioContext) {
    wrapAudioContext("webkitAudioContext");
  }

  const nativeConnect = globalThis.AudioNode?.prototype?.connect;
  if (nativeConnect) {
    globalThis.AudioNode.prototype.connect = function(destination, ...args) {
      const result = nativeConnect.call(this, destination, ...args);
      const mirroredDestination = mirroredContexts.get(this.context);
      if (mirroredDestination && destination === this.context.destination) {
        try {
          nativeConnect.call(this, mirroredDestination, ...args);
        } catch (error) {
          recordError("mirror AudioNode.connect", error);
        }
      }
      return result;
    };
  }

  const wireMediaElement = (element) => {
    if (wiredMedia.has(element)) return;
    wiredMedia.add(element);
    try {
      const source = captureContext.createMediaElementSource(element);
      source.connect(captureContext.destination);
      source.connect(captureDestination);
      retainedNodes.push(source);
      resumeCapture();
    } catch (error) {
      recordError("capture HTMLMediaElement", error);
    }
  };

  const nativePlay = globalThis.HTMLMediaElement?.prototype?.play;
  if (nativePlay) {
    globalThis.HTMLMediaElement.prototype.play = function(...args) {
      wireMediaElement(this);
      return nativePlay.apply(this, args);
    };
  }

  const mimeTypes = [
    "audio/webm;codecs=opus",
    "audio/webm"
  ];
  const mimeType = mimeTypes.find((value) => MediaRecorder.isTypeSupported(value)) || "";
  try {
    recorder = mimeType
      ? new MediaRecorder(captureDestination.stream, { mimeType })
      : new MediaRecorder(captureDestination.stream);
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data?.size) chunks.push(event.data);
    });
    recorder.addEventListener("error", (event) => {
      recordError("MediaRecorder", event.error || event);
    });
    recorder.start(1000);
    Promise.resolve(globalThis.__replayAudioCaptureStarted?.()).catch(() => {});
  } catch (error) {
    recordError("start MediaRecorder", error);
  }

  const blobToBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  };

  globalThis.__replayAudioCapture = {
    stop: async () => {
      if (!recorder) return { base64: "", mimeType, errors };
      if (recorder.state !== "inactive") {
        await new Promise((resolve) => {
          recorder.addEventListener("stop", resolve, { once: true });
          recorder.stop();
        });
      }
      const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
      return {
        base64: await blobToBase64(blob),
        mimeType: blob.type,
        errors
      };
    }
  };
}
