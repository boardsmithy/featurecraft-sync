// Runs one job and reports it. Shared by GitHub Actions (main.mjs) and other CI services (ci.mjs).
import { sendResults, sync, syncTwoWay } from './sync.mjs';

const MODES = ['sync', 'two-way', 'results'];
const list = (names) => `${names.slice(0, 20).join('; ')}${names.length > 20 ? ` and ${names.length - 20} more` : ''}`;

/** say: { info, warn, error }. Returns { ok, changed, summary }. */
export async function runJob(options, say) {
  try {
    const mode = options.mode?.trim() || 'sync';
    if (!MODES.includes(mode)) throw new Error(`"mode" must be ${MODES.slice(0, -1).join(', ')} or ${MODES.at(-1)}.`);
    if (mode === 'results') {
      const r = await sendResults(options);
      const summary = `${r.passed} passed, ${r.failed} failed, ${r.notrun} not finished`;
      say.info(`Saved in Jira: ${summary}`);
      if (r.unmatched.length) say.warn(`No matching Jira scenario for: ${list(r.unmatched)}`);
      return { ok: true, changed: false, summary };
    }
    const r = await (mode === 'two-way' ? syncTwoWay : sync)(options);
    let summary = `${r.added.length} added, ${r.updated.length} updated, ${r.removed.length} removed (${r.total} feature files in total)`;
    if (mode === 'two-way') summary += `, ${r.toJira.length} saved in Jira as drafts, ${r.conflicts.length} changed on both sides`;
    say.info(summary);
    for (const kind of ['added', 'updated', 'removed']) for (const name of r[kind]) say.info(`  ${kind}: ${name}`);
    for (const name of r.toJira ?? []) say.info(`  saved in Jira as a draft: ${name}`);
    for (const c of r.conflicts ?? []) {
      say.warn(
        `${c.key}: "${c.title}" was ${c.deleted ? 'deleted in Jira but changed in Git' : 'changed in Jira and in Git'}. Nothing was overwritten. Open ${c.key} in Jira and choose which wording to keep.`,
      );
    }
    for (const w of (r.warnings ?? []).slice(0, 50)) say.warn(w);
    if (r.warnings?.length > 50) say.warn(`And ${r.warnings.length - 50} more warnings.`);
    return { ok: true, changed: r.changed, summary };
  } catch (e) {
    say.error(e.cause?.message ? `${e.message} (${e.cause.message})` : e.message);
    return { ok: false, changed: false, summary: '' };
  }
}
