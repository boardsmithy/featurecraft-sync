// Two-way sync: decide, scenario by scenario, which side changed since the last run.
// Rules that must always hold:
//  - If both sides changed, neither is touched and people are warned.
//  - Wording that comes from Git is always a Draft in Jira, so it can't skip the team's approval.
//  - Nothing is deleted in Jira because it's missing from Git.
import { createHash } from 'node:crypto';
import { formatScenario, normaliseScenario, parseFeatureText, toPropertyValue, validateScenario } from './gherkin.mjs';
import { changeEmail, describeChanges, FOLLOW, followersOf } from './follow.mjs';
import { grammar, headingOf } from './grammar.mjs';
import { addVersion, compareVersions, historyKey } from './history.mjs';
import { alignTables } from './tables.mjs';
import { fromTeamValue, toTeamValue, wordsChanged } from './team.mjs';

export const STATE_FILE = '.featurecraft-sync.json';
export const TWO_WAY_MARKER = '# Synced with Jira by FeatureCraft. You can edit the scenarios here or in Jira.';
export const ONE_WAY_MARKER = '# Synced from Jira by FeatureCraft. Edit in Jira: changes made here are overwritten.';
const SCENARIOS = 'featurecraft-scenarios';
const TEAM = 'featurecraft-team';
const SYNC = 'featurecraft-sync';
const MAX_SYNC_BYTES = 30000; // Jira issue properties are capped at 32 KB.

const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A fingerprint of a scenario's words. Spacing, table alignment and comments don't count as a change. */
export function fingerprint(s) {
  const head = s.lang ? `# language: ${s.lang}\n` : '';
  const p = parseFeatureText(head + formatScenario(s)).scenarios[0] ?? s;
  const body = alignTables(p.body);
  return { hash: sha([p.title, p.type, [...(p.tags ?? [])].sort(), body, s.lang ?? '']), body: sha(body) };
}

/**
 * Jira has no Background, so there each scenario starts with its steps. Returns the rest of a body for a file that has
 * one, or null if the body no longer starts with those steps.
 */
export function withoutBackground(body, background) {
  if (!background) return body;
  const first = alignTables(background).split('\n').map((l) => l.trimEnd());
  const lines = alignTables(body).split('\n').map((l) => l.trimEnd());
  if (first.some((l, i) => lines[i] !== l)) return null;
  const rest = lines.slice(first.length);
  // A table or text block that goes on past the Background belongs to its last step, so the step itself was changed.
  return /^(\||"""|```)/.test(rest[0]?.trim() ?? '') ? null : rest.join('\n').trim();
}

const DOC_RE = /^("""|```)\S*$/;

/** Split a .feature file into its heading and one block of text per scenario, so untouched blocks keep their comments. */
export function readFeatureFile(text, key) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const { scenarios, lang, background } = parseFeatureText(clean);
  const lines = clean.split('\n');
  const starts = [];
  let doc = '';
  let features = 0;
  let backgrounds = 0;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (doc) {
      if (line === doc) doc = '';
      continue;
    }
    doc = DOC_RE.exec(line)?.[1] ?? '';
    const kind = doc ? null : headingOf(line, lang)?.kind;
    if (kind === 'rule') return { problem: "it uses Rule, which can't be kept in step with Jira" };
    if (kind === 'background') {
      backgrounds += 1;
      if (backgrounds > 1 || starts.length) return { problem: 'a Background can only come once, before the first scenario' };
    }
    if (kind === 'feature') features += 1;
    if (kind !== 'scenario' && kind !== 'outline') continue;
    let at = i;
    while (at > 0 && /^[@#]/.test(lines[at - 1].trim())) at -= 1;
    starts.push(at);
  }
  if (doc) return { problem: 'a block of text opened with """ is never closed' };
  if (features !== 1) return { problem: features ? 'it has more than one Feature' : 'it has no Feature line' };
  if (starts.length !== scenarios.length) return { problem: "its layout isn't one FeatureCraft understands" };
  const other = scenarios.flatMap((s) => s.issueKeys).find((k) => k !== key);
  if (other) return { problem: `it names another issue, ${other}` };
  const titles = scenarios.map((s) => s.title.toLowerCase());
  const twice = scenarios.find((s, i) => titles.indexOf(s.title.toLowerCase()) !== i);
  if (twice) return { problem: `it has two scenarios called "${twice.title}"` };
  const part = (from, to) => lines.slice(from, to).join('\n').trimEnd();
  return {
    heading: part(0, starts[0] ?? lines.length),
    background,
    items: scenarios.map(({ issueKey, issueKeys, ...s }, i) => ({ ...s, body: alignTables(s.body), raw: part(starts[i], starts[i + 1] ?? lines.length) })),
  };
}

/**
 * What to do with one scenario. j: in Jira, g: in Git (either may be missing), base: its fingerprint when both were last
 * the same, publish: may Jira's wording go to Git now?
 */
export function decide({ jira, git, base, publish }) {
  if (jira && git) {
    if (jira === git) return 'same';
    if (!base) return 'conflict'; // never seen together, so there's no telling which is newer
    if (git === base) return publish ? 'to-git' : 'wait';
    return jira === base ? 'to-jira' : 'conflict';
  }
  if (git) return !base ? 'new-in-jira' : git === base ? 'remove-from-git' : 'conflict';
  if (!publish) return 'none';
  return base ? 'put-back' : 'new-in-git';
}

/**
 * Compare one issue with its file. Changes nothing itself. Returns the file's new text (null: no file), the fingerprints
 * to remember, the scenarios Jira should take, the conflicts and the warnings.
 */
export function planIssue({ key, issue, text, state, onlyApproved }) {
  const old = state ?? {};
  const keepAll = (warning) => ({ key, text, state: old, toJira: [], conflicts: null, warnings: [warning], counts: {} });
  const file = text == null ? { heading: null, items: [] } : readFeatureFile(text, key);
  if (file.problem) return keepAll(`${key}.feature was left alone because ${file.problem}.`);
  if (!issue && file.items.length && !Object.keys(old).length) {
    return keepAll(`${key}.feature was left alone because this account can't see ${key} in Jira, or it doesn't exist.`);
  }
  const jira = issue?.scenarios ?? [];
  // Files from the one-way sync said "changes made here are overwritten", so Jira still wins until the first two-way run has changed that heading.
  const oneWay = Boolean(text?.replace(/^\uFEFF/, '').startsWith(ONE_WAY_MARKER));
  const lang = jira[0]?.lang ?? '';
  if (jira.length && file.items.length && (file.items[0].lang ?? '') !== lang) {
    const untouched = oneWay || file.items.every((g) => Object.values(old).some((b) => b.hash === fingerprint(g).hash));
    if (untouched && jira.every((s) => !onlyApproved || s.status === 'approved')) {
      return { ...planIssue({ key, issue, text: null, state: undefined, onlyApproved }), counts: { toGit: jira.length, removed: 0 } };
    }
    return keepAll(`${key}.feature was left alone because it's written in a different language from the scenarios in Jira.`);
  }

  // Pair each scenario in the file with its Jira scenario: by the title at the last sync, then by today's title.
  const gitOf = new Map();
  const free = new Set(file.items);
  const claim = (id, found) => {
    if (!found || gitOf.has(id)) return;
    gitOf.set(id, found);
    free.delete(found);
  };
  for (const [id, b] of Object.entries(old)) claim(id, [...free].find((g) => same(g.title, b.title)));
  // Renamed in Git: same steps under a new title.
  for (const [id, b] of Object.entries(old)) if (!gitOf.has(id)) claim(id, [...free].find((g) => fingerprint(g).body === b.body && !jira.some((s) => same(s.title, g.title))));
  for (const s of jira) if (!old[s.id]) claim(s.id, [...free].find((g) => same(g.title, s.title)));

  const next = {};
  const toJira = [];
  const conflicts = [];
  const warnings = [];
  const counts = { toGit: 0, removed: 0 };
  const blocks = new Map(file.items.map((g) => [g, g.raw]));
  const added = [];
  const chosen = new Map((issue?.conflicts ?? []).filter((c) => c.keep).map((c) => [c.id, c.hash]));
  const remember = (id, title, f) => (next[id] = { title, ...f });

  for (const id of new Set([...jira.map((s) => s.id), ...Object.keys(old)])) {
    const s = jira.find((x) => x.id === id);
    const g = gitOf.get(id);
    if (g) {
      const [problem] = validateScenario(g);
      if (problem) {
        warnings.push(`${key}.feature: "${g.title}" wasn't synced. ${problem}`);
        if (old[id]) next[id] = old[id];
        continue;
      }
    }
    const j = s && fingerprint(s);
    const f = g && fingerprint(g);
    const base = (f && chosen.get(id) === f.hash) || (oneWay && f) ? f.hash : old[id]?.hash;
    const kept = base === f?.hash ? { hash: f?.hash, body: f?.body } : old[id];
    const rest = s && withoutBackground(s.body, file.background);
    const text = () => formatScenario({ ...s, body: rest });
    const cantSplit = () => warnings.push(`"${s.title}" wasn't sent to Git, because it no longer starts with the Background steps in ${key}.feature. Change the Background in Git, or start the scenario in Jira with the same steps.`);
    switch (decide({ jira: j?.hash, git: f?.hash, base, publish: Boolean(s) && (!onlyApproved || s.status === 'approved') })) {
      case 'same':
        remember(id, g.title, f);
        break;
      case 'wait': // Jira has newer wording that isn't approved yet. Git keeps what it has until it is.
        remember(id, g.title, kept);
        break;
      case 'to-git':
        if (rest === null) {
          cantSplit();
          remember(id, g.title, kept);
          break;
        }
        blocks.set(g, text());
        counts.toGit += 1;
        remember(id, s.title, j);
        break;
      case 'to-jira':
        toJira.push({ ...g, id });
        remember(id, g.title, f);
        break;
      case 'put-back':
        if (rest === null) {
          cantSplit();
          next[id] = old[id];
          break;
        }
        warnings.push(`"${s.title}" was removed from ${key}.feature, so it was put back. To delete a scenario, delete it in Jira.`);
      // falls through
      case 'new-in-git':
        if (rest === null) {
          cantSplit();
          break;
        }
        added.push(text());
        counts.toGit += 1;
        remember(id, s.title, j);
        break;
      case 'remove-from-git':
        blocks.delete(g);
        counts.removed += 1;
        break;
      case 'conflict':
        conflicts.push({ id, title: g.title, type: g.type, tags: g.tags, body: g.body, ...(g.lang && { lang: g.lang }), hash: f.hash, ...(!s && { deleted: true }) });
        if (old[id]) next[id] = old[id];
        break;
      default: // only in Jira and not approved: nothing for Git yet
    }
  }
  for (const g of free) {
    const [problem] = validateScenario(g);
    if (problem) warnings.push(`${key}.feature: "${g.title}" wasn't synced. ${problem}`);
    else if (oneWay) {
      blocks.delete(g);
      counts.removed += 1;
    } else toJira.push({ ...g, id: null });
  }

  if (!issue && toJira.length) return keepAll(`${key}.feature was left alone because this account can't see ${key} in Jira any more.`);
  const parts = [...blocks.values(), ...added];
  let out = text ?? null;
  if (counts.toGit || counts.removed || oneWay) {
    const langLine = lang ? `# language: ${lang}\n` : '';
    const heading = (file.heading ?? `${TWO_WAY_MARKER}\n${langLine}@${key}\n${grammar(lang).use.feature}: ${key} ${String(issue?.summary ?? '').replace(/\s+/g, ' ').trim()}`.trimEnd()).replace(ONE_WAY_MARKER, TWO_WAY_MARKER);
    out = parts.length ? `${[heading, ...parts].join('\n\n')}\n` : null;
  }
  return { key, text: out, state: next, toJira, conflicts, warnings, counts };
}

/** Save wording from Git on the issue, as drafts, with its history. Returns the ids, in order. */
async function saveToJira(jira, issue, changes, me) {
  const now = new Date().toISOString();
  const list = [...issue.scenarios];
  const ids = changes.map((g) => {
    const fresh = normaliseScenario({ ...g, id: g.id || undefined, status: 'draft', updatedAt: now, updatedBy: me }, now);
    const i = list.findIndex((s) => s.id === fresh.id);
    if (i >= 0) list[i] = fresh;
    else list.push(fresh);
    return fresh.id;
  });
  const { scenarios, replaced } = compareVersions(issue.scenarios, list);
  const value = toPropertyValue(scenarios); // stops here if they won't fit
  for (const was of replaced) {
    const name = historyKey(was.id);
    if (!name) continue;
    const before = (await jira.readProperty(issue.key, name))?.versions;
    await jira.saveProperty(issue.key, name, { v: 1, versions: addVersion(before, was) });
  }
  await jira.saveProperty(issue.key, SCENARIOS, value);
  if (wordsChanged(issue.scenarios, scenarios)) {
    const team = fromTeamValue(await jira.readProperty(issue.key, TEAM));
    if (team.ready.length) await jira.saveProperty(issue.key, TEAM, toTeamValue({ ...team, ready: [] }));
  }
  // The change came from Git, so nobody has seen it in Jira yet: tell everyone who asked.
  // (Jira itself leaves out the token's owner, unless their Jira settings ask for emails about their own changes.)
  const news = describeChanges(issue.scenarios, scenarios);
  const people = news.length ? followersOf(await jira.readProperty(issue.key, FOLLOW).catch(() => null)) : [];
  const email = changeEmail(issue.key, news, people, null);
  if (email) await jira.notify(issue.key, email);
  return ids;
}

/** Tell the people in Jira about conflicts, or clear the note once they're settled. */
async function saveConflicts(jira, issue, conflicts) {
  const plain = (list) => JSON.stringify(list.map(({ at, body, type, tags, lang, ...c }) => c));
  if (plain(issue.conflicts) === plain(conflicts)) return;
  const at = new Date().toISOString();
  let items = conflicts.map((c) => ({ ...c, at }));
  const build = () => ({ v: 1, conflicts: items.length, items });
  // Too long to store: name the scenarios and leave their Git wording in Git.
  if (Buffer.byteLength(JSON.stringify(build())) > MAX_SYNC_BYTES) items = items.map(({ body, ...c }) => c);
  await jira.saveProperty(issue.key, SYNC, build());
}

/** Read the remembered fingerprints. A damaged file stops the run: guessing could overwrite someone's work. */
export function readState(text) {
  if (text == null) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // handled below
  }
  if (value?.v !== 1 || typeof value.issues !== 'object' || !value.issues) {
    throw new Error(`${STATE_FILE} is damaged, perhaps by a merge. Restore it from Git's history. Nothing was changed.`);
  }
  return value.issues;
}

export function writeState(issues) {
  const sorted = Object.fromEntries(Object.entries(issues).filter(([, v]) => Object.keys(v).length).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
  return `${JSON.stringify({ v: 1, note: 'Used by FeatureCraft to see which side changed. Please do not edit or delete.', issues: sorted }, null, 1)}\n`;
}

/**
 * files: Map of issue key to file text. issues: what a Jira search found. Returns the new files and fingerprints.
 * Jira is written here. The caller writes the files afterwards: if that fails, both sides already match next time.
 */
export async function twoWay({ jira, issues, files, state, onlyApproved }) {
  const found = new Map(issues.map((i) => [i.key, i]));
  const out = { files: new Map(), state: {}, conflicts: [], warnings: [], toJira: [], toGit: 0 };
  let me;
  for (const key of [...new Set([...found.keys(), ...files.keys(), ...Object.keys(state)])]) {
    const text = files.get(key) ?? null;
    const plan = (issue) => planIssue({ key, issue, text, state: state[key], onlyApproved });
    let issue = found.get(key);
    let p = issue && plan(issue);
    const settled = p && !p.toJira.length && !p.conflicts?.length && p.text === text && !issue.conflicts.length;
    if (!settled) {
      // Jira's search can lag behind, so read the issue itself before acting on a difference.
      issue = await jira.readIssue(key);
      p = plan(issue);
    }
    try {
      if (p.toJira.length) {
        me ??= await jira.me();
        const ids = await saveToJira(jira, issue, p.toJira, me);
        p.toJira.forEach((g, i) => {
          p.state[ids[i]] = { title: g.title, ...fingerprint(g) };
          out.toJira.push(`${key}: ${g.title}`);
        });
      }
    } catch (e) {
      if (e.stop) throw e;
      out.warnings.push(`${key}: changes from Git weren't saved. ${e.message}`);
      p = { ...p, text, state: state[key] ?? {}, conflicts: null, counts: {} };
    }
    if (issue && p.conflicts) {
      try {
        await saveConflicts(jira, issue, p.conflicts);
      } catch (e) {
        if (e.stop) throw e;
        out.warnings.push(`${key}: couldn't show the conflict in Jira. ${e.message}`);
      }
    }
    out.conflicts.push(...(p.conflicts ?? []).map((c) => ({ key, title: c.title, deleted: Boolean(c.deleted) })));
    out.warnings.push(...p.warnings);
    out.toGit += p.counts.toGit ?? 0;
    if (p.text !== null) out.files.set(key, p.text);
    out.state[key] = p.state;
  }
  return out;
}
