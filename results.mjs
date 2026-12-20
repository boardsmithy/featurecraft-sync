// Test results: read a Cucumber JSON report and match it to an issue's scenarios.
// No imports, because git-sync/results.mjs is an exact copy of this file.

const KEY_TAG_RE = /^@?([A-Z][A-Z0-9_]+-\d+)$/;
export const MAX_BROWSERS = 10; // separate results kept for one scenario
export const MAX_PAST = 10; // earlier tests kept for one scenario, as long as they fit
const FAILED = new Set(['failed', 'ambiguous', 'error', 'hook_error']);
const MAX_RESULTS_BYTES = 30000; // Jira issue properties are capped at 32 KB.

const tidy = (text, max) =>
  String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

function stepStatus(step) {
  const status = String(step?.result?.status ?? 'untested').toLowerCase();
  if (status === 'passed') return 'passed';
  return FAILED.has(status) ? 'failed' : 'notrun';
}

/** The address of the test run, if it's a normal web address. Anything else is left out. */
export const runLink = (url) => (/^https:\/\/[^\s"'<>]{1,290}$/.test(String(url ?? '')) ? String(url) : null);

/** The name of a browser or device, as people typed it. */
export const browserName = (text) => tidy(text, 60);

/** Many test tools can note the browser and device in the report. Versions are left out, or every update would look new. */
function nameFrom(metadata) {
  const word = (v) => tidy(typeof v === 'string' ? v : v?.name, 40);
  const device = /^(local|desktop|n\/?a|unknown)/i.test(word(metadata?.device)) ? '' : word(metadata?.device);
  const browser = word(metadata?.browser).replace(/^[a-z]/, (c) => c.toUpperCase());
  const place = device || word(metadata?.platform);
  return browserName(browser && place ? `${browser} on ${place}` : browser || device);
}

const keysIn = (tags) =>
  (Array.isArray(tags) ? tags : []).map((t) => KEY_TAG_RE.exec(String(t?.name ?? t).trim())?.[1]).filter(Boolean);

/** Leave out the lines that only say where in the test code it went wrong, unless there is nothing else. */
function withoutTrace(message) {
  const lines = String(message).split('\n');
  const kept = lines.filter((l) => !/^\s+at \S.*[:(]/.test(l) && !/^\s*\+ expected - actual\s*$/.test(l));
  return kept.some((l) => l.trim()) ? kept.join('\n') : message;
}

/**
 * Read a Cucumber JSON report (cucumber-js, Cucumber-JVM, Reqnroll, behave -f json, pytest-bdd --cucumberjson).
 * Returns one entry per run scenario: { keys, title, status, step, error, on? }. `on` is the browser or device.
 */
export function parseReport(text) {
  let report;
  try {
    report = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('This isn\'t a Cucumber JSON report. Set your test tool to write its results as "json".');
  }
  if (!Array.isArray(report) || report.some((f) => !f || typeof f !== 'object')) {
    throw new Error('This file is JSON, but not a Cucumber JSON report.');
  }
  const entries = [];
  for (const feature of report) {
    let background = [];
    const on = nameFrom(feature.metadata);
    for (const el of Array.isArray(feature.elements) ? feature.elements : []) {
      const steps = Array.isArray(el?.steps) ? el.steps : [];
      if (el?.type === 'background') {
        background = steps; // Some tools list the Background separately, before each scenario.
        continue;
      }
      const hooks = [...(el?.before ?? []), ...(el?.after ?? []), ...steps.flatMap((s) => [...(s?.before ?? []), ...(s?.after ?? [])])];
      const all = [...background, ...steps];
      background = [];
      const failed = all.find((s) => stepStatus(s) === 'failed') ?? hooks.find((h) => stepStatus(h) === 'failed');
      const waiting = all.find((s) => stepStatus(s) === 'notrun');
      const status = failed || FAILED.has(String(el?.status).toLowerCase()) ? 'failed' : waiting || !all.length ? 'notrun' : 'passed';
      const at = failed ?? (status === 'notrun' ? waiting : null);
      entries.push({
        keys: [...new Set([...keysIn(el?.tags), ...keysIn(feature.tags)])],
        title: tidy(el?.name, 300),
        status,
        step: at?.name ? tidy(`${at.keyword ?? ''} ${at.name}`, 200) : '',
        error: failed ? tidy(withoutTrace([].concat(failed.result?.error_message ?? '').join('\n')), 300) : '',
        ...(on && { on }),
      });
    }
  }
  return entries;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does a name from a report belong to this scenario? Outlines appear once per row, often with the values filled in. */
function sameTitle(scenario, name) {
  const title = tidy(scenario.title, 300);
  const plain = name.replace(/ -- @\d+\.\d+.*$/, ''); // behave adds " -- @1.2 " to each row
  if (title.toLowerCase() === plain.toLowerCase()) return true;
  if (scenario.type !== 'outline' || !/<[^<>]+>/.test(title)) return false;
  return new RegExp(`^${title.split(/<[^<>]+>/).map(escape).join('.*')}$`, 'i').test(plain);
}

const worstOf = (list) => list.find((e) => e.status === 'failed') ?? list.find((e) => e.status === 'notrun') ?? list[0];

/** One run of a scenario. An outline has passed only when every row passed. */
function oneResult(entries, at) {
  const worst = worstOf(entries);
  return {
    status: worst.status,
    at,
    ...(worst.step && { step: worst.step }),
    ...(worst.error && { error: worst.error }),
    ...(entries.length > 1 && { runs: entries.length, failed: entries.filter((e) => e.status === 'failed').length }),
  };
}

const sameName = (a, b) => a.name.toLowerCase() === b.name.toLowerCase();

/**
 * A scenario's results in several browsers or devices: `on` is [{ name, status, at, step?, error?, by?, url? }].
 * It has passed only when all of them passed, and its date is the oldest one, so an edit after any of them shows.
 */
export function combine(id, on) {
  const newest = [...on].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, MAX_BROWSERS);
  const list = newest.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return { id, status: worstOf(list).status, at: list.map((r) => r.at).sort()[0], on: list };
}

/** The single tests behind a result: one for each browser or device, or just the one. */
const runsOf = ({ id, past, on, ...run }) => on ?? [run];
const sameRun = (a, b) => a.at === b.at && (a.name ?? '').toLowerCase() === (b.name ?? '').toLowerCase();

/** Earlier tests, newest first. `replaced` are the ones that just stopped being the latest. */
function pastOf(before, replaced, latest) {
  const list = [...replaced, ...(before?.past ?? [])].filter((r, i, all) => !latest.some((x) => sameRun(x, r)) && all.findIndex((x) => sameRun(x, r)) === i);
  return list.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_PAST);
}
const withPast = (result, past) => (past.length ? { ...result, past } : result);

/** The latest result after a new test, with the tests it replaces kept as earlier ones. */
function merge(before, fresh) {
  const { past: _, ...next } = replaceLatest(before, fresh);
  const latest = runsOf(next);
  const replaced = before ? runsOf(before).filter((r) => !latest.some((x) => sameRun(x, r))) : [];
  return withPast(next, pastOf(before, replaced, latest));
}

/** A result without a name replaces everything. A named one replaces only its own browser or device. */
function replaceLatest(before, fresh) {
  if (!fresh.on || !before?.on) return fresh;
  const others = before.on.filter((b) => !fresh.on.some((f) => sameName(b, f)));
  // Keep the first spelling of a name, so "safari" typed later doesn't replace "Safari".
  const runs = fresh.on.map((f) => ({ ...f, name: before.on.find((b) => sameName(b, f))?.name ?? f.name }));
  return combine(fresh.id, [...others, ...runs]);
}

/** Take away a scenario's result, or only the one for `name`. Without a name, the test before it counts again. */
export function removeResult(results, id, name) {
  return results.flatMap((r) => {
    if (r.id !== id) return [r];
    const on = name ? (r.on ?? []).filter((b) => !sameName(b, { name })) : [];
    if (on.length) return [withPast(combine(id, on), r.past ?? [])];
    const [last, ...past] = r.past ?? [];
    return !name && !r.on && last && !last.name ? [withPast({ id, ...last }, past)] : [];
  });
}

/** Match report entries to one issue's scenarios. Returns { results, unmatched }. */
export function matchResults(scenarios, entries, at = new Date().toISOString(), link) {
  const url = runLink(link);
  const one = (list) => ({ ...oneResult(list, at), ...(url && { url }) });
  const results = [];
  const used = new Set();
  for (const s of scenarios) {
    const mine = entries.filter((e) => sameTitle(s, e.title));
    if (!mine.length) continue;
    mine.forEach((e) => used.add(e));
    const named = new Map();
    for (const e of mine) {
      const name = browserName(e.on) || 'Other';
      const k = name.toLowerCase();
      if (!named.has(k)) named.set(k, { name, list: [] });
      named.get(k).list.push(e);
    }
    results.push(
      mine.some((e) => browserName(e.on))
        ? combine(s.id, [...named.values()].map(({ name, list }) => ({ name, ...one(list) })))
        : { id: s.id, ...one(mine) },
    );
  }
  return { results, unmatched: entries.filter((e) => !used.has(e)) };
}

/** The value stored on the issue. Keeps earlier results for scenarios that weren't in this report. */
export function toResultsValue(scenarios, before, fresh = []) {
  const byId = new Map((before ?? []).map((r) => [r.id, r]));
  for (const r of fresh) byId.set(r.id, merge(byId.get(r.id), r));
  let results = scenarios.map((s) => byId.get(s.id)).filter(Boolean);
  const count = (status) => results.filter((r) => r.status === status).length;
  const build = () => ({ v: 1, passed: count('passed'), failed: count('failed'), notRun: count('notrun'), results });
  const tooBig = () => new TextEncoder().encode(JSON.stringify(build())).length > MAX_RESULTS_BYTES;
  const without = (field) => results.map(({ [field]: _, ...r }) => (r.on ? { ...r, on: r.on.map(({ [field]: __, ...b }) => b) } : r));
  // Earlier tests are the first to go when an issue's results don't fit: their details, then the oldest ones.
  const shortenPast = (max) => results.map(({ past, ...r }) => withPast(r, (past ?? []).slice(0, max).map(({ step, error, url, ...run }) => run)));
  for (const max of [MAX_PAST, 5, 2, 0]) if (tooBig()) results = shortenPast(max);
  if (tooBig()) results = without('url');
  if (tooBig()) results = without('error');
  if (tooBig()) results = without('step');
  if (tooBig()) throw new Error('There are too many scenarios and browsers to keep a result for each one on this issue. Use fewer browsers, or split the scenarios across issues.');
  return build();
}

/** Has the scenario been edited since this result? Then the result is about the old wording. */
export const isOutdated = (scenario, result) => Boolean(scenario.updatedAt && result.at && scenario.updatedAt > result.at);
