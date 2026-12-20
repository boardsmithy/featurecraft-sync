// Entry point for GitHub Actions.
import { appendFile } from 'node:fs/promises';
import { runJob } from './run.mjs';

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`];
const token = input('api-token');
if (token) console.log(`::add-mask::${token}`);
const escape = (text) => String(text).replace(/%/g, '%25').replace(/\r?\n/g, ' ');
// Titles from Jira and Git are printed too, so a line may never start a GitHub command of its own.
const plain = (text) => String(text).replace(/\r?\n/g, ' ').replace(/^(\s*)::/, '$1: :');

const { ok, changed, summary } = await runJob(
  {
    mode: input('mode'),
    site: input('site'),
    email: input('email'),
    token,
    scoped: input('scoped-token'),
    projects: input('projects'),
    folder: input('folder'),
    onlyApproved: input('only-approved'),
    allowEmpty: input('allow-empty'),
    reports: input('reports'),
    browser: input('browser'),
    runUrl: process.env.GITHUB_RUN_ID && `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    workspace: process.env.GITHUB_WORKSPACE,
  },
  {
    info: (text) => console.log(plain(text)),
    warn: (text) => console.log(`::warning title=FeatureCraft::${escape(text)}`),
    error: (text) => console.log(`::error title=FeatureCraft::${escape(text)}`),
  },
);
if (ok && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\nsummary=${summary}\n`);
if (!ok) process.exitCode = 1;
