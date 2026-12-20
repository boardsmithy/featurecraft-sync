// People who asked for an email when an issue's scenarios change. Pure functions, so they can be tested.
import { sameContent } from './history.mjs';

export const FOLLOW = 'featurecraft-follow';
export const MAX_FOLLOWERS = 50;
const MAX_LINES = 20;

export const followersOf = (value) => (Array.isArray(value?.people) ? value.people : []).filter((id) => typeof id === 'string' && id);

/** Returns { value } or { problem }. */
export function setFollower(value, id, follow) {
  const others = followersOf(value).filter((p) => p !== id);
  if (follow && others.length >= MAX_FOLLOWERS) return { problem: `${MAX_FOLLOWERS} people already get these emails, which is the most an issue can have.` };
  const people = follow ? [...others, id] : others;
  return { value: { v: 1, count: people.length, people } };
}

/** What happened to each scenario: [{ title, what }]. */
export function describeChanges(before, after) {
  const old = new Map(before.map((s) => [s.id, s]));
  const now = new Set(after.map((s) => s.id));
  const changes = [];
  for (const s of after) {
    const was = old.get(s.id);
    if (!was) changes.push({ title: s.title, what: 'was added' });
    else if (!sameContent(was, s)) changes.push({ title: s.title, what: s.status === 'approved' ? 'was changed' : 'was changed and needs approval' });
    else if (was.status !== s.status) changes.push({ title: s.title, what: s.status === 'approved' ? 'was approved' : 'went back to Draft' });
  }
  for (const s of before) if (!now.has(s.id)) changes.push({ title: s.title, what: 'was deleted' });
  return changes;
}

const html = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The request for Jira's own email service, or null when there's nobody to tell. `by`: who made the change. */
export function changeEmail(issueKey, changes, people, by) {
  const to = people.filter((id) => id !== by);
  if (!changes.length || !to.length) return null;
  const line = (c) => `"${c.title}" ${c.what}`;
  const lines = changes.slice(0, MAX_LINES).map(line);
  if (changes.length > MAX_LINES) lines.push(`And ${changes.length - MAX_LINES} more.`);
  const intro = `Scenarios on ${issueKey}:`;
  const stop = `You asked for these emails. To stop them, open ${issueKey}, go to Scenarios and click "Stop emailing me".`;
  return {
    subject: `${issueKey}: ${changes.length === 1 ? line(changes[0]) : `${changes.length} scenarios changed`}`.replace(/\s+/g, ' ').slice(0, 200),
    textBody: [intro, ...lines.map((l) => `- ${l}`), '', stop].join('\n'),
    htmlBody: `<p>${html(intro)}</p><ul>${lines.map((l) => `<li>${html(l)}</li>`).join('')}</ul><p>${html(stop)}</p>`,
    to: { users: to.map((accountId) => ({ accountId })) },
    // Someone who can no longer see the issue gets nothing.
    restrict: { permissions: [{ key: 'BROWSE' }] },
  };
}
