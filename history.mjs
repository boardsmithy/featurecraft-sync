// Earlier versions of a scenario. The current version is the scenario itself.
export const MAX_VERSIONS = 10; // including the current one
const MAX_HISTORY_BYTES = 30000; // Jira issue properties are capped at 32 KB.

const content = (s) => JSON.stringify([s.title, s.type, s.tags ?? [], s.body, s.lang ?? 'en']);
export const sameContent = (a, b) => content(a) === content(b);

/** The property that holds one scenario's earlier versions, or null for an id we didn't make. */
export const historyKey = (id) => (/^[\w-]{1,64}$/.test(String(id)) ? `featurecraft-history-${id}` : null);

/** Put the version being replaced first, and drop the oldest ones that no longer fit. */
export function addVersion(versions, old) {
  const { title, type, tags, body, lang } = old;
  const entry = { title, type, tags, body, ...(lang && { lang }), at: old.updatedAt ?? null, by: old.updatedBy ?? null };
  const list = Array.isArray(versions) ? versions : [];
  // A save that failed half way may have recorded this version already.
  const repeat = list[0] && list[0].at === entry.at && sameContent(list[0], entry);
  let next = (repeat ? list : [entry, ...list]).slice(0, MAX_VERSIONS - 1);
  const size = () => new TextEncoder().encode(JSON.stringify({ v: 1, versions: next })).length;
  while (next.length > 1 && size() > MAX_HISTORY_BYTES) next = next.slice(0, -1);
  return next;
}

/**
 * Compare an issue's scenarios before and after a change. Returns the replaced versions to record,
 * and gives scenarios whose text didn't change their earlier date and author back.
 */
export function compareVersions(before, after) {
  const old = new Map(before.map((s) => [s.id, s]));
  const replaced = [];
  const scenarios = after.map((s) => {
    const was = old.get(s.id);
    if (!was || was === s) return s;
    if (sameContent(was, s)) return { ...s, updatedAt: was.updatedAt, updatedBy: was.updatedBy ?? null };
    replaced.push(was);
    return s;
  });
  return { scenarios, replaced };
}

/**
 * Did someone else change or delete this scenario after the person opened it? `seen` is the updatedAt they were
 * looking at. Stops an approval landing on words the approver never read, and a save hiding a colleague's edit.
 */
export function changedSince(scenarios, id, seen) {
  const now = scenarios.find((s) => s.id === id);
  if (!now) return 'deleted';
  return (now.updatedAt ?? null) === (seen ?? null) ? null : 'changed';
}
