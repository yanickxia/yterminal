import type { Terminal } from "@xterm/xterm";
import {
  harvestColumnMap,
  offsetToColumn,
  offsetToColumnExclusive,
  type ColumnMap,
} from "./terminal-cell-columns";

// Pure URL detection across wrapped terminal rows. The stock
// @xterm/addon-web-links only stitches a URL back together when the buffer rows
// are *soft* wrapped (`line.isWrapped === true`, i.e. xterm reflowed a long
// logical line to fit the width). But a CLI program that prints a long URL and
// hard-wraps it itself — emitting its own newline once the text reaches the
// terminal width — leaves the continuation row with `isWrapped === false`. The
// stock addon then linkifies only the first row's fragment, so a long MR/PR URL
// becomes unclickable past the first line.
//
// This module reconstructs URLs across BOTH cases: it joins a continuation row
// when the row is soft-wrapped OR when the previous row physically fills the
// terminal width (the hard-wrap signal). Pure string/offset math — no IO, no
// xterm dependency — so the wrapping rules are fully unit-testable. The caller
// (terminal-manager) feeds it buffer rows and maps the returned coordinates to
// xterm link ranges.

/** xterm WebLinksAddon's URL matcher (verbatim), matched case-insensitively. */
const URL_REGEX =
  /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/g;

/** A single buffer row as far as URL detection cares. */
export interface UrlRow {
  /** Row text, trailing whitespace already trimmed (xterm translateToString(true)). */
  text: string;
  /** xterm soft-wrap flag: this row is a reflow continuation of the previous. */
  isWrapped: boolean;
}

/** A URL found in the buffer, with a possibly multi-row character range.
 *  Coordinates are 0-based; `endCol` is exclusive; `endRow` inclusive. Rows are
 *  indices into the `rows` array passed to {@link computeUrlLinks}. */
export interface UrlLink {
  url: string;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

/**
 * Validate that a regex hit is a real URL the browser would accept, and that
 * the matched text starts with the canonical `scheme://[user@]host` prefix.
 * Mirrors the guard inside @xterm/addon-web-links so we don't linkify things
 * like `https://` alone or malformed authority sections.
 */
export function isValidUrl(candidate: string): boolean {
  try {
    const u = new URL(candidate);
    const prefix = u.username
      ? `${u.protocol}//${u.username}@${u.host}`
      : `${u.protocol}//${u.host}`;
    return candidate.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase());
  } catch {
    return false;
  }
}

/**
 * Is `curRow` a continuation of the row directly above it? True when xterm
 * soft-wrapped it, OR when the previous row physically fills the terminal width
 * (`prevText.length >= cols`) — the signal that a program hard-wrapped its own
 * output at the right edge with no intervening space.
 */
export function isContinuation(
  prevText: string,
  curIsWrapped: boolean,
  cols: number
): boolean {
  return curIsWrapped || (cols > 0 && prevText.length >= cols);
}

/**
 * Find every URL in a contiguous slice of buffer rows, reconstructing URLs that
 * span multiple rows (soft- or hard-wrapped). Returns links with slice-relative
 * row indices and **string-character offsets** for the columns. The caller
 * (terminal-manager) converts those offsets to real terminal columns per row
 * via a cell-width map, because a wide (CJK) char is one string char but two
 * columns — see terminal-cell-columns.ts.
 */
export function computeUrlLinks(rows: UrlRow[], cols: number): UrlLink[] {
  const links: UrlLink[] = [];
  let i = 0;
  while (i < rows.length) {
    // Grow a group of physically-joined rows starting at `i`.
    const groupStart = i;
    let group = rows[i].text;
    // per-row start offset within the joined `group` string
    const offsets: number[] = [0];
    let j = i + 1;
    while (
      j < rows.length &&
      isContinuation(rows[j - 1].text, rows[j].isWrapped, cols)
    ) {
      offsets.push(group.length);
      group += rows[j].text;
      j++;
    }
    // Scan the joined group for URLs and map offsets back to (row, col).
    URL_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_REGEX.exec(group))) {
      const url = m[0];
      if (!isValidUrl(url)) continue;
      const startIdx = m.index;
      const endIdx = m.index + url.length - 1; // inclusive last char
      const start = mapOffset(offsets, startIdx);
      const end = mapOffset(offsets, endIdx);
      links.push({
        url,
        startRow: groupStart + start.row,
        startCol: start.col,
        endRow: groupStart + end.row,
        endCol: end.col + 1, // exclusive
      });
    }
    i = j;
  }
  return links;
}

/**
 * Return the URL range containing a row/column position, or null when the
 * position is outside every link. Coordinates use the same convention as
 * {@link UrlLink}: rows and columns are 0-based and endCol is exclusive.
 *
 * This is deliberately independent of terminal cell widths. Callers that
 * work with xterm cells must convert link offsets to terminal columns first.
 */
export function urlLinkAtPosition(
  links: readonly UrlLink[],
  row: number,
  col: number
): UrlLink | null {
  for (const link of links) {
    if (row < link.startRow || row > link.endRow) continue;
    if (link.startRow === link.endRow) {
      if (col >= link.startCol && col < link.endCol) return link;
      continue;
    }
    if (row === link.startRow) {
      if (col >= link.startCol) return link;
      continue;
    }
    if (row === link.endRow) {
      if (col < link.endCol) return link;
      continue;
    }
    return link;
  }
  return null;
}

/** Map a character offset within a joined group to its {row, col}. */
function mapOffset(
  offsets: number[],
  idx: number
): { row: number; col: number } {
  let row = 0;
  for (let r = offsets.length - 1; r >= 0; r--) {
    if (idx >= offsets[r]) {
      row = r;
      break;
    }
  }
  return { row, col: idx - offsets[row] };
}

// Bridge xterm's per-line `provideLinks(lineNumber)` to the pure, multi-row
// `computeUrlLinks`. xterm asks about one buffer line at a time (1-based); to
// stitch a hard-wrapped URL we walk UP to the first row of the physical group
// containing `lineNumber`, then DOWN over its continuation rows, feed the slice
// to `computeUrlLinks`, and keep only the links that actually cover the queried
// line (so the same link isn't reported once per row it spans). Row indices in
// the returned links are absolute buffer rows (0-based).
//
// `computeUrlLinks` reasons in string offsets (it only sees the collapsed row
// text); we convert those to terminal columns per row via `harvestColumnMap`,
// because a wide (CJK) char is 1 string char but 2 columns. A multi-row URL
// maps its start through the first row's map and its end through the last row's.
/**
 * Rows scanned on each side of the hovered row. Every row that fills the width
 * counts as a continuation, so a scrollback of full-width output (a minified
 * file, a progress log) would otherwise make each mousemove walk all of it.
 * 32 rows at 80 columns is still ~2.5k characters of URL in each direction.
 */
export const MAX_LINK_GROUP_ROWS = 32;

export function computeTerminalUrlLinks(
  term: Terminal,
  lineNumber: number
): UrlLink[] {
  const buf = term.buffer.active;
  const cols = term.cols;
  const queried = lineNumber - 1; // 0-based absolute buffer row
  const length = buf.length;
  if (!Number.isInteger(queried) || queried < 0 || queried >= length) return [];

  // Walk up to the physical group start: while THIS row is a continuation of
  // the row above it (soft-wrapped, or the row above fills the width).
  let first = queried;
  while (first > 0 && queried - first < MAX_LINK_GROUP_ROWS) {
    const prev = buf.getLine(first - 1);
    const cur = buf.getLine(first);
    if (!prev || !cur) break;
    if (!isContinuation(prev.translateToString(true), cur.isWrapped, cols)) {
      break;
    }
    first--;
  }

  // Collect the group's rows from `first` downward, keeping each row's
  // offset↔column map alongside its text (indices align with `rows`).
  const rows: UrlRow[] = [];
  const maps: ColumnMap[] = [];
  let r = first;
  const firstLine = buf.getLine(r);
  if (!firstLine) return [];
  rows.push({ text: firstLine.translateToString(true), isWrapped: false });
  maps.push(harvestColumnMap(firstLine));
  r++;
  // xterm 5.5's getLine() does not check bounds: its circular storage wraps
  // back to row 0. A full TUI screen (including explicitly painted spaces)
  // can then continue forever inside the synchronous mousemove handler.
  const last = Math.min(length - 1, queried + MAX_LINK_GROUP_ROWS);
  for (; r <= last; r++) {
    const cur = buf.getLine(r);
    if (!cur) break;
    const prevText = rows[rows.length - 1].text;
    if (!isContinuation(prevText, cur.isWrapped, cols)) break;
    rows.push({ text: cur.translateToString(true), isWrapped: cur.isWrapped });
    maps.push(harvestColumnMap(cur));
  }

  // Convert string offsets → columns (per row), then map slice-relative rows
  // back to absolute buffer rows, keeping only links that touch the queried row
  // (xterm calls us again for other rows).
  const links = computeUrlLinks(rows, cols).map((l) => ({
    ...l,
    startCol: offsetToColumn(maps[l.startRow], l.startCol),
    endCol: offsetToColumnExclusive(maps[l.endRow], l.endCol),
    startRow: l.startRow + first,
    endRow: l.endRow + first,
  }));
  return links.filter((l) => l.startRow <= queried && queried <= l.endRow);
}
