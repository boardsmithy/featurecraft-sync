// What each Gherkin keyword looks like in each language. English is the default and is never stored on a scenario.
import { LANGUAGES } from './languages.mjs';

const KINDS = ['feature', 'background', 'rule', 'scenario', 'outline', 'examples'];
const STEPS = ['given', 'when', 'then', 'and', 'but'];
const JOKES = new Set(['en-old', 'en-lol', 'en-pirate', 'en-Scouse', 'en-tx', 'en-au', 'tlh']); // read, but not offered

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const longestFirst = (words) => [...new Set(words)].sort((a, b) => b.length - a.length);
const cache = new Map();

export const isKnownLanguage = (code) => Object.hasOwn(LANGUAGES, code);

/** Everything needed to read and write one language. Unknown codes are read as English. */
export function grammar(code = 'en') {
  const lang = isKnownLanguage(code) ? code : 'en';
  if (cache.has(lang)) return cache.get(lang);
  const [name, native, ...lists] = LANGUAGES[lang];
  const star = lists.pop();
  const words = Object.fromEntries([...KINDS, ...STEPS].map((k, i) => [k, lists[i]]));
  // Most languages put a space after a step keyword. Some, like Japanese, don't.
  const step = (w) => escape(w.trim()) + (/\s$/.test(w) ? '(?=\\s|$)' : '');
  const all = longestFirst(STEPS.flatMap((k) => words[k]));
  // The plain form of each keyword: "Et" rather than "Et que".
  const plain = (list) => list.find((w) => !list.some((o) => o !== w && w.startsWith(o.trim()))) ?? list[0];
  // Lists often start with the word for "Example". Use the word the outline keyword is built on.
  const scenario = words.scenario.find((w) => words.outline.some((o) => o.toLowerCase().includes(w.toLowerCase()))) ?? words.scenario.at(-1);
  const g = {
    lang,
    name,
    native,
    stepRe: new RegExp(`^(${[...all.map(step), ...(star ? ['\\*(?=\\s|$)'] : [])].join('|')})\\s*(.*)$`, 'u'),
    headingRes: KINDS.map((k) => [k, new RegExp(`^(?:${longestFirst(words[k]).map(escape).join('|')}):\\s*(.*)$`, 'iu')]),
    roleOf: (keyword) => STEPS.find((k) => words[k].some((w) => w.trim() === keyword)) ?? null,
    mayStart: (keyword) => keyword === '*' || ['given', 'when', 'then'].some((k) => words[k].some((w) => w.trim() === keyword)),
    use: {
      feature: lang === 'en' ? 'Feature' : words.feature[0],
      scenario,
      outline: words.outline[0],
      examples: words.examples[0],
      ...Object.fromEntries(STEPS.map((k) => [k, plain(words[k])])),
    },
  };
  g.word = Object.fromEntries(STEPS.map((k) => [k, g.use[k].trim()]));
  cache.set(lang, g);
  return g;
}

/** What kind of heading is this line? Returns { kind, title } or null. */
export function headingOf(line, lang) {
  for (const [kind, re] of grammar(lang).headingRes) {
    const m = re.exec(line);
    if (m) return { kind, title: m[1].trim() };
  }
  return null;
}

export const isExamples = (line, lang) => headingOf(line, lang)?.kind === 'examples';

/** The code in a "# language: de" line, or null. */
export const languageLine = (line) => /^#\s*language\s*:\s*([A-Za-z_-]+)\s*$/.exec(line)?.[1] ?? null;

/** The languages to choose from, English first, then by name. */
export const languageOptions = (current = 'en') =>
  Object.entries(LANGUAGES)
    .filter(([code]) => !JOKES.has(code) || code === current)
    .map(([value, [name, native]]) => ({ value, label: name.toLowerCase() === native.toLowerCase() ? name : `${name} (${native})` }))
    .sort((a, b) => (b.value === 'en') - (a.value === 'en') || a.label.localeCompare(b.label, 'en'));

/** The empty steps a new scenario starts with. */
export const starterSteps = (lang) => ['given', 'when', 'then'].map((k) => grammar(lang).use[k]).join('\n');

const DOC_RE = /^("""|```)\S*$/;

/** Change the keywords in some steps from one language to another. The words people wrote stay as they are. */
export function changeLanguage(body, from, to) {
  const [a, b] = [grammar(from), grammar(to)];
  let doc = '';
  return String(body ?? '')
    .split('\n')
    .map((raw) => {
      const line = raw.trim();
      if (doc) {
        if (line === doc) doc = '';
        return raw;
      }
      doc = DOC_RE.exec(line)?.[1] ?? '';
      if (doc) return raw;
      const indent = raw.slice(0, raw.length - raw.trimStart().length);
      const heading = headingOf(line, from);
      if (heading?.kind === 'examples') return `${indent}${b.use.examples}:${heading.title && ` ${heading.title}`}`;
      const m = a.stepRe.exec(line);
      const role = m && a.roleOf(m[1]);
      return role ? indent + b.use[role] + m[2] : raw;
    })
    .join('\n');
}
