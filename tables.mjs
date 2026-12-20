// Tables in a scenario: accept rows pasted from Excel or Google Sheets, and line up the columns.
import { splitRow } from './gherkin.mjs';
import { grammar, isExamples } from './grammar.mjs';

const DOC_RE = /^("""|```)\S*$/;
// The starter table, untouched, with something pasted right after it.
const UNUSED_STARTER_RE = /(^[^\n]*:[^\n]*\n)\| name {2}\|\n\| value \|(?:[ \t]*\n)*(?=[^\n|#@])([^\n]*)/m;

/** Read one spreadsheet row starting at lines[at]. A quoted cell can hold tabs, quotes and line breaks. */
function readRow(lines, at) {
  const text = lines.slice(at).join('\n');
  const cells = [];
  let pos = 0;
  for (;;) {
    const quoted = /^"((?:[^"]|"")*)"(?=\t|\n|$)/.exec(text.slice(pos));
    const cell = quoted ? quoted[0] : /^[^\t\n]*/.exec(text.slice(pos))[0];
    cells.push(quoted ? quoted[1].replace(/""/g, '"') : cell);
    pos += cell.length;
    if (text[pos] !== '\t') break;
    pos += 1;
  }
  return { cells, next: at + text.slice(0, pos).split('\n').length };
}

const escapeCell = (c) => c.trim().replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '\\n');
const toLine = (cells) => `| ${cells.join(' | ')} |`;

/** Turn rows pasted from a spreadsheet into Gherkin table rows. */
export function pastedTables(body, lang) {
  const { stepRe } = grammar(lang);
  const examples = (line) => isExamples(line, lang);
  const unused = (all, heading, next) => (examples(heading.trim()) && !examples(next.trim()) ? heading + next : all);
  const lines = String(body ?? '').replace(/\r\n?/g, '\n').replace(UNUSED_STARTER_RE, unused).split('\n');
  const out = [];
  let doc = '';
  let inExamples = false;
  let width = 0; // columns in the table being read; 0 when outside one
  let oneColumn = false;
  for (let i = 0; i < lines.length; ) {
    const raw = lines[i];
    const line = raw.trim();
    const keep = () => {
      out.push(raw);
      i += 1;
    };
    if (doc) {
      if (line === doc) doc = '';
      keep();
    } else if (DOC_RE.test(line)) {
      doc = DOC_RE.exec(line)[1];
      keep();
    } else if (examples(line)) {
      inExamples = true;
      width = 0;
      // A single column has no tabs, so only trust it when nothing else in the block looks like a table.
      const rest = lines.slice(i + 1);
      const end = rest.findIndex((l) => examples(l.trim()) || (stepRe.test(l.trim()) && !l.includes('\t')));
      oneColumn = !(end < 0 ? rest : rest.slice(0, end)).some((l) => l.trim().startsWith('|') || l.includes('\t'));
      keep();
    } else if (!line && !raw.includes('\t')) {
      if (!inExamples) width = 0;
      keep();
    } else if (/^[#@]/.test(line)) keep();
    else if (line.startsWith('|')) {
      width ||= splitRow(line).length;
      keep();
    } else if (stepRe.test(line) && !(inExamples && raw.includes('\t'))) {
      inExamples = false;
      width = 0;
      keep();
    } else if (raw.includes('\t') || (inExamples && (width === 1 || (!width && oneColumn)))) {
      const { cells, next } = readRow(lines, i);
      i = next;
      if (cells.every((c) => !c.trim())) continue; // an empty spreadsheet row
      width ||= cells.length;
      while (cells.length < width) cells.push('');
      while (cells.length > width && !cells.at(-1).trim()) cells.pop();
      out.push(toLine(cells.map(escapeCell)));
    } else keep();
  }
  return out.join('\n');
}

/** Give every column of each table the same width. */
export function alignTables(body) {
  const out = [];
  let table = [];
  let doc = '';
  const flush = () => {
    const rows = table.map((raw) => splitRow(raw.trim()));
    const widths = [];
    const size = (c) => [...c].length;
    rows.forEach((r) => r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, size(c)))));
    const indent = /^\s*/.exec(table[0] ?? '')[0];
    out.push(...rows.map((r) => indent + toLine(r.map((c, i) => c + ' '.repeat(widths[i] - size(c))))));
    table = [];
  };
  for (const raw of String(body ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!doc && line.startsWith('|')) {
      table.push(raw);
      continue;
    }
    flush();
    out.push(raw);
    if (doc) doc = line === doc ? '' : doc;
    else doc = DOC_RE.exec(line)?.[1] ?? '';
  }
  flush();
  return out.join('\n');
}

export const tidyTables = (body, lang) => alignTables(pastedTables(body, lang));
