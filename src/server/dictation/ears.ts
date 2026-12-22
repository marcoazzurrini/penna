import { fork, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const MODEL = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8";
const MODEL_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL}.tar.bz2`;
const MODEL_SHA256 = "a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1";
const CACHE = path.join(os.homedir(), ".cache", "penna");
/** Unload the model after this long without speech. */
const IDLE = 10 * 60_000;

const modelDir = () => process.env.PENNA_SPEECH_MODEL || path.join(CACHE, MODEL);
const modelInstalled = () => fs.existsSync(path.join(modelDir(), "tokens.txt"));

/** Only publish the model after checking its digest and extracting it successfully. */
async function install() {
  fs.mkdirSync(CACHE, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE, "download-"));
  try {
    const res = await fetch(MODEL_URL, { signal: AbortSignal.timeout(600_000) });
    if (!res.ok || !res.body) throw new Error(`Could not download the speech model (${res.status}).`);
    const hash = crypto.createHash("sha256");
    const archive = path.join(tmp, "model.tar.bz2");
    await pipeline(
      Readable.fromWeb(res.body as never),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          hash.update(c);
          yield c;
        }
      },
      fs.createWriteStream(archive),
    );
    if (hash.digest("hex") !== MODEL_SHA256) throw new Error("The downloaded speech model is damaged. Try again.");
    await new Promise<void>((resolve, reject) => {
      const tar = spawn("tar", ["xjf", archive, "-C", tmp], { stdio: "ignore" });
      tar.on("error", reject);
      tar.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("Could not unpack the speech model."))));
    });
    // Renaming last means a half-finished install is never used.
    if (!modelInstalled()) fs.renameSync(path.join(tmp, MODEL), path.join(CACHE, MODEL));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Keep one warm recognizer. Never queue another viewer's recording. */
export class Dictation {
  private worker?: ChildProcess;
  private idle?: NodeJS.Timeout;
  private busy = false;
  private closed = false;

  async transcribe(pcm: Buffer): Promise<string> {
    if (this.busy) throw new Error("Another comment is being transcribed. Try again shortly.");
    this.busy = true;
    clearTimeout(this.idle);
    try {
      try { createRequire(import.meta.url).resolve("sherpa-onnx-node"); }
      catch { throw new Error("Install penna with optional dependencies to use local dictation."); }
      if (!modelInstalled()) {
        if (process.env.PENNA_SPEECH_MODEL) throw new Error("Check PENNA_SPEECH_MODEL. The model directory is missing tokens.txt.");
        await install();
      }
      if (this.closed) throw new Error("Dictation stopped.");
      const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
      const file = fileURLToPath(new URL("./ears-worker." + ext, import.meta.url));
      if (!this.worker) {
        const child = fork(file, [modelDir()], { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [] });
        child.once("exit", () => {
          if (this.worker === child) this.worker = undefined;
        });
        this.worker = child;
      }
      const child = this.worker;
      return await new Promise<string>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          child.off("message", finish);
          child.off("exit", fail);
          child.off("error", fail);
        };
        const finish = (text: string) => {
          cleanup();
          resolve(text);
        };
        const fail = () => {
          cleanup();
          this.unload();
          reject(new Error("Local transcription failed. Check that sherpa-onnx-node and the speech model are installed."));
        };
        const timer = setTimeout(fail, 60_000);
        child.once("message", finish);
        child.once("exit", fail);
        child.once("error", fail);
        child.send(pcm, (err) => { if (err && this.worker === child) fail(); });
      });
    } finally {
      this.busy = false;
      this.idle = setTimeout(() => this.unload(), IDLE);
      this.idle.unref();
    }
  }

  private unload() {
    this.worker?.kill();
    this.worker = undefined;
  }

  close() {
    this.closed = true;
    clearTimeout(this.idle);
    this.unload();
  }
}
