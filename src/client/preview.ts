import type { DocMessage } from "../shared/wire.ts";
import { DocModel } from "./model.ts";
import { createPlay } from "./play.ts";
import { fontFamilies, loadFonts, renderNode, setKeyframes, setTailwindCss } from "./render.ts";

/** The address that shows one screen as a web page. */
export function previewUrl(page: string, id: string): string {
  return `/?preview=${encodeURIComponent(id)}&page=${encodeURIComponent(page)}`;
}

/**
 * Preview: one screen as a web page, with no canvas around it. The screen fills the
 * window's width, so breakpoints respond to the window as they will in the product, and
 * the page scrolls as usual. Triggers always run, and the page follows the design live.
 */
export function startPreview(params: URLSearchParams) {
  const id = params.get("preview") ?? "";
  const pageId = params.get("page") ?? "";
  const root = document.createElement("div");
  root.id = "preview";
  root.className = "pn-root playing";
  document.body.appendChild(root);

  const model = new DocModel();
  const play = createPlay(root);
  play.set(true);
  root.addEventListener("click", (e) => play.click(e.clientX, e.clientY));

  let signature: string | undefined;
  let variableNames: string[] = [];

  function onMessage(msg: DocMessage) {
    if (msg.t !== "doc") return;
    model.apply(msg);
    const doc = model.doc!;
    if (msg.css !== undefined) setTailwindCss(msg.css);
    setKeyframes(doc.keyframes);
    for (const name of variableNames) root.style.removeProperty(name);
    variableNames = [];
    for (const k in doc.variables) {
      const name = "--" + k.replace(/^--/, "");
      root.style.setProperty(name, String(doc.variables[k]));
      variableNames.push(name);
    }
    void loadFonts(fontFamilies(doc));

    const page = doc.pages.find((p) => p.id === pageId) ?? doc.pages.find((p) => p.children.some((n) => n.id === id));
    const node = page?.children.find((n) => n.id === id);
    const next = node && page ? model.signature(node, page.id) : undefined;
    if (next && next === signature) return;
    signature = next;
    const el = node ? renderNode({ ...node, hidden: false }, { doc, index: model.index }) : null;
    if (!node || !el) {
      document.title = "penna";
      const note = document.createElement("p");
      note.className = "preview-missing";
      note.textContent = `No screen "${id}" in this project.`;
      root.replaceChildren(note);
      return;
    }
    document.title = `${node.name ?? node.id} · penna`;
    // The design gives the screen a fixed width for the canvas. Here the window decides.
    el.style.setProperty("width", "100%");
    el.style.setProperty("max-width", "none");
    el.style.setProperty("min-height", "100dvh");
    el.style.setProperty("margin", "0");
    root.replaceChildren(el);
  }

  function connect() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    ws.onclose = () => setTimeout(connect, 1000);
    ws.onmessage = (e) => onMessage(JSON.parse(e.data) as DocMessage);
  }
  connect();
}
