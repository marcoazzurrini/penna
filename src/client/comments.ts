import { bindDictation } from "./dictation.ts";
import { MAX_COMMENT_IDS, MAX_COMMENT_TEXT, MAX_COMMENTS, type Comment } from "../shared/comments.ts";
import type { Camera, Rect } from "./camera.ts";

/** A comment and the area it was drawn on, in canvas coordinates. */
interface Pinned extends Comment {
  rect: Rect;
}

/** A rectangle on the screen, as two corners. */
export interface Corners {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface CommentsOptions {
  viewport: HTMLElement;
  world: HTMLElement;
  /** Overlay that holds the pins. It ignores the pointer; its controls do not. */
  layer: HTMLElement;
  button: HTMLButtonElement;
  bar: HTMLElement;
  note: HTMLElement;
  camera(): Camera;
  pageId(): string;
  hitTest(x: number, y: number): string | null;
  /** The comments as the message the agent gets. */
  format(list: Comment[]): string;
  /** Hand the comments to the server. False when there is no connection. */
  send(list: Comment[], batch: string): boolean;
  load(): string | null;
  save(json: string): void;
  onToggle(on: boolean): void;
}

const icon = (name: string) => `<i class="ico" style="--i:url(/icon/${name}.svg)"></i>`;

/**
 * Comment mode: the user marks layers, by a click or by drawing a rectangle, and writes
 * a note on each. The notes wait as numbered pins until the user sends them all to the
 * agent's chat. Nothing here changes the design.
 */
export function createComments(opts: CommentsOptions) {
  const { viewport, world, layer } = opts;
  let list: Pinned[] = [];
  let on = false;
  /** The comment being written: a new one, or one from the list. */
  let draft: { item: Pinned; index: number } | null = null;
  let sending: { batch: string; items: Pinned[] } | null = null;
  let sendTimer: number | undefined;
  let noteTimer: number | undefined;

  const draftBox = document.createElement("div");
  draftBox.className = "c-area c-draft";
  const pop = document.createElement("form");
  pop.className = "c-pop";
  pop.dataset.ui = "";
  pop.innerHTML =
    `<span class="c-pop-what"></span><textarea rows="3" maxlength="${MAX_COMMENT_TEXT}" placeholder="What should change here?" aria-label="Comment"></textarea>` +
    `<span class="c-status" role="status" hidden></span><div class="c-pop-row"><button type="button" class="c-mic" aria-label="Dictate comment locally" title="Dictate comment locally">${icon("mic")}</button><button type="button" class="c-delete" title="Delete this comment">${icon("trash-2")}</button>` +
    `<button type="button" class="c-cancel">Cancel</button><button type="button" class="c-add" title="Keep this note for a batch"></button><button type="submit" class="c-send" title="Send this comment (Enter)">Send</button></div>`;
  const field = pop.querySelector("textarea")!;
  const what = pop.querySelector<HTMLElement>(".c-pop-what")!;
  const addBtn = pop.querySelector<HTMLButtonElement>(".c-add")!;
  const deleteBtn = pop.querySelector<HTMLButtonElement>(".c-delete")!;

  const sendBtn = opts.bar.querySelector<HTMLButtonElement>("#comment-send")!;
  const copyBtn = opts.bar.querySelector<HTMLButtonElement>("#comment-copy")!;
  const sendTitle = sendBtn.title, copyTitle = copyBtn.title;
  const clearBtn = opts.bar.querySelector<HTMLButtonElement>("#comment-clear")!;

  const submit = pop.querySelector<HTMLButtonElement>(".c-send")!;
  const mic = bindDictation(pop.querySelector(".c-mic")!, pop.querySelector(".c-status")!, field, updateActions);
  field.oninput = updateActions;

  function updateActions() {
    addBtn.disabled = mic.active || !field.value.trim();
    submit.disabled = !!sending || addBtn.disabled;
    const editingPin = draft !== null && draft.index >= 0;
    sendBtn.disabled = !!sending || editingPin;
    copyBtn.disabled = editingPin;
    const hint = "Save or cancel the current edit first";
    sendBtn.title = editingPin ? hint : sendTitle;
    copyBtn.title = editingPin ? hint : copyTitle;
    placePop();
  }

  // ---------- Geometry ----------

  /** Screen coordinates to canvas coordinates. */
  function toCanvas(c: Corners): Rect {
    const cam = opts.camera();
    const v = viewport.getBoundingClientRect();
    const x = (Math.min(c.x0, c.x1) - v.left - cam.x) / cam.z;
    const y = (Math.min(c.y0, c.y1) - v.top - cam.y) / cam.z;
    return { x, y, w: Math.abs(c.x1 - c.x0) / cam.z, h: Math.abs(c.y1 - c.y0) / cam.z };
  }

  /** Canvas coordinates to a place inside the viewport. */
  function place(el: HTMLElement, r: Rect) {
    const cam = opts.camera();
    el.style.transform = `translate(${r.x * cam.z + cam.x}px,${r.y * cam.z + cam.y}px)`;
    el.style.width = r.w * cam.z + "px";
    el.style.height = r.h * cam.z + "px";
  }

  const topOf = (el: Element | null) => el?.closest<HTMLElement>(".pn-top") ?? null;
  const cornersOf = (r: DOMRect): Corners => ({ x0: r.left, y0: r.top, x1: r.right, y1: r.bottom });

  /**
   * The layers a drawn rectangle is about: on the screen it covers most, the outermost
   * layers that lie fully inside it. A rectangle too small to hold a whole layer means
   * the layer under its middle.
   */
  function layersIn(c: Corners): { top: string; ids: string[] } | null {
    const left = Math.min(c.x0, c.x1), right = Math.max(c.x0, c.x1), up = Math.min(c.y0, c.y1), down = Math.max(c.y0, c.y1);
    let best: HTMLElement | null = null;
    let bestArea = 0;
    for (const wrap of world.querySelectorAll<HTMLElement>(".pn-top")) {
      const r = wrap.firstElementChild?.getBoundingClientRect();
      if (!r) continue;
      const area = Math.max(0, Math.min(right, r.right) - Math.max(left, r.left)) * Math.max(0, Math.min(down, r.bottom) - Math.max(up, r.top));
      if (area > bestArea) {
        best = wrap;
        bestArea = area;
      }
    }
    const root = best?.firstElementChild as HTMLElement | null | undefined;
    if (!best || !root) return null;
    const ids: string[] = [];
    const visit = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      if (r.left >= left - 1 && r.right <= right + 1 && r.top >= up - 1 && r.bottom <= down + 1) {
        if (el.dataset.id) ids.push(el.dataset.id);
        return;
      }
      for (const child of el.children) if (child instanceof HTMLElement && child.dataset.id) visit(child);
    };
    visit(root);
    if (!ids.length) {
      const under = opts.hitTest((left + right) / 2, (up + down) / 2);
      ids.push(under && topOf(world.querySelector(`[data-id="${CSS.escape(under)}"]`)) === best ? under : best.dataset.top!);
    }
    return { top: best.dataset.top!, ids: ids.slice(0, MAX_COMMENT_IDS) };
  }

  // ---------- Drawing ----------

  function persist() {
    opts.save(JSON.stringify(list));
  }

  function showNote(text: string, bad = false) {
    opts.note.textContent = text;
    opts.note.classList.toggle("bad", bad);
    opts.note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = window.setTimeout(() => (opts.note.hidden = true), bad ? 8000 : 3000);
  }

  const names = (ids: string[]) =>
    ids.map((id) => world.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.dataset.name ?? id);

  /** What is drawn now, and where on the canvas each piece belongs. */
  let placed: [HTMLElement, Rect][] = [];
  let drawnPage = "";

  /** The camera moved: put every piece back in its place. Nothing is rebuilt. */
  function reposition() {
    if (opts.pageId() !== drawnPage) {
      closeDraft(true);
      return render();
    }
    for (const [el, rect] of placed) place(el, rect);
    placePop();
  }

  function render() {
    // Taking the note box out of the page and putting it back drops the cursor.
    const typing = document.activeElement === field;
    layer.textContent = "";
    placed = [];
    const page = (drawnPage = opts.pageId());
    list.forEach((c, i) => {
      if (c.page !== page || draft?.index === i) return;
      const area = document.createElement("div");
      area.className = "c-area";
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "c-pin";
      pin.dataset.ui = "";
      pin.textContent = String(i + 1);
      pin.title = c.text;
      pin.onclick = () => open({ ...c }, i);
      area.appendChild(pin);
      layer.appendChild(area);
      placed.push([area, c.rect]);
    });
    if (draft) {
      layer.append(draftBox, pop);
      placed.push([draftBox, draft.item.rect]);
    }
    for (const [el, rect] of placed) place(el, rect);
    placePop();
    if (typing && draft) field.focus();
    const n = list.length;
    opts.bar.hidden = !n;
    updateActions();
    sendBtn.lastElementChild!.textContent = sending ? "Sending…" : `Send ${n} comment${n === 1 ? "" : "s"}`;
  }

  /** Put the note box under the marked area, and keep it inside the viewport. */
  function placePop() {
    if (!draft) return;
    const cam = opts.camera();
    const r = draft.item.rect;
    const x = r.x * cam.z + cam.x, y = (r.y + r.h) * cam.z + cam.y + 8;
    const maxX = viewport.clientWidth - pop.offsetWidth - 8, maxY = viewport.clientHeight - pop.offsetHeight - 48;
    pop.style.transform = `translate(${Math.max(8, Math.min(x, maxX))}px,${Math.max(8, Math.min(y, maxY))}px)`;
  }

  function open(item: Pinned, index: number) {
    closeDraft(true);
    if (draft) return;
    draft = { item, index };
    field.value = item.text;
    const layers = names(item.ids);
    what.textContent = layers.length > 2 ? `${layers.length} layers` : layers.join(", ");
    what.title = layers.join(", ");
    addBtn.textContent = index < 0 ? "Add" : "Save";
    deleteBtn.hidden = index < 0;
    render();
    field.focus();
  }

  /** Close the note box. With `keep`, a note that has text is saved first. */
  function closeDraft(keep: boolean): Pinned | undefined {
    if (!draft) return;
    mic.cancel();
    const text = field.value.trim();
    let saved: Pinned | undefined;
    if (keep && text) {
      const item = { ...draft.item, text };
      if (draft.index >= 0) list[draft.index] = item;
      else if (list.length < MAX_COMMENTS) list.push(item);
      else {
        showNote("Send the queued comments first.", true);
        return;
      }
      saved = item;
      persist();
    }
    draft = null;
    render();
    return saved;
  }

  function start(target: { top: string; ids: string[] } | null, rect: Rect) {
    if (!target) return closeDraft(true);
    open({ page: opts.pageId(), top: target.top, ids: target.ids, text: "", rect }, -1);
  }

  addBtn.onclick = () => closeDraft(true);
  pop.onsubmit = (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    const item = closeDraft(true);
    if (item) send([item]);
  };
  field.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      pop.requestSubmit();
    } else if (e.key === "Escape") closeDraft(false);
  };
  pop.querySelector<HTMLButtonElement>(".c-cancel")!.onclick = () => closeDraft(false);
  deleteBtn.onclick = () => {
    if (draft && draft.index >= 0) list.splice(draft.index, 1);
    persist();
    closeDraft(false);
  };

  const plain = (items: Pinned[]) => items.map(({ page, top, ids, text }) => ({ page, top, ids, text }));

  function send(items: Pinned[]) {
    if (!items.length || sending) return;
    const batch = crypto.randomUUID();
    if (!opts.send(plain(items), batch)) return showNote("Not connected. Your comments are saved.", true);
    sending = { batch, items };
    sendTimer = window.setTimeout(() => result({ batch, ok: false, error: "Delivery unknown. Check the chat before retrying." }), 40_000);
    render();
  }

  // The toolbar acts only on the numbered pins, never on a new draft.
  sendBtn.onclick = () => send([...list]);
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(opts.format(plain(list)));
      showNote("Copied. Paste it in your agent's chat.");
    } catch {
      showNote("The browser did not allow copying.", true);
    }
  };
  clearBtn.onclick = () => {
    list = [];
    persist();
    closeDraft(false);
    render();
  };

  /** The server's answer to a send. */
  function result(msg: { batch: string; ok: boolean; error?: string }) {
    if (!sending || sending.batch !== msg.batch) return;
    const { items } = sending;
    sending = null;
    clearTimeout(sendTimer);
    if (msg.ok) {
      // Editing a pin replaces its object. Only remove the versions actually sent.
      const n = items.length;
      const editing = draft && list[draft.index];
      list = list.filter((item) => !items.includes(item));
      if (draft && editing) {
        draft.index = list.indexOf(editing);
        if (draft.index < 0) {
          deleteBtn.hidden = true;
          addBtn.textContent = "Add";
        }
      }
      persist();
      showNote(`Sent ${n} comment${n === 1 ? "" : "s"} to the agent's chat.`);
    } else showNote(msg.error ?? "The comments were not sent.", true);
    render();
  }

  function set(value: boolean) {
    if (on === value) return;
    on = value;
    if (!on) closeDraft(true);
    viewport.classList.toggle("commenting", on);
    opts.button.setAttribute("aria-pressed", String(on));
    opts.onToggle(on);
  }
  opts.button.onclick = () => set(!on);

  return {
    get on() {
      return on;
    },
    set,
    /** Read the comments kept from an earlier visit. Call once the project is known. */
    load() {
      try {
        const saved = JSON.parse(opts.load() ?? "[]") as Pinned[];
        list = Array.isArray(saved) ? saved.filter((c) => c && typeof c.text === "string" && Array.isArray(c.ids) && c.rect).slice(0, MAX_COMMENTS) : [];
      } catch {
        list = [];
      }
      render();
    },
    /** The camera moved, or another page is open. */
    update: reposition,
    /** A click on the canvas: comment on the layer under it. */
    click(x: number, y: number) {
      const id = opts.hitTest(x, y);
      const el = id ? world.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`) : null;
      const top = topOf(el)?.dataset.top;
      if (!id || !el || !top) return closeDraft(true);
      start({ top, ids: [id] }, toCanvas(cornersOf(el.getBoundingClientRect())));
    },
    /** A rectangle being drawn. When `done`, comment on the layers inside it. */
    marquee(c: Corners, done: boolean) {
      if (!done) {
        closeDraft(true);
        if (!draftBox.isConnected) layer.appendChild(draftBox);
        place(draftBox, toCanvas(c));
        return;
      }
      draftBox.remove();
      start(layersIn(c), toCanvas(c));
    },
    result,
  };
}
