// Decode a completed comment once, outside the server event loop.
import { createRequire } from "node:module";
import path from "node:path";

const RATE = 16_000;
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const dir = process.argv[2];
const file = (name: string) => path.join(dir, name);
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: RATE, featureDim: 80 },
  modelConfig: {
    transducer: { encoder: file("encoder.int8.onnx"), decoder: file("decoder.int8.onnx"), joiner: file("joiner.int8.onnx") },
    tokens: file("tokens.txt"),
    modelType: "nemo_transducer",
    numThreads: 4,
    provider: "cpu",
    debug: 0,
  },
  decodingMethod: "greedy_search",
});

process.on("message", (pcm: Buffer) => {
  const samples = new Float32Array(pcm.length / 2);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    samples[i] = pcm.readInt16LE(i * 2) / 32768;
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (peak < 0.006) return process.send?.("");
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: RATE });
  recognizer.decode(stream);
  process.send?.(String(recognizer.getResult(stream).text).trim());
});
process.on("disconnect", () => process.exit(0));
