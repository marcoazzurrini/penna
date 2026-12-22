/** Record only while the editor is open. A late result belongs to that editor alone. */
export function bindDictation(button: HTMLButtonElement, status: HTMLElement, field: HTMLTextAreaElement, changed: () => void) {
  let turn: AbortController | undefined;
  let recorder: MediaRecorder | undefined;
  let timer: number | undefined;

  function display(text: string, label: string, pressed = false) {
    status.textContent = text;
    status.hidden = !text;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(pressed));
    button.querySelector<HTMLElement>("i")!.style.setProperty("--i", pressed ? "url(/icon/square.svg)" : "url(/icon/mic.svg)");
    changed();
  }

  function cancel(message = "") {
    turn?.abort();
    turn = undefined;
    clearTimeout(timer);
    recorder?.stream.getTracks().forEach((track) => track.stop());
    recorder = undefined;
    display(message, "Dictate comment locally");
  }

  async function transcribe(audio: Blob, signal: AbortSignal) {
    const ctx = new OfflineAudioContext(1, 1, 16000);
    const decoded = await ctx.decodeAudioData(await audio.arrayBuffer());
    const samples = decoded.getChannelData(0);
    if (samples.length < 3200) throw new Error("Recording too short. Try again.");
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
    const res = await fetch("/api/dictate", { method: "POST", headers: { "content-type": "audio/pcm" }, body: pcm, signal });
    if (!res.ok) throw new Error(await res.text());
    const { text } = await res.json() as { text: string };
    if (signal.aborted) return;
    if (!text) throw new Error("No speech detected. Try again.");
    const combined = [field.value.trimEnd(), text].filter(Boolean).join(" ");
    field.value = combined.slice(0, field.maxLength);
    cancel(combined.length > field.maxLength ? "Comment shortened to fit." : "");
    field.focus();
    field.selectionStart = field.selectionEnd = field.value.length;
  }

  button.onclick = async () => {
    if (turn) {
      if (recorder?.state === "recording") recorder.stop();
      else cancel();
      return;
    }
    const current = turn = new AbortController();
    const fail = (err: Error) => {
      if (!current.signal.aborted) cancel(err.name === "NotAllowedError" ? "Allow microphone access to dictate." : err.message);
    };
    display("Waiting for microphone…", "Cancel dictation");
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error("Microphone recording unavailable.");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      const stop = () => stream.getTracks().forEach((track) => track.stop());
      if (current.signal.aborted) return stop();
      current.signal.addEventListener("abort", stop, { once: true });
      const mic = recorder = new MediaRecorder(stream);
      const parts: Blob[] = [];
      mic.ondataavailable = (event) => parts.push(event.data);
      mic.onerror = () => fail(new Error("Recording failed. Try again."));
      mic.onstop = () => {
        stop();
        if (current.signal.aborted) return;
        clearTimeout(timer);
        recorder = undefined;
        display("Transcribing locally… First use downloads 465 MB.", "Cancel dictation");
        void transcribe(new Blob(parts, { type: mic.mimeType }), current.signal).catch(fail);
      };
      mic.start();
      display("Listening… Click stop when done.", "Stop recording", true);
      timer = window.setTimeout(() => { if (mic.state === "recording") mic.stop(); }, 60_000);
    } catch (err) {
      fail(err as Error);
    }
  };
  window.addEventListener("pagehide", () => cancel());
  document.addEventListener("visibilitychange", () => { if (document.hidden && turn) cancel(); });
  return { cancel, get active() { return !!turn; } };
}
