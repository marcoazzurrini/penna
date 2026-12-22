import { KEYFRAME_STOP, KEYFRAMES_NAME } from "../shared/schema.ts";
import { cssValue, kebab, styleToCss, variablesToCss } from "../shared/style.ts";
import { expandRef, type NodeLookup } from "../shared/tree.ts";
import type { NodePatch, Keyframes, PennaDoc, PennaNode } from "../shared/types.ts";

export interface RenderCtx {
  doc: PennaDoc;
  index: NodeLookup;
  instances?: Map<PennaNode, HTMLElement | null>;
}

const MAX_REF_DEPTH = 12;

export function assetUrl(src: string): string {
  if (/^(https?:|data:|blob:|\/)/.test(src)) return src;
  return "/files/" + src.replace(/^\.?\//, "");
}

/** Build the DOM for one node. Returns null for hidden nodes. */
export function renderNode(node: PennaNode, ctx: RenderCtx, depth = 0): HTMLElement | null {
  if (node.hidden) return null;
  if (node.type === "ref") {
    const record = (el: HTMLElement | null) => {
      if (!depth) ctx.instances?.set(node, el);
      return el;
    };
    const expanded = depth < MAX_REF_DEPTH ? expandRef(node, ctx.index) : undefined;
    if (!expanded) return record(missing(node));
    if (expanded.hidden) return record(null);
    const el = renderNode(expanded, ctx, depth + 1);
    if (el) {
      el.dataset.ref = node.ref;
      // An instance has its own name, so keep the component's for triggers that target it.
      const component = ctx.index.get(node.ref ?? "")?.node.name;
      if (component) el.dataset.refName = component;
    }
    return record(el);
  }

  let el: HTMLElement;
  switch (node.type) {
    case "text":
      el = document.createElement("div");
      el.className = "pn-text";
      if (node.spans) {
        for (const run of node.spans) {
          const span = document.createElement("span");
          span.textContent = run.text;
          if (run.class) span.className = run.class;
          if (run.style) span.style.cssText = styleToCss(run.style);
          el.appendChild(span);
        }
      } else el.textContent = node.text ?? "";
      break;
    case "image": {
      const img = document.createElement("img");
      img.className = "pn-image";
      img.draggable = false;
      if (node.src) img.src = assetUrl(node.src);
      img.alt = node.name ?? "";
      el = img;
      break;
    }
    case "icon":
      el = document.createElement("span");
      el.className = "pn-icon";
      break;
    case "svg":
      el = document.createElement("div");
      el.className = "pn-svg";
      {
        const svg = safeSvg(node.svg ?? "");
        if (svg) el.appendChild(svg);
      }
      break;
    default:
      el = document.createElement("div");
      el.className = "pn-frame";
      if (node.children) {
        for (const child of node.children) {
          const c = renderNode(child, ctx, depth);
          if (c) el.appendChild(c);
        }
      }
  }

  el.dataset.id = node.id;
  if (node.name) el.dataset.name = node.name;
  if (node.state) el.dataset.state = node.state;
  if (node.on) el.dataset.on = JSON.stringify(node.on);
  if (node.class) el.className += " " + node.class;
  let css = styleToCss(node.style);
  if (node.theme && ctx.doc.themes?.[node.theme]) css = variablesToCss(ctx.doc.themes[node.theme]) + css;
  if (node.type === "icon") css = `--pn-icon:url("/icon/${encodeURIComponent(node.icon ?? "")}.svg");` + css;
  if (css) el.style.cssText = css;
  return el;
}

// Design files can come from anyone (a pull request, a download), and the viewer runs on
// localhost. Never let their SVG run script: parse it as XML and keep only inert content.
// A <style> inside inline SVG applies to the whole page, so it could restyle the viewer.
const UNSAFE_TAGS = new Set(["script", "style", "foreignobject", "iframe", "object", "embed", "handler", "listener"]);
const ANIMATION_TAGS = new Set(["animate", "set", "animatemotion", "animatetransform"]);
const LINK_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"]);

function safeUrl(value: string): boolean {
  const v = value.replace(/[\u0000-\u0020]/g, "").toLowerCase();
  return v.startsWith("#") || v.startsWith("https:") || v.startsWith("http:") || v.startsWith("data:image/") && !v.startsWith("data:image/svg");
}

export function safeSvg(markup: string): SVGSVGElement | null {
  const parsed = new DOMParser().parseFromString(markup, "image/svg+xml");
  const root = parsed.documentElement;
  if (root.localName !== "svg" || parsed.getElementsByTagName("parsererror").length) return null;
  for (const el of [root, ...root.querySelectorAll("*")]) {
    const tag = el.localName.toLowerCase();
    if (UNSAFE_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (ANIMATION_TAGS.has(tag) && /href|^on/i.test(el.getAttribute("attributeName") ?? "")) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || (LINK_ATTRS.has(name) && !safeUrl(attr.value))) el.removeAttribute(attr.name);
    }
  }
  return document.importNode(root, true) as unknown as SVGSVGElement;
}

function missing(node: PennaNode): HTMLElement {
  const el = document.createElement("div");
  el.className = "pn-missing";
  el.dataset.id = node.id;
  el.textContent = `Missing component ${node.ref ?? ""}`;
  return el;
}

// Unchanged top-level nodes keep their objects between updates, so each is searched once.
const familiesIn = new WeakMap<PennaNode, string[]>();

function addFamily(found: Set<string>, value: unknown) {
  if (typeof value !== "string") return;
  const first = value.split(",")[0].trim().replace(/^["']|["']$/g, "");
  if (first && !first.startsWith("var(") && !GENERIC.has(first.toLowerCase())) found.add(first);
}

function nodeFamilies(top: PennaNode): string[] {
  let cached = familiesIn.get(top);
  if (!cached) {
    const found = new Set<string>();
    const visit = (n: PennaNode | NodePatch) => {
      addFamily(found, n.style?.fontFamily);
      n.spans?.forEach((s) => addFamily(found, s.style?.fontFamily));
      for (const m of n.class?.matchAll(/font-\['?([^\]']+)'?\]/g) ?? []) addFamily(found, m[1].replace(/_/g, " "));
      if (n.overrides) for (const k in n.overrides) visit(n.overrides[k]);
      n.children?.forEach(visit);
    };
    visit(top);
    familiesIn.set(top, (cached = [...found]));
  }
  return cached;
}

/** Font families used anywhere in the document, for loading from Google Fonts. */
export function fontFamilies(doc: PennaDoc): string[] {
  const found = new Set<string>();
  for (const p of doc.pages) for (const n of p.children) for (const f of nodeFamilies(n)) found.add(f);
  const fromVariable = (v: unknown) => {
    if (typeof v === "string" && /^\s*["']?[A-Z]/.test(v) && !v.includes("(")) addFamily(found, v);
  };
  Object.values(doc.variables ?? {}).forEach(fromVariable);
  for (const t of Object.values(doc.themes ?? {})) Object.values(t).forEach(fromVariable);
  return [...found].sort();
}

const GENERIC = new Set([
  "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif",
  "ui-serif", "ui-monospace", "ui-rounded", "inherit", "initial", "unset", "-apple-system",
  "blinkmacsystemfont", "helvetica", "helvetica neue", "arial", "georgia", "times new roman",
  "menlo", "monaco", "sf pro", "sf pro display", "sf pro text", "sf mono", "courier new",
]);

let keyframesSheet: CSSStyleSheet | null = null;
let keyframesKey = "null";

/**
 * Apply the project's `@keyframes`. Design files can come from anyone, so the rules are
 * built through the CSS object model: a name or value can never close the rule and start
 * another one. The sheet comes after Tailwind's, so a project rule wins over a built-in
 * one with the same name.
 */
export function setKeyframes(keyframes: Keyframes | undefined) {
  const key = JSON.stringify(keyframes ?? null);
  if (key === keyframesKey) return;
  keyframesKey = key;
  if (!keyframesSheet) {
    keyframesSheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, keyframesSheet];
  }
  const sheet = keyframesSheet;
  while (sheet.cssRules.length) sheet.deleteRule(0);
  for (const name in keyframes) {
    if (!KEYFRAMES_NAME.test(name)) continue;
    const rule = sheet.cssRules[sheet.insertRule(`@keyframes ${name} {}`, sheet.cssRules.length)] as CSSKeyframesRule;
    for (const stop in keyframes[name]) {
      if (!KEYFRAME_STOP.test(stop)) continue;
      rule.appendRule(`${stop} {}`);
      const frame = rule.cssRules[rule.cssRules.length - 1] as CSSKeyframeRule | undefined;
      const style = keyframes[name][stop];
      if (frame) for (const k in style) frame.style.setProperty(kebab(k), cssValue(k, style[k]));
    }
  }
}

let tailwindCss = "";

/**
 * Apply the Tailwind stylesheet compiled by the server. Replacing a whole stylesheet
 * makes the browser restyle every element, so insert only the rules that are new and
 * replace only the rules that changed. If the sheets cannot be matched up, replace it all.
 */
export function setTailwindCss(css: string) {
  if (css === tailwindCss) return;
  const el = document.getElementById("tailwind") as HTMLStyleElement;
  const live = el.sheet;
  if (live && tailwindCss) {
    const next = new CSSStyleSheet();
    next.replaceSync(css);
    if (!mergeRules(live, next)) el.textContent = css;
  } else el.textContent = css;
  tailwindCss = css;
}

type RuleList = { cssRules: CSSRuleList; insertRule(rule: string, index: number): number; deleteRule(index: number): void };

// Compared by constructor name, because older browsers lack some of these classes.
const GROUPS = new Set(["CSSLayerBlockRule", "CSSMediaRule", "CSSSupportsRule", "CSSContainerRule"]);

function isGroup(r: CSSRule): r is CSSGroupingRule {
  return GROUPS.has(r.constructor.name);
}

/** Rules with the same key are versions of each other. */
function ruleKey(r: CSSRule): string {
  const kind = r.constructor.name;
  const x = r as CSSRule & { selectorText?: string; name?: string; conditionText?: string };
  if (kind === "CSSStyleRule") return "s " + x.selectorText;
  if (kind === "CSSLayerBlockRule" || kind === "CSSPropertyRule") return kind + " " + x.name;
  if (x.conditionText !== undefined) return kind + " " + x.conditionText;
  return r.cssText;
}

/** Edit `live` in place until it matches `next`. Returns false if it could not. */
function mergeRules(live: RuleList, next: { cssRules: CSSRuleList }): boolean {
  const a = live.cssRules, b = next.cssRules;
  let i = 0;
  for (let j = 0; j < b.length; j++) {
    const want = b[j], have = a[i];
    if (have && have.cssText === want.cssText) {
      i++;
    } else if (have && ruleKey(have) === ruleKey(want)) {
      if (isGroup(have) && isGroup(want)) {
        if (!mergeRules(have, want)) return false;
      } else {
        live.deleteRule(i);
        live.insertRule(want.cssText, i);
      }
      i++;
    } else {
      live.insertRule(want.cssText, i++);
    }
  }
  // Rules left over in `live` were removed or reordered, which this does not handle.
  return i === a.length;
}

let fontLink: HTMLLinkElement | null = null;
let fontKey = "";

/** Load the given families. Resolves once the stylesheet is in. */
export function loadFonts(families: string[]): Promise<void> {
  const key = families.join("|");
  if (key === fontKey) return Promise.resolve();
  fontKey = key;
  if (!families.length) return Promise.resolve();
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/fonts.css?f=" + encodeURIComponent(key);
  const done = new Promise<void>((resolve) => {
    link.onload = () => resolve();
    link.onerror = () => resolve();
  });
  document.head.appendChild(link);
  const old = fontLink;
  fontLink = link;
  void done.then(() => old?.remove());
  return done;
}
