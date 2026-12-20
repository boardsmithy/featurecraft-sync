# FeatureCraft sync for GitHub

For teams that use **FeatureCraft for Jira**, by [BoardSmithy](https://boardsmithy.com/featurecraft/). FeatureCraft isn't on the
Atlassian Marketplace yet. GitLab and Bitbucket are coming soon.

Saves your team's approved FeatureCraft scenarios as `.feature` files in your repository, once an hour or
whenever you run it. It runs in **your** GitHub, and nothing is sent to BoardSmithy. Normally it
only reads from Jira. With two-way sync you can edit the files in Git too. It can also send your test results to Jira, so each scenario shows whether its last test passed.

## Set it up on GitHub (about 10 minutes)

1. **Create an Atlassian API token** at https://id.atlassian.com/manage-profile/security/api-tokens, ideally from an
   account that can only view the projects you want to sync. For tighter security choose **Create API token with
   scopes**, pick Jira and the `read:jira-work` scope, and add `scoped-token: true` to the settings below.
2. **Save two secrets** in your GitHub repository under **Settings > Secrets and variables > Actions**:
   `JIRA_EMAIL` and `JIRA_API_TOKEN`. Never put the token in the workflow file.
3. **Copy** `examples/featurecraft-sync.yml` to `.github/workflows/featurecraft-sync.yml` on your default branch, and
   change `site`, `projects` and, if you like, `folder` (in both places it appears).
4. On the **Actions** tab open **Sync scenarios from Jira** and click **Run workflow**.

## Settings

| Setting | Meaning | Default |
| --- | --- | --- |
| `mode` | `sync` saves scenarios to Git, `two-way` also saves Git changes in Jira, `results` sends a test report to Jira | `sync` |
| `reports` | For `results`: your Cucumber JSON report. Separate several with commas, or use a wildcard such as `reports/*.json` | |
| `browser` | For `results`: the browser or device of this run, such as `Safari`. Each one keeps its own result | |
| `site` | Your Jira address | needed |
| `projects` | Project keys, separated by commas | needed |
| `email`, `api-token` | The Atlassian account and token, from secrets | needed |
| `scoped-token` | `true` if the token was created with scopes | `false` |
| `folder` | Where the files go | `features/jira` |
| `only-approved` | `false` to include drafts | `true` |
| `allow-empty` | `true` to let a run remove every synced file | `false` |

## How it behaves

- One file per issue, for example `SHOP-12.feature`. With `mode: sync` it goes one way, from Jira to Git: edit scenarios in Jira.
- If a scenario is edited in Jira it goes back to Draft, so it leaves Git until someone approves it again.
- It only changes or removes files it made, in the projects you list. If a file with the same name already exists,
  it stops and tells you.
- If the token expires, Jira can't be reached or Jira returns no scenarios, the run fails and no files change.
- Anyone who can read the repository can read the synced scenarios, even if they have no access to Jira.

## Two-way sync

Set `mode: two-way` to edit scenarios in Jira or in Git. The account needs permission to edit the issues, and a token
with scopes also needs `write:jira-work`.

| What changed since the last run | What happens |
| --- | --- |
| Only Jira | Git gets the new wording, once it's approved (or at once with `only-approved: false`) |
| Only Git | Jira gets the new wording as a **draft**. The old wording stays in History and Ready votes start again |
| **Both** | **Nothing is overwritten.** The run shows a warning, and the issue in Jira shows both wordings with a button for each |
| A scenario shown on several issues in Jira | It appears once, in the file of the issue it comes from |
| A new scenario in the file | It's added to the issue as a draft |
| A scenario deleted in Jira | It's removed from the file. If it was also changed in Git, you're asked first |
| A scenario or file deleted in Git | It's put back, with a warning. Delete scenarios in Jira |

- Commit `.featurecraft-sync.json` with the files. It's how the sync knows which side changed. Don't edit it. If a merge
  damages it, the run stops until you restore it.
- Moving from `mode: sync`: on the first two-way run Jira's wording wins one last time, then both sides count.
- To add scenarios for an issue that has no file, create `SHOP-12.feature` in the folder. Its Feature and scenarios
  may not carry another issue's key.
- A `Background` stays in the file. In Jira, each scenario starts with its steps. If you change the Background in Git, all
  the issue's scenarios become drafts. If someone changes those first steps on a scenario in Jira, it isn't sent to Git
  and the run says why.
- Files with `Rule`, more than one `Feature` or two scenarios with the same title are left alone, with a
  warning that says why. So is a scenario with a mistake in it.
- Comments you add in a file stay, unless that scenario's wording is later replaced from Jira.
- Only the branch the job runs on is synced, so changes on other branches reach Jira after they're merged.
- The history in Jira names the owner of the API token, not the author of the commit.

## Other languages

Scenarios in any of Gherkin's languages are synced with a `# language:` line at the top of the file. All
scenarios on one issue share one language.

## Show test results in Jira

For a complete workflow, copy `examples/featurecraft-tests.yml`. Or run your tests on the synced files, have the test tool
write a Cucumber JSON report, and add this step after them:

```yaml
- name: Send test results to Jira
  if: ${{ !cancelled() }} # also when a test failed
  uses: boardsmithy/featurecraft-sync@v1
  with:
    mode: results
    reports: reports/*.json
    site: https://your-team.atlassian.net
    projects: SHOP
    email: ${{ secrets.JIRA_EMAIL }}
    api-token: ${{ secrets.JIRA_API_TOKEN }}
```

- The account needs permission to edit the issues. A token with scopes also needs `write:jira-work`.
- Each result links to the run it came from. Anyone who can view the issue sees that address, but needs access to the
  repository to open it.
- Send results from your main branch only. Results from other branches would replace its results in Jira.
- To keep a separate result for each browser or device, add `browser: Safari` to the step. Without it, the report replaces
  the earlier results. Reports that already name a browser or device are read by themselves.
- Each test is matched by its issue key tag and its title, so don't rename scenarios in Git.
- The name of the failed step and the first 300 characters of its error are saved on the Jira issue. Anyone who can
  view the issue can read them, so keep secrets out of error messages.

How to write the report: cucumber-js `--format json:reports/cucumber.json`, Cucumber-JVM `--plugin json:reports/cucumber.json`,
Behave `-f json -o reports/cucumber.json`, pytest-bdd `--cucumberjson=reports/cucumber.json`.

## Need help?

Email support@boardsmithy.com. Never send us your API token.

## Good to know

- If your default branch is protected, GitHub may refuse the push. Use an unprotected branch or open a pull request.
- GitHub doesn't start other "on push" workflows for commits made this way. To run your tests after a sync, add them
  as later steps in the same workflow or give them their own schedule.
- API tokens expire. GitHub shows the run as failed when that happens; create a new token and update the secret.

## Licence

This add-on is free to use, change and share under the [MIT licence](LICENSE). The licence covers this add-on only, not the
FeatureCraft app for Jira.

Atlassian and Jira are trademarks of Atlassian. GitHub is a trademark of GitHub, Inc. BoardSmithy is not part of either.
