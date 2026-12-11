import type { NodeLookup } from "./tree.ts";
import type { PennaDoc } from "./types.ts";

/** One note the user left in the viewer, about some layers of one screen. */
export interface Comment {
  /** Page the screen is on. */
  page: string;
  /** The screen: a node placed directly on the page. */
  top: string;
  /** The layers the note is about. Inside a component instance an id is `instance/part`. */
  ids: string[];
  text: string;
}

export const MAX_COMMENTS = 50;
export const MAX_COMMENT_IDS = 12;
export const MAX_COMMENT_TEXT = 4000;

/** Keep what is usable of comments that came over the wire. */
export function cleanComments(input: unknown): Comment[] {
  if (!Array.isArray(input)) return [];
  const out: Comment[] = [];
  for (const c of input.slice(0, MAX_COMMENTS) as Partial<Comment>[]) {
    if (!c || typeof c !== "object" || typeof c.text !== "string" || !c.text.trim()) continue;
    const ids = Array.isArray(c.ids) ? c.ids.filter((id) => typeof id === "string" && id).slice(0, MAX_COMMENT_IDS) : [];
    out.push({ page: String(c.page ?? ""), top: String(c.top ?? ""), ids, text: c.text.trim().slice(0, MAX_COMMENT_TEXT) });
  }
  return out;
}

/**
 * The comments as one message for the agent's chat. Layers are written as "name" (id),
 * and the id works as a path in every call of the execute tool.
 */
export function formatComments(doc: PennaDoc, index: NodeLookup, comments: Comment[]): string {
  // Names come from design files, which can come from anyone. Quote them and keep them
  // on one line, so a name cannot pass for part of the message.
  const quote = (name: string) => JSON.stringify(name.replace(/\s+/g, " ").slice(0, 80));
  const label = (id: string) => {
    const node = index.get(id)?.node ?? index.get(id.slice(id.lastIndexOf("/") + 1))?.node;
    return node?.name ? `${quote(node.name)} (${id})` : `(${id})`;
  };
  const lines = [
    `Feedback on the penna design, left in the viewer: ${comments.length} comment${comments.length === 1 ? "" : "s"}.`,
    `Each one names the layers it is about as "name" (id). The id is a path for the execute tool.`,
  ];
  comments.forEach((c, i) => {
    const page = doc.pages.find((p) => p.id === c.page);
    lines.push("", `${i + 1}. Page ${quote(page?.name ?? c.page)}, screen ${label(c.top)}`);
    const layers = c.ids.filter((id) => id !== c.top);
    lines.push(`   Layers: ${layers.length ? layers.map(label).join(", ") : "the whole screen"}`);
    lines.push(`   Comment: ${c.text.split("\n").join("\n   ")}`);
  });
  return lines.join("\n");
}
