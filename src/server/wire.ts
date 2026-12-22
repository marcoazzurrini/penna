import crypto from "node:crypto";
import type { PennaDoc, PennaNode } from "../shared/types.ts";
import type { DocMessage } from "../shared/wire.ts";
import { classesIn, type Tailwind } from "./tailwind.ts";

interface PageState {
  /** Hash of each top-level node's JSON, by id. */
  hashes: Map<string, string>;
  classes: Set<string>;
}

const hash = (node: PennaNode) => crypto.createHash("sha1").update(JSON.stringify(node)).digest("base64url").slice(0, 16);

/**
 * Builds the document messages for viewers. Every viewer receives every update, so one
 * shared record of what was last sent lets updates carry only the top-level nodes that
 * changed. Only pages whose files changed are hashed again.
 */
export class Wire {
  private screens = new WeakMap<PennaNode, { hash: string; classes: Set<string> }>();
  private pages = new Map<string, PageState>();
  private tailwind: Tailwind;
  private project: string;
  private branch: () => string | null;
  /** The stylesheet for the current document. */
  css = "";
  private problems: string[] = [];

  /** `branch` returns the checked-out git branch, read each time a message is built. */
  constructor(project: string, tailwind: Tailwind, branch: () => string | null = () => null) {
    this.project = project;
    this.branch = branch;
    this.tailwind = tailwind;
  }

  /**
   * Record a new version of the document and return the diff from the previous one.
   * `files` lists the changed paths in `.penna/`; omit it to compare every page.
   */
  update(doc: PennaDoc, rev: number, files?: Set<string>, problems: string[] = []): DocMessage {
    const nodes: DocMessage["nodes"] = [];
    const next = new Map<string, PageState>();
    for (const p of doc.pages) {
      const prev = this.pages.get(p.id);
      if (prev && files && !files.has(`pages/${p.id}.json`)) {
        next.set(p.id, prev);
        continue;
      }
      const state: PageState = { hashes: new Map(), classes: new Set() };
      for (const n of p.children) {
        let screen = this.screens.get(n);
        if (!screen) {
          screen = { hash: hash(n), classes: classesIn([n]) };
          if (Object.isFrozen(n)) this.screens.set(n, screen);
        }
        for (const cls of screen.classes) state.classes.add(cls);
        const h = screen.hash;
        state.hashes.set(n.id, h);
        if (prev?.hashes.get(n.id) !== h) nodes.push({ page: p.id, hash: h, node: n });
      }
      next.set(p.id, state);
    }
    this.pages = next;
    this.problems = problems;
    const msg = this.message(doc, rev, false, nodes);
    const css = this.build();
    if (css !== this.css) msg.css = this.css = css;
    return msg;
  }

  /**
   * The stylesheet for rendering `doc`, which may hold classes that no saved document
   * has yet: a snippet measures its work before it is committed.
   */
  cssFor(doc: PennaDoc): string {
    const classes = new Set<string>();
    for (const p of doc.pages) classesIn(p.children, classes);
    return this.tailwind.build(classes);
  }

  /** The whole document, for a viewer that just connected. */
  full(doc: PennaDoc, rev: number): DocMessage {
    const nodes = doc.pages.flatMap((p) => p.children.map((n) => ({ page: p.id, hash: this.pages.get(p.id)?.hashes.get(n.id) ?? hash(n), node: n })));
    return { ...this.message(doc, rev, true, nodes), css: this.css };
  }

  private build(): string {
    const all = new Set<string>();
    for (const s of this.pages.values()) for (const c of s.classes) all.add(c);
    return this.tailwind.build(all);
  }

  private message(doc: PennaDoc, rev: number, full: boolean, nodes: DocMessage["nodes"]): DocMessage {
    return {
      t: "doc",
      project: this.project,
      branch: this.branch() ?? undefined,
      rev,
      full,
      variables: doc.variables ?? {},
      themes: doc.themes,
      keyframes: doc.keyframes,
      problems: this.problems.length ? this.problems : undefined,
      pages: doc.pages.map((p) => ({ id: p.id, name: p.name, nodes: p.children.map((n) => n.id) })),
      nodes,
    };
  }
}
