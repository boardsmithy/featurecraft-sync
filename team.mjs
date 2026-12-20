// Questions about an issue, and who says its scenarios are ready. Pure functions, so they can be tested.
import { browserName, combine } from './results.mjs';

export const MAX_QUESTIONS = 50;
export const MAX_QUESTION_LENGTH = 500;
const MAX_TEAM_BYTES = 30000; // Jira issue properties are capped at 32 KB.

const cut = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** What's stored on the issue, in a safe shape. The counts are there for Jira search. */
export function toTeamValue(team) {
  const questions = (Array.isArray(team?.questions) ? team.questions : []).filter((q) => q?.id && q.text);
  const ready = (Array.isArray(team?.ready) ? team.ready : []).filter((r) => r?.by);
  const value = { v: 1, openQuestions: questions.filter((q) => !q.resolvedAt).length, ready: ready.length, questions, votes: ready };
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_TEAM_BYTES) {
    throw new Error('This issue holds too much question text. Delete some old questions first.');
  }
  return value;
}

/** The stored value as the app uses it. */
export const fromTeamValue = (value) => ({
  questions: Array.isArray(value?.questions) ? value.questions : [],
  ready: Array.isArray(value?.votes) ? value.votes : [],
});

/** Returns { team } or { problem }. */
export function askQuestion(team, text, by, id, at = new Date().toISOString()) {
  const clean = cut(text, MAX_QUESTION_LENGTH + 1);
  if (!clean) return { problem: 'Type your question first.' };
  if (clean.length > MAX_QUESTION_LENGTH) return { problem: `Keep the question under ${MAX_QUESTION_LENGTH} characters.` };
  if (team.questions.length >= MAX_QUESTIONS) return { problem: `An issue can hold ${MAX_QUESTIONS} questions. Delete some old ones first.` };
  return { team: { ...team, questions: [...team.questions, { id, text: clean, by, at }] } };
}

/** Resolve a question, with an optional answer, or open it again. */
export function resolveQuestion(team, id, { resolved, answer }, by, at = new Date().toISOString()) {
  if (!team.questions.some((q) => q.id === id)) return { problem: 'That question no longer exists.' };
  const questions = team.questions.map((q) => {
    if (q.id !== id) return q;
    const { resolvedBy, resolvedAt, answer: old, ...open } = q;
    const text = cut(answer, MAX_QUESTION_LENGTH);
    return resolved ? { ...open, resolvedBy: by, resolvedAt: at, ...(text && { answer: text }) } : open;
  });
  return { team: { ...team, questions } };
}

export const deleteQuestion = (team, id) => ({ team: { ...team, questions: team.questions.filter((q) => q.id !== id) } });

/** Add or take back one person's vote. */
export function setReady(team, by, ready, at = new Date().toISOString()) {
  const others = team.ready.filter((r) => r.by !== by);
  return { team: { ...team, ready: ready ? [...others, { by, at }] : others } };
}

const words = (list) => JSON.stringify(list.map((s) => [s.id, s.title, s.type, s.tags ?? [], s.body]).sort());

/** Votes are for the exact words people read, so any change to the scenarios clears them. */
export const wordsChanged = (before, after) => words(before) !== words(after);

/** A test result someone entered by hand, in the same shape as one from a report. */
export function handResult({ id, status, note, on }, by, at = new Date().toISOString()) {
  if (status !== 'passed' && status !== 'failed') throw new Error('A result is either passed or failed.');
  const error = status === 'failed' ? cut(note, 300) : '';
  const result = { status, at, by, ...(error && { error }) };
  const name = browserName(on);
  return name ? combine(id, [{ name, ...result }]) : { id, ...result };
}
