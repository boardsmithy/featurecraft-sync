// Keeps FeatureCraft scenarios in Jira and .feature files in step. Plain Node, no dependencies.
// "sync" only reads from Jira. "two-way" also saves wording changed in Git, as drafts (see twoway.mjs).
// "results" writes one thing: the "featurecraft-results" property on issues that have matching scenarios.
import { glob, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normaliseScenario, toFeatureFile } from './gherkin.mjs';
import { browserName, matchResults, parseReport, toResultsValue } from './results.mjs';
import { ONE_WAY_MARKER, STATE_FILE, TWO_WAY_MARKER, readState, twoWay, writeState } from './twoway.mjs';

const PROPERTY = 'featurecraft-scenarios';
const RESULTS = 'featurecraft-results';
const SYNC = 'featurecraft-sync';
const PROJECT_RE = /^[A-Z][A-Z0-9_]+$/;
const FILE_RE = /^([A-Z][A-Z0-9_]+)-\d+\.feature$/;
export const MARKER = ONE_WAY_MARKER;

export function parseOptions(input) {
  const site = String(input.site ?? '').trim();
  let url;
  try {
    url = new URL(site);
  } catch {
    throw new Error('"site" must be your full Jira address, for example https://your-team.atlassian.net');
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('"site" must start with https://');
  const email = String(input.email ?? '').trim();
  const token = String(input.token ?? '').trim();
  if (!email || !token) throw new Error('"email" and "api-token" are both needed. Check that your secrets are set.');
  const projects = [...new Set(String(input.projects ?? '').split(/[\s,]+/).filter(Boolean).map((p) => p.toUpperCase()))];
  if (!projects.length) throw new Error('"projects" needs at least one Jira project key, for example SHOP');
  for (const p of projects) if (!PROJECT_RE.test(p)) throw new Error(`"${p}" is not a Jira project key.`);
  return {
    origin: url.origin,
    email,
    token,
    projects,
    scoped: isTrue(input.scoped, false, 'scoped-token'),
    onlyApproved: isTrue(input.onlyApproved, true, 'only-approved'),
    allowEmpty: isTrue(input.allowEmpty, false, 'allow-empty'),
    folder: String(input.folder || 'features/jira').trim(),
    workspace: input.workspace || process.cwd(),
  };
}

function isTrue(value, fallback, name) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`"${name}" must be true or false.`);
}

export function jiraClient(options, { fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let base = options.scoped ? null : options.origin;
  const auth = 'Basic ' + Buffer.from(`${options.email}:${options.token}`).toString('base64');

  async function call(pathname, body, method = body ? 'POST' : 'GET') {
    if (!base) {
      // Tokens with scopes only work through Atlassian's API gateway.
      const res = await fetch(`${options.origin}/_edge/tenant_info`, { redirect: 'error' });
      const cloudId = res.ok ? (await res.json()).cloudId : null;
      if (!/^[0-9a-f-]{36}$/i.test(String(cloudId))) throw new Error(`Couldn't find a Jira site at ${options.origin}.`);
      base = `https://api.atlassian.com/ex/jira/${cloudId}`;
    }
    for (let attempt = 1; ; attempt += 1) {
      const res = await fetch(base + pathname, {
        method,
        // Never follow a redirect: it could carry the token to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const wait = Number(res.headers.get('retry-after'));
        await sleep(Math.min(wait > 0 ? wait * 1000 : 1000 * 2 ** attempt, 60000));
        continue;
      }
      return res;
    }
  }

  async function checkAccess(projectKey) {
    // Jira can answer a search with "no results" when the token is wrong, so
    // check the project first. Otherwise a bad token would look like "delete everything".
    const res = await call(`/rest/api/3/project/${projectKey}`);
    if (res.ok) return;
    if (res.status === 401) throw new Error('Jira rejected the email or API token. It may be wrong or expired.');
    if (res.status === 403 || res.status === 404) {
      throw new Error(`This account can't see the Jira project ${projectKey}, or the token is wrong or expired.`);
    }
    throw new Error(`Jira answered ${res.status} when opening project ${projectKey}.`);
  }

  async function readProject(projectKey) {
    await checkAccess(projectKey);
    const issues = [];
    let nextPageToken;
    do {
      const res = await call('/rest/api/3/search/jql', {
        jql: `project = "${projectKey}" AND issue.property[${PROPERTY}].count > 0 ORDER BY key ASC`,
        fields: ['summary'],
        properties: [PROPERTY, RESULTS, SYNC],
        maxResults: 100,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      if (!res.ok) throw new Error(`Jira answered ${res.status} when searching project ${projectKey}.`);
      const page = await res.json();
      if (!Array.isArray(page.issues)) throw new Error('Jira sent an answer this tool does not understand.');
      for (const issue of page.issues) {
        issues.push(toIssue(issue));
      }
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
    return issues;
  }

  const toIssue = (issue) => {
    const list = (value) => (Array.isArray(value) ? value : []);
    return {
      key: issue.key,
      summary: issue.fields?.summary ?? '',
      scenarios: list(issue.properties?.[PROPERTY]?.scenarios),
      results: list(issue.properties?.[RESULTS]?.results),
      conflicts: list(issue.properties?.[SYNC]?.items),
    };
  };

  const failure = (message, stop) => Object.assign(new Error(message), { stop });

  /** One issue as it is right now, or null when it's gone, moved or hidden from this account. */
  async function readIssue(issueKey) {
    const res = await call(`/rest/api/3/issue/${issueKey}?fields=summary&properties=${[PROPERTY, RESULTS, SYNC].join(',')}`);
    if (res.status === 404) return null;
    if (!res.ok) throw failure(`Jira answered ${res.status} when reading ${issueKey}.`, true);
    const issue = await res.json();
    return issue.key === issueKey ? toIssue(issue) : null;
  }

  async function readProperty(issueKey, name) {
    const res = await call(`/rest/api/3/issue/${issueKey}/properties/${name}`);
    if (res.status === 404) return null;
    if (!res.ok) throw failure(`Jira answered ${res.status} when reading ${issueKey}.`, true);
    return (await res.json()).value;
  }

  async function saveProperty(issueKey, name, value) {
    const res = await call(`/rest/api/3/issue/${issueKey}/properties/${name}`, value, 'PUT');
    if (res.ok) return;
    if ([401, 403, 404].includes(res.status)) throw failure(`This account can't edit ${issueKey}, or the token isn't allowed to write to Jira.`, res.status === 401);
    throw failure(`Jira answered ${res.status} when saving ${issueKey}.`);
  }

  /** Who this token belongs to, for the history. Some tokens with scopes can't ask, and that's fine. */
  async function me() {
    const res = await call('/rest/api/3/myself');
    return res.ok ? ((await res.json()).accountId ?? null) : null;
  }

  /** Ask Jira to email people. The change is already saved, so a problem here never stops the sync. */
  async function notify(issueKey, email) {
    const res = await call(`/rest/api/3/issue/${issueKey}/notify`, email, 'POST').catch(() => null);
    return Boolean(res?.ok);
  }

  return { notify, readProject, readIssue, readProperty, saveProperty, me, saveResults: (key, value) => saveProperty(key, RESULTS, value) };
}

export function buildFiles(issues, onlyApproved) {
  const files = new Map();
  for (const issue of issues) {
    const name = `${issue.key}.feature`;
    if (!FILE_RE.test(name)) throw new Error('Jira sent an unexpected issue key.');
    const scenarios = issue.scenarios.filter((s) => s && (!onlyApproved || s.status === 'approved')).map((s) => normaliseScenario(s));
    if (!scenarios.length) continue;
    files.set(name, `${MARKER}\n${toFeatureFile({ issueKey: issue.key, summary: issue.summary, scenarios })}`);
  }
  return files;
}

/** The output folder, checked to be inside the repository even through symlinks. */
async function safeFolder(workspace, folder) {
  const root = await realpath(workspace);
  const target = path.resolve(root, folder);
  const inside = (p) => p.startsWith(root + path.sep) && !path.relative(root, p).split(path.sep).includes('.git');
  if (!inside(target)) throw new Error('"folder" must be a folder inside the repository.');
  await mkdir(target, { recursive: true });
  if (!inside(await realpath(target))) throw new Error('"folder" must not link to a place outside the repository.');
  return target;
}

/** Make the folder match `files`. Only files this tool wrote, for these projects, are changed or removed. */
export async function writeFiles({ workspace, folder, projects, files, allowEmpty }) {
  const dir = await safeFolder(workspace, folder);
  const existing = new Map();
  for (const name of await readdir(dir)) {
    const m = FILE_RE.exec(name);
    if (!m || !projects.includes(m[1])) continue;
    const full = path.join(dir, name);
    const ours = (await lstat(full)).isFile() ? (await readFile(full, 'utf8')).replace(/\r\n/g, '\n') : '';
    existing.set(name, { text: ours, ours: ours.startsWith(MARKER) || ours.startsWith(TWO_WAY_MARKER) });
  }
  const clash = [...files.keys()].filter((n) => existing.has(n) && !existing.get(n).ours);
  if (clash.length) {
    throw new Error(`${clash.join(', ')} already exists and wasn't made by this sync. Move or rename it, or choose another folder.`);
  }
  const stale = [...existing].filter(([n, f]) => f.ours && !files.has(n)).map(([n]) => n);
  if (!files.size && stale.length && !allowEmpty) {
    throw new Error(
      `Jira returned no scenarios, which would remove all ${stale.length} synced file(s). Nothing was changed. If that's right, set allow-empty to true.`,
    );
  }
  const result = { added: [], updated: [], removed: [] };
  for (const [name, text] of files) {
    const before = existing.get(name);
    if (before?.text === text) continue;
    await writeFile(path.join(dir, name), text);
    (before ? result.updated : result.added).push(name);
  }
  for (const name of stale) {
    await rm(path.join(dir, name));
    result.removed.push(name);
  }
  return result;
}

export async function sync(input, deps) {
  const options = parseOptions(input);
  const jira = jiraClient(options, deps);
  // Read everything before writing anything, so a failure half way changes nothing.
  const issues = [];
  for (const p of options.projects) issues.push(...(await jira.readProject(p)));
  const files = buildFiles(issues, options.onlyApproved);
  const result = await writeFiles({ ...options, files });
  return { ...result, total: files.size, changed: result.added.length + result.updated.length + result.removed.length > 0 };
}

/** Keep Jira and the folder in step in both directions. */
export async function syncTwoWay(input, deps) {
  const options = parseOptions(input);
  const jira = jiraClient(options, deps);
  const dir = await safeFolder(options.workspace, options.folder);
  const files = new Map();
  for (const name of await readdir(dir)) {
    const m = FILE_RE.exec(name);
    if (!m || !options.projects.includes(m[1])) continue;
    if (!(await lstat(path.join(dir, name))).isFile()) throw new Error(`${name} must be a normal file, not a link or folder.`);
    files.set(name.slice(0, -'.feature'.length), await readFile(path.join(dir, name), 'utf8'));
  }
  const statePath = path.join(dir, STATE_FILE);
  const info = await lstat(statePath).catch(() => null);
  if (info && !info.isFile()) throw new Error(`${STATE_FILE} must be a normal file.`);
  const stateText = info ? await readFile(statePath, 'utf8') : null;
  const all = readState(stateText);
  const listed = ([key]) => options.projects.includes(key.replace(/-\d+$/, ''));
  const state = Object.fromEntries(Object.entries(all).filter(listed));
  const issues = [];
  for (const p of options.projects) issues.push(...(await jira.readProject(p)));
  if (!issues.length && Object.keys(state).length && !options.allowEmpty) {
    throw new Error("Jira returned no scenarios, which would remove every synced scenario. Nothing was changed. If that's right, set allow-empty to true.");
  }
  const r = await twoWay({ jira, issues, files, state, onlyApproved: options.onlyApproved });
  const result = { added: [], updated: [], removed: [], conflicts: r.conflicts, warnings: r.warnings, toJira: r.toJira, total: r.files.size };
  for (const [key, text] of r.files) {
    if (files.get(key) === text) continue;
    await writeFile(path.join(dir, `${key}.feature`), text);
    result[files.has(key) ? 'updated' : 'added'].push(`${key}.feature`);
  }
  for (const key of files.keys()) {
    if (r.files.has(key)) continue;
    await rm(path.join(dir, `${key}.feature`));
    result.removed.push(`${key}.feature`);
  }
  const nextState = writeState({ ...Object.fromEntries(Object.entries(all).filter((e) => !listed(e))), ...r.state });
  if (nextState !== stateText) await writeFile(statePath, nextState);
  result.changed = nextState !== stateText || result.added.length + result.updated.length + result.removed.length > 0;
  return result;
}

/**
 * Save one issue's results. Jobs for several browsers often finish together, and each one saves the whole list, so
 * check that this job's results are really there and add them again if another job saved over them.
 */
async function saveResults(jira, issue, results, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (!results.some((r) => r.on)) return jira.saveResults(issue.key, toResultsValue(issue.scenarios, issue.results, results));
  const read = async () => (await jira.readProperty(issue.key, RESULTS))?.results ?? [];
  const saved = (list) => results.every((r) => r.on.every((b) => list.find((x) => x.id === r.id)?.on?.some((x) => x.name.toLowerCase() === b.name.toLowerCase() && x.at >= b.at)));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await jira.saveResults(issue.key, toResultsValue(issue.scenarios, await read(), results));
    await sleep(500 + Math.random() * 1500);
    if (saved(await read())) return undefined;
  }
  throw new Error(`Other jobs kept saving results on ${issue.key} at the same time. Run this job again.`);
}

/** Turn names with wildcards, such as reports/*.json, into the files they match. */
async function expand(names, root) {
  const files = [];
  for (const name of names) {
    if (!/[*?[\]{}]/.test(name) || (await stat(path.resolve(root, name)).catch(() => null))) {
      files.push(name);
      continue;
    }
    const found = [];
    for await (const f of glob(name, { cwd: root, exclude: (f) => String(f.name ?? f).split(path.sep).includes('node_modules') })) found.push(f);
    if (!found.length) throw new Error(`No report matches ${name}. Run your tests before this step.`);
    files.push(...found.sort());
  }
  return [...new Set(files)];
}

/** Read Cucumber JSON reports from the repository and save each scenario's last result in Jira. */
export async function sendResults(input, deps) {
  const options = parseOptions(input);
  const names = String(input.reports ?? '').split(/[\n,]+/).map((n) => n.trim()).filter(Boolean);
  if (!names.length) throw new Error('"reports" needs the path of your Cucumber JSON report, for example reports/cucumber.json');
  const root = await realpath(options.workspace);
  const entries = [];
  for (const name of await expand(names, root)) {
    const file = await realpath(path.resolve(root, name)).catch(() => null);
    if (!file) throw new Error(`Couldn't find the report ${name}. Run your tests before this step.`);
    if (!file.startsWith(root + path.sep)) throw new Error('"reports" must be files inside the repository.');
    try {
      entries.push(...parseReport(await readFile(file, 'utf8')));
    } catch (e) {
      throw new Error(`${name}: ${e.message}`);
    }
  }
  if (!entries.length) throw new Error('The report has no scenarios in it.');
  const jira = jiraClient(options, deps);
  const issues = [];
  for (const p of options.projects) issues.push(...(await jira.readProject(p)));
  const browser = browserName(input.browser);
  if (browser) for (const e of entries) e.on = browser;
  const at = new Date().toISOString();
  const found = new Set();
  const total = { passed: 0, failed: 0, notrun: 0 };
  for (const issue of issues) {
    const mine = entries.filter((e) => e.keys.includes(issue.key));
    const { results, unmatched } = matchResults(issue.scenarios, mine, at, input.runUrl);
    if (!results.length) continue;
    await saveResults(jira, issue, results, deps?.sleep);
    for (const r of results) total[r.status] += 1;
    for (const e of mine) if (!unmatched.includes(e)) found.add(e);
  }
  return { ...total, unmatched: [...new Set(entries.filter((e) => !found.has(e)).map((e) => e.title))] };
}
