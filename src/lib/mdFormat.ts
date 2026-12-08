/**
 * Configurable Markdown formatting, inspired by Obsidian Linter.
 *
 * The **Format note** command runs the rules the user opted into over the open note, as one
 * editor step behind a preview, and never runs on its own. Formatting is explicit only;
 * automatic and vault-wide formatting are deferred.
 *
 * What a rule must never touch is masked out first: YAML frontmatter, fenced and indented code,
 * inline code spans, and HTML comments have their characters replaced one for one by a private
 * use placeholder that no rule matches, so their content survives every rule by construction.
 * Multi-line regions also cover their blank lines, so even the blank-line rule cannot collapse
 * the empty lines inside a code block or comment.
 *
 * Rules work line by line and are idempotent: formatting an already formatted note changes
 * nothing. Each rule must keep every placeholder character, which the unit tests check, so the
 * mask can always be reversed.
 */

import { parseFrontmatter } from './frontmatter';

export type FormatRuleId =
  | 'trailing-whitespace'
  | 'blank-lines'
  | 'heading-space'
  | 'closed-atx'
  | 'list-marker'
  | 'list-marker-space'
  | 'quote-space';

/** The rules, in the fixed order they run. */
export const FORMAT_RULE_IDS: readonly FormatRuleId[] = [
  'trailing-whitespace',
  'blank-lines',
  'heading-space',
  'closed-atx',
  'list-marker',
  'list-marker-space',
  'quote-space',
];

export function isFormatRuleId(value: string): value is FormatRuleId {
  return (FORMAT_RULE_IDS as readonly string[]).includes(value);
}

/** Reads the user's chosen rules from stored JSON, keeping only known ids, in run order. */
export function readFormatRules(raw: unknown): FormatRuleId[] {
  if (!Array.isArray(raw)) return [];
  const chosen = new Set(
    raw.filter((id): id is FormatRuleId => typeof id === 'string' && isFormatRuleId(id))
  );
  return FORMAT_RULE_IDS.filter((id) => chosen.has(id));
}

/** Placeholder for one protected character. Private use, so no rule's pattern matches it. */
const MASK = '\uE000';

interface MaskedLine {
  /** The line with protected characters replaced one for one by `MASK`. */
  text: string;
  /** The characters the mask hid on this line, in order. */
  fill: string[];
  /** True when a multi-line protected region covers the whole line. */
  protectedLine: boolean;
}

const FENCE = /^([ \t]*(?:> ?)*)(`{3,}|~{3,})(.*)$/;
const INDENTED = /^(?: {4}|\t| {1,3}\t)/;
const BLANK = /^[ \t]*$/;

/** Runs the enabled rules over a note and returns the formatted text. */
export function formatNote(text: string, enabled: readonly FormatRuleId[]): string {
  if (enabled.length === 0) return text;
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = maskProtected(normalized);
  const lineRules = FORMAT_RULE_IDS.filter(
    (id): id is Exclude<FormatRuleId, 'blank-lines'> => enabled.includes(id) && id !== 'blank-lines'
  );
  for (const line of lines) {
    if (line.protectedLine) continue;
    for (const rule of lineRules) line.text = LINE_RULES[rule](line.text);
  }
  const result =
    enabled.includes('blank-lines') ? collapseBlankLines(lines, normalized.endsWith('\n')) : lines;
  return result.map(unmaskLine).join('\n');
}

function unmaskLine(line: MaskedLine): string {
  let next = 0;
  let out = '';
  for (const ch of line.text) out += ch === MASK ? (line.fill[next++] ?? '') : ch;
  return out;
}

// Line rules ---------------------------------------------------------------------------

const LINE_RULES: Record<Exclude<FormatRuleId, 'blank-lines'>, (line: string) => string> = {
  'trailing-whitespace'(line) {
    const trailing = /[ \t]+$/.exec(line);
    if (!trailing) return line;
    const ws = trailing[0];
    if (BLANK.test(line)) return '';
    // A hard line break is two or more spaces (not tabs), unless a backslash already makes it.
    const beforeWs = line.slice(0, line.length - ws.length);
    if (/^[ ]{2,}$/.test(ws) && !beforeWs.endsWith('\\')) return `${beforeWs}  `;
    return beforeWs;
  },
  'heading-space'(line) {
    const match = /^([ \t]*#{1,6})([ \t]+)(\S.*)$/.exec(line);
    if (!match) return line;
    // A single space is already right. `#tag` gets no space: it could be an inline tag.
    return match[2].length > 1 || match[2].includes('\t') ? `${match[1]} ${match[3]}` : line;
  },
  'closed-atx'(line) {
    const match = /^([ \t]*#{1,6} \S.*?)([ \t]+#+)[ \t]*$/.exec(line);
    return match ? match[1] : line;
  },
  'list-marker'(line) {
    const match = /^([ \t]*)([*+])([ \t]+)(.*)$/.exec(line);
    if (!match || match[4] === '') return line;
    // `* * *` and friends are thematic breaks, not list items.
    if (/^[-*_ \t]+$/.test(match[4])) return line;
    return `${match[1]}- ${match[4]}`;
  },
  'list-marker-space'(line) {
    const match = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$/.exec(line);
    if (!match) return line;
    if (match[3] === ' ') return line;
    return `${match[1]}${match[2]} ${match[4]}`;
  },
  'quote-space'(line) {
    const match = /^([ \t]*>+)([ \t]*)(\S.*)$/.exec(line);
    if (!match || match[2].length === 1) return line;
    return `${match[1]} ${match[3]}`;
  },
};

/** Collapses each run of unprotected blank lines to one, and drops blank lines at the start. */
function collapseBlankLines(lines: MaskedLine[], endsWithNewline: boolean): MaskedLine[] {
  let i = 0;
  while (i < lines.length && BLANK.test(lines[i].text) && !lines[i].protectedLine) i++;
  const out: MaskedLine[] = [];
  while (i < lines.length) {
    if (!BLANK.test(lines[i].text)) {
      out.push(lines[i++]);
      continue;
    }
    let j = i;
    while (j < lines.length && BLANK.test(lines[j].text)) j++;
    const run = lines.slice(i, j);
    if (run.some((line) => line.protectedLine)) {
      // Blank lines a protected region covers keep the region's shape.
      out.push(...run);
    } else if (endsWithNewline && j === lines.length && run.length > 1) {
      // The empty line a trailing newline implies is not a blank line of its own, so a run
      // that reaches it keeps one blank line and then that newline.
      out.push(run[0], run[run.length - 1]);
    } else {
      out.push(run[0]);
    }
    i = j;
  }
  return out;
}

// Masking ------------------------------------------------------------------------------

/**
 * Replaces every protected character with `MASK`, keeping each line's length and newlines.
 * Protected regions are: frontmatter, fenced code (also inside blockquotes), indented code,
 * inline code spans, and HTML comments.
 */
function maskProtected(text: string): MaskedLine[] {
  const n = text.length;
  const masked = new Uint8Array(n);
  const lineStarts: number[] = [];
  const lineLens: number[] = [];
  for (let i = 0, start = 0; i < n; i++) {
    if (text[i] === '\n') {
      lineStarts.push(start);
      lineLens.push(i - start);
      start = i + 1;
    }
  }
  lineStarts.push(text.lastIndexOf('\n') + 1);
  lineLens.push(n - lineStarts[lineStarts.length - 1]);

  const lineCount = lineStarts.length;
  const lineAt = (index: number) => {
    const s = lineStarts[index];
    return text.slice(s, s + lineLens[index]);
  };
  /** Char ranges a multi-line region covers; lines they span become protected. */
  const ranges: Array<[number, number]> = [];
  let openStart: number | null = null;
  const closeRange = (end: number) => {
    if (openStart !== null) {
      ranges.push([openStart, Math.min(end, n)]);
      openStart = null;
    }
  };

  /** Marks a whole line as part of the open region, masking its characters. */
  const maskWholeLine = (index: number) => {
    const s = lineStarts[index];
    const e = s + lineLens[index];
    if (openStart === null) openStart = s;
    for (let i = s; i < e; i++) masked[i] = 1;
  };
  /** Keeps the region open across a blank line it covers, without characters to mask. */
  const coverBlankLine = (index: number) => {
    if (openStart === null) openStart = lineStarts[index];
  };

  // Use the editor's property parser so opening thematic breaks remain prose.
  let contentStart = 0;
  const frontmatter = parseFrontmatter(text);
  if (frontmatter) {
    while (contentStart < lineCount && lineStarts[contentStart] < frontmatter.end) {
      maskWholeLine(contentStart++);
    }
    closeRange(frontmatter.end);
  }

  // Fences and indented code, line by line, from the content after the frontmatter.
  let fence: { prefix: string; ch: string; len: number } | null = null;
  let inIndented = false;
  let prevLineWasBlock = false;
  for (let li = contentStart; li < lineCount; li++) {
    const line = lineAt(li);
    if (fence === null) {
      const open = FENCE.exec(line);
      if (open) {
        fence = { prefix: open[1], ch: open[2][0], len: open[2].length };
        maskWholeLine(li);
        prevLineWasBlock = true;
        continue;
      }
    } else {
      const candidate = FENCE.exec(line);
      const closes =
        candidate !== null &&
        candidate[1] === fence.prefix &&
        candidate[2][0] === fence.ch &&
        candidate[2].length >= fence.len &&
        candidate[3].trim() === '';
      maskWholeLine(li);
      if (closes) fence = null;
      continue;
    }
    if (BLANK.test(line)) {
      if (inIndented) {
        // The blank belongs to the code block only while indented lines keep coming.
        let k = li + 1;
        while (k < lineCount && BLANK.test(lineAt(k))) k++;
        if (k < lineCount && INDENTED.test(lineAt(k))) coverBlankLine(li);
        else closeRange(lineStarts[li]);
      } else {
        closeRange(lineStarts[li]);
      }
      prevLineWasBlock = false;
      continue;
    }
    if (inIndented && INDENTED.test(line)) {
      maskWholeLine(li);
      prevLineWasBlock = true;
      continue;
    }
    // An indented code block starts after a blank line or after another block, never inside
    // a paragraph, which CommonMark keeps as the paragraph's continuation text.
    if (INDENTED.test(line) && (li === contentStart || prevLineWasBlock || BLANK.test(lineAt(li - 1)))) {
      inIndented = true;
      maskWholeLine(li);
      prevLineWasBlock = true;
      continue;
    }
    inIndented = false;
    prevLineWasBlock = false;
    closeRange(lineStarts[li]);
  }
  closeRange(n);

  // HTML comments, which may span lines.
  let i = 0;
  while (i < n) {
    if (masked[i]) {
      i++;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end === -1 ? n : end + 3;
      for (let k = i; k < stop; k++) masked[k] = 1;
      if (text.includes('\n', i) && text.slice(i, stop).includes('\n')) ranges.push([i, stop]);
      i = stop;
      continue;
    }
    i++;
  }

  // Inline code spans: a backtick run closes at the next unescaped run of the same length.
  interface Run {
    start: number;
    len: number;
    escaped: boolean;
    used: boolean;
  }
  const runs: Run[] = [];
  for (let j = 0; j < n; ) {
    if (masked[j] || text[j] !== '`') {
      j++;
      continue;
    }
    let len = 0;
    while (j + len < n && text[j + len] === '`' && !masked[j + len]) len++;
    let slashes = 0;
    for (let k = j - 1; k >= 0 && text[k] === '\\'; k--) slashes++;
    runs.push({ start: j, len, escaped: slashes % 2 === 1, used: false });
    j += len;
  }
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (run.escaped || run.used) continue;
    for (let q = r + 1; q < runs.length; q++) {
      const closer = runs[q];
      if (closer.escaped || closer.used || closer.len !== run.len) continue;
      for (let k = run.start; k < closer.start + closer.len; k++) masked[k] = 1;
      run.used = true;
      closer.used = true;
      break;
    }
  }

  return lineStarts.map((s, index) => {
    const e = s + lineLens[index];
    let fill: string[] = [];
    let piece = '';
    for (let k = s; k < e; k++) {
      // Literal placeholders need their own fill entry, or they consume protected text's entry.
      if (masked[k] || text[k] === MASK) {
        fill.push(text[k]);
        piece += MASK;
      } else {
        piece += text[k];
      }
    }
    const newlineEnd = index < lineCount - 1 ? e + 1 : e;
    // A zero-length line with no newline of its own (the one a trailing newline implies) is
    // never inside a region: its coverage interval is empty.
    const protectedLine =
      newlineEnd > s && ranges.some(([rs, re]) => rs <= s && re >= newlineEnd);
    return { text: piece, fill, protectedLine };
  });
}
