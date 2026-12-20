// Pure Gherkin helpers: parse, validate, format, export and import.
// No Forge imports here, so this file runs in plain Node for tests.
import { grammar, headingOf, isExamples, isKnownLanguage, languageLine } from './grammar.mjs';

export const MAX_SCENARIOS_PER_ISSUE = 100;
export const MAX_PROPERTY_BYTES = 30000; // Jira issue properties are capped at 32 KB.

const TAG_RE = /@[^\s@]+/g;
const ISSUE_KEY_RE = /^@([A-Z][A-Z0-9_]+-\d+)$/;

function cleanLines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
}

// A doc string opens with """ or ```, optionally followed by a content type ("""json).
const DOC_OPEN_RE = /^("""|```)\S*$/;

/** Remove up to `width` leading spaces or tabs, keeping any deeper indentation. */
function dedent(raw, width) {
  return raw.replace(new RegExp(`^[ \\t]{0,${width}}`), '').trimEnd();
}

const indentOf = (raw) => raw.length - raw.trimStart().length;

/** Split a table row into cells. An escaped pipe (\\|) stays inside its cell. */
export function splitRow(line) {
  return line
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
}

export function parseTags(line) {
  return (String(line).match(TAG_RE) ?? []).map((t) => t.trim());
}

/**
 * Parse the body of a single scenario: its steps, tables, doc strings and Examples.
 * Returns { steps: [{keyword, text, extra: []}], examples: [{header, rows}] }.
 */
export function parseScenarioBody(body, lang) {
  const { stepRe } = grammar(lang);
  const steps = [];
  const examples = [];
  let current = null;
  let inDocString = false;
  let docDelimiter = '';
  let docIndent = 0;
  let examplesBlock = null;

  for (const raw of cleanLines(body)) {
    const line = raw.trim();
    if (inDocString) {
      current?.extra.push(dedent(raw, docIndent));
      if (line === docDelimiter) inDocString = false;
      continue;
    }
    if (!line || line.startsWith('#')) continue;

    if (isExamples(line, lang)) {
      examplesBlock = { header: null, rows: [] };
      examples.push(examplesBlock);
      current = null;
      continue;
    }
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (examplesBlock) {
        if (!examplesBlock.header) examplesBlock.header = cells;
        else examplesBlock.rows.push(cells);
      } else if (current) {
        current.extra.push(line);
      }
      continue;
    }
    const doc = DOC_OPEN_RE.exec(line);
    if (doc) {
      inDocString = true;
      docDelimiter = doc[1];
      docIndent = indentOf(raw);
      current?.extra.push(line);
      continue;
    }
    const m = stepRe.exec(line);
    if (m) {
      examplesBlock = null;
      current = { keyword: m[1], text: m[2].trim(), extra: [] };
      steps.push(current);
      continue;
    }
    if (line.startsWith('@')) continue; // tags above an Examples block
    steps.push({ keyword: null, text: line, extra: [] });
    current = null;
  }
  return { steps, examples };
}

const STEP_EXAMPLES = {
  given: 'I am signed in',
  when: 'I pay with my saved card',
  then: 'I see an order confirmation',
  and: 'my cart has 2 items',
  but: 'I am not charged twice',
};

/**
 * Check one scenario. Returns a list of plain-English problems (empty when fine).
 */
export function validateScenario(scenario) {
  const problems = [];
  const title = String(scenario?.title ?? '').trim();
  if (!title) problems.push('Give the scenario a title, for example: Customer pays with a saved card');
  const lang = scenario?.lang;
  const { word, use, roleOf, mayStart, name } = grammar(lang);
  const example = (role) => `${use[role]}${STEP_EXAMPLES[role]}`;
  const { steps, examples } = parseScenarioBody(scenario?.body ?? '', lang);
  if (steps.length === 0) problems.push(`Add at least one step, for example: ${example('given')}`);
  steps.forEach((s, i) => {
    const bare = s.keyword ? !s.text && s.keyword : Object.values(word).find((w) => w.toLowerCase() === s.text.toLowerCase());
    if (bare) problems.push(`Complete the ${bare} step, for example: ${example(roleOf(bare) ?? 'given')}`);
    else if (!s.keyword) {
      const where = lang ? ` (${name})` : '';
      problems.push(`Start this line with ${word.given}, ${word.when}, ${word.then}, ${word.and} or ${word.but}${where}: "${s.text.slice(0, 40)}"`);
    }
    if (i === 0 && s.keyword && !mayStart(s.keyword)) {
      problems.push(`Start the first step with ${word.given}, ${word.when} or ${word.then}. ${word.and} or ${word.but} can only follow another step.`);
    }
  });
  const isOutline = scenario?.type === 'outline';
  const placeholders = new Set();
  for (const s of steps) for (const m of s.text.matchAll(/<([^<>]+)>/g)) placeholders.add(m[1]);
  if (isOutline) {
    if (examples.length === 0 || !examples.some((e) => e.header && e.rows.length)) {
      problems.push('Add an Examples table with a row of column names and at least one row of values.');
    }
    for (const e of examples) {
      if (!e.header) continue;
      for (const p of placeholders) {
        if (!e.header.includes(p)) problems.push(`Add a "${p}" column to the Examples table, or remove <${p}> from the steps.`);
      }
      e.rows.forEach((r, i) => {
        if (r.length !== e.header.length) problems.push(`Row ${i + 1} of the Examples table has ${r.length} of the ${e.header.length} values it needs.`);
      });
    }
  } else if (examples.length) {
    problems.push('To use an Examples table, change the type to Scenario Outline.');
  }
  return problems;
}

export function normaliseScenario(input, now = new Date().toISOString()) {
  const tags = Array.isArray(input?.tags)
    ? input.tags
    : String(input?.tags ?? '').split(/[\s,]+/).filter(Boolean);
  return {
    id: String(input?.id || cryptoId()),
    title: String(input?.title ?? '').trim().slice(0, 255),
    type: input?.type === 'outline' ? 'outline' : 'scenario',
    ...(input?.lang && input.lang !== 'en' && isKnownLanguage(input.lang) && { lang: input.lang }),
    tags: [...new Set(tags.map((t) => String(t).trim()).map((t) => (t.startsWith('@') ? t : `@${t}`)).filter((t) => t.length > 1))].slice(0, 20),
    body: String(input?.body ?? '').replace(/\r\n?/g, '\n').trimEnd(),
    status: input?.status === 'approved' ? 'approved' : 'draft',
    approvedBy: input?.status === 'approved' ? input?.approvedBy ?? null : null,
    approvedAt: input?.status === 'approved' ? input?.approvedAt ?? null : null,
    updatedAt: input?.updatedAt ?? now,
    updatedBy: input?.updatedBy ?? null,
  };
}

function cryptoId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** Indent a scenario body to sit under a Scenario line. */
function indentBody(body, pad, lang) {
  const out = [];
  let docDelimiter = '';
  let docIndent = 0;
  for (const raw of cleanLines(body)) {
    const line = raw.trim();
    if (docDelimiter) {
      // Blank lines and deeper indentation are part of the doc string's text.
      out.push(line ? pad + '  ' + dedent(raw, docIndent) : '');
      if (line === docDelimiter) docDelimiter = '';
      continue;
    }
    if (!line) continue;
    const doc = DOC_OPEN_RE.exec(line);
    if (doc) {
      out.push(pad + '  ' + line);
      docDelimiter = doc[1];
      docIndent = indentOf(raw);
    } else if (line.startsWith('|')) out.push(pad + '  ' + line);
    else if (isExamples(line, lang)) out.push('\n' + pad + line);
    else out.push(pad + line);
  }
  return out.join('\n');
}

export function formatScenario(s, indent = '  ') {
  const lines = [];
  if (s.tags?.length) lines.push(indent + s.tags.join(' '));
  lines.push(`${indent}${grammar(s.lang).use[s.type === 'outline' ? 'outline' : 'scenario']}: ${s.title}`);
  lines.push(indentBody(s.body, indent + '  ', s.lang));
  return lines.join('\n');
}

/**
 * Build one .feature file for an issue. The issue key is added as a tag on every
 * scenario so the file can be imported back and matched to the issue.
 */
export function toFeatureFile({ issueKey, summary, scenarios }) {
  const lang = scenarios?.[0]?.lang; // one language per issue: see toPropertyValue
  const head = `${lang ? `# language: ${lang}\n` : ''}@${issueKey}\n${grammar(lang).use.feature}: ${issueKey} ${String(summary ?? '').replace(/\n/g, ' ').trim()}`.trimEnd();
  const parts = (scenarios ?? []).map((s) => formatScenario(s));
  return [head, '', parts.join('\n\n'), ''].join('\n');
}

/**
 * Parse a .feature file (or several pasted one after another).
 * Returns { scenarios: [{issueKey|null, issueKeys, title, type, lang?, tags, body}], errors: [], lang, background }.
 * A Background's steps are put at the start of each scenario's body; `background` is the last Feature's own.
 * The issue key comes from an @KEY-123 tag on the scenario or on its Feature.
 */
export function parseFeatureText(text) {
  const lines = cleanLines(text);
  const scenarios = [];
  const errors = [];
  let featureTags = [];
  let pendingTags = [];
  let current = null;
  let background = '';
  let inBackground = false;
  let docDelimiter = '';
  let docIndent = 0;
  let lang;
  let inFeature = false;
  const push = (line) => {
    if (inBackground) background += (background ? '\n' : '') + line;
    else current?.bodyLines.push(line);
  };

  const flush = () => {
    if (current) {
      current.body = current.bodyLines.join('\n').trim();
      delete current.bodyLines;
      scenarios.push(current);
      current = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (docDelimiter) {
      push(dedent(raw, docIndent));
      if (line === docDelimiter) docDelimiter = '';
      continue;
    }
    const doc = DOC_OPEN_RE.exec(line);
    if (doc) {
      docDelimiter = doc[1];
      docIndent = indentOf(raw);
      push(line);
      continue;
    }
    const code = languageLine(line);
    if (code) {
      flush(); // the next of several pasted files
      lang = code === 'en' || !isKnownLanguage(code) ? undefined : code;
      if (!isKnownLanguage(code)) errors.push(`"${code}" isn't a Gherkin language FeatureCraft knows, so this file was read as English.`);
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('@')) {
      pendingTags.push(...parseTags(line));
      continue;
    }
    const heading = headingOf(line, lang);
    if (heading?.kind === 'feature') {
      flush();
      inFeature = true;
      featureTags = pendingTags;
      pendingTags = [];
      inBackground = false;
      background = '';
      continue;
    }
    if (heading?.kind === 'background') {
      flush();
      inBackground = true;
      pendingTags = [];
      continue;
    }
    if (heading?.kind === 'scenario' || heading?.kind === 'outline') {
      flush();
      inBackground = false;
      const tags = [...pendingTags];
      pendingTags = [];
      // A scenario's own issue tag wins over its Feature's.
      const keysOf = (list) => [...new Set(list.map((t) => ISSUE_KEY_RE.exec(t)?.[1]).filter(Boolean))];
      const own = keysOf(tags);
      const issueKeys = own.length ? own : keysOf(featureTags);
      current = {
        issueKey: issueKeys[0] ?? null,
        issueKeys,
        title: heading.title,
        type: heading.kind,
        ...(lang && { lang }),
        // Scenarios inherit their Feature's tags, as they do in Cucumber.
        tags: [...new Set([...featureTags, ...tags])].filter((t) => !ISSUE_KEY_RE.test(t)),
        bodyLines: background ? [background] : [],
      };
      continue;
    }
    if (heading?.kind === 'rule') continue;
    if (inBackground) {
      push(line);
      continue;
    }
    if (current) {
      // Tags just above an Examples block belong to that block, not to the next scenario.
      if (heading?.kind === 'examples' && pendingTags.length) {
        current.bodyLines.push(pendingTags.join(' '));
        pendingTags = [];
      }
      current.bodyLines.push(line);
    } else if (!(lang && inFeature) && !/^(As an?|I want|So that|In order to)/i.test(line)) {
      errors.push(`Ignored a line outside any scenario: "${line.slice(0, 60)}"`);
    }
  }
  flush();
  return { scenarios, errors, lang, background };
}

/**
 * Merge imported scenarios into an issue's list. A scenario with the same title
 * (case-insensitive) is replaced and goes back to Draft; others are appended.
 */
export function mergeScenarios(existing, incoming, now = new Date().toISOString()) {
  const list = [...(existing ?? [])];
  let added = 0;
  let replaced = 0;
  for (const raw of incoming) {
    const next = normaliseScenario({ ...raw, status: 'draft', updatedAt: now }, now);
    const i = list.findIndex((s) => s.title.toLowerCase() === next.title.toLowerCase());
    if (i >= 0) {
      list[i] = { ...next, id: list[i].id };
      replaced += 1;
    } else {
      list.push(next);
      added += 1;
    }
  }
  return { scenarios: list, added, replaced };
}

/** Distinct step texts across scenarios, most used first, for "reuse a step". */
export function stepLibrary(scenarioLists, limit = 200) {
  const counts = new Map();
  for (const list of scenarioLists) {
    for (const s of list ?? []) {
      for (const step of parseScenarioBody(s.body, s.lang).steps) {
        if (!step.keyword) continue;
        if (!step.text) continue;
        const key = `${s.lang ?? 'en'}\n${step.text}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, uses]) => ({ text: key.slice(key.indexOf('\n') + 1), uses, lang: key.slice(0, key.indexOf('\n')) }));
}

/** The value stored on the issue, with counts that Jira indexes for JQL. */
export function toPropertyValue(scenarios) {
  const value = {
    v: 1,
    count: scenarios.length,
    approved: scenarios.filter((s) => s.status === 'approved').length,
    scenarios,
  };
  const size = new TextEncoder().encode(JSON.stringify(value)).length;
  if (scenarios.length > MAX_SCENARIOS_PER_ISSUE) {
    throw new Error(`An issue can hold at most ${MAX_SCENARIOS_PER_ISSUE} scenarios.`);
  }
  if (new Set(scenarios.map((s) => s.lang ?? 'en')).size > 1) {
    throw new Error('Scenarios on one issue must all be in the same language, because they share one .feature file.');
  }
  if (size > MAX_PROPERTY_BYTES) {
    throw new Error('These scenarios are too large to store on one issue. Split them across issues.');
  }
  return value;
}
