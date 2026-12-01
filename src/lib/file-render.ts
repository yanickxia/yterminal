// Rendering helpers for the built-in file viewer: Markdown → sanitized HTML,
// and source text → syntax-highlighted HTML. Kept out of the component so the
// transforms can be unit-tested and the (heavyish) libraries are imported in
// one place.

import { marked } from "marked";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import gradle from "highlight.js/lib/languages/gradle";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import less from "highlight.js/lib/languages/less";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import DOMPurify, { type Config } from "dompurify";

// Only the languages VIEW_EXT_LANGUAGE can name (toml is an ini alias): the
// full highlight.js bundle carries ~190 grammars, most of the viewer chunk.
const LANGUAGES = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, gradle, ini, java,
  javascript, json, kotlin, less, makefile, markdown, php, python, ruby, rust,
  scss, sql, swift, typescript, xml, yaml,
};
for (const [name, language] of Object.entries(LANGUAGES)) {
  hljs.registerLanguage(name, language);
}

/**
 * Render Markdown to sanitized HTML. We sanitize because the source is an
 * arbitrary on-disk file the user clicked — it must never be able to run
 * script or inject active content into our WebView.
 */
export function renderMarkdown(src: string): string {
  const raw = marked.parse(src, { async: false, gfm: true }) as string;
  return DOMPurify.sanitize(raw);
}

// Model output can be steered by whatever terminal text was attached to the
// prompt, so rendering it must not fetch anything: an image source or CSS
// url() would hand that text to a third party without a single click.
const MODEL_OUTPUT: Config = {
  FORBID_TAGS: [
    "img", "picture", "source", "video", "audio", "track", "style", "svg",
    "math", "form", "input", "button", "textarea", "select",
  ],
  FORBID_ATTR: ["style", "srcset", "background", "poster"],
};

/** Render an AI reply: Markdown with no element that loads a resource. */
export function renderModelMarkdown(src: string): string {
  const raw = marked.parse(src, { async: false, gfm: true }) as string;
  return DOMPurify.sanitize(raw, MODEL_OUTPUT);
}

/**
 * Highlight source text for the given highlight.js language, returning HTML for
 * the inner <code>. Falls back to auto-detection for an unknown language and to
 * escaped plain text if highlighting throws. The output is escaped/structural
 * HTML from hljs (no raw passthrough), so it's safe to inject.
 */
export function highlightCode(src: string, language: string): string {
  try {
    if (language && language !== "plaintext" && hljs.getLanguage(language)) {
      return hljs.highlight(src, { language }).value;
    }
    if (language === "plaintext") return escapeHtml(src);
    return hljs.highlightAuto(src).value;
  } catch {
    return escapeHtml(src);
  }
}

/** Minimal HTML escape for the plain-text fallback path. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
