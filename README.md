# Atlassian Forge for Orca

![The Forge panel](images/cover.png)

A sidebar panel for deploying [Atlassian Forge](https://developer.atlassian.com/platform/forge/)
apps from [Orca](https://github.com/stablyai/orca). It runs the Forge CLI you already have.

- **Account**: shows who the Forge CLI is logged in as. Log in with your email and an API token,
  or log out.
- **App**: finds `manifest.yml` in the workspace, up to three folders down, and lets you switch
  between apps in a monorepo. Shows the branch and the uncommitted files, because a deploy
  includes them.
- **Deploy to**: the app's environments. The selected one is the deploy target. It is shown
  again above the Deploy button, colored by type: green for development, amber for staging, red
  for production.
- **Installed on**: the sites that have the selected environment's version, and whether they are
  up to date. Install on a new site, upgrade or uninstall.
- **Deploy**: also upgrades the environment's outdated sites afterwards, unless you turn that off
  above the button. Runs with a live log that you can cancel. Production asks for confirmation. A
  desktop notification tells you when it finishes.

## How Forge deploys

`forge deploy` always lints, bundles and uploads the **whole app** to one **environment**. There
is no way to deploy single files. `forge install` then puts that environment's version on a
**site**, for one Atlassian app such as Jira or Confluence.

After the first install, sites get compatible deploys automatically. A version that needs new
permissions has to be approved for each site. The panel does that right after a deploy with
`forge install --upgrade`, for every outdated site of that environment. With the checkbox off, or
if a site fails, the site shows as outdated with its own **Upgrade** button.

## How the target is checked

The panel sends the app id and the environment's id, name and type with every action. Right
before running the command, the worker reads `manifest.yml` and the environment list again and
runs nothing if any of them differ. For upgrades and uninstalls it checks the installation too.
Without this check, `forge deploy --non-interactive` would create a missing environment.

## Requirements

- Orca 1.4.248 or later, with plugins turned on.
- [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/):
  `npm install -g @forge/cli`. The plugin is written against version 16.2.0. If it does not find
  `forge`, set the full path in Settings → Plugins → Atlassian Forge → *Forge CLI path*.
- An app that is already registered (`forge create` or `forge register`), so that `manifest.yml`
  has an app id.
- An [Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens) if the CLI
  is not logged in yet.

## Install

From a folder: Orca → Settings → Plugins → **Development folders…** → add this folder, then review
and enable it. Orca asks to approve the worker, which runs `forge` and `git` on your machine.

From Git: `orca plugin install <owner>/orca-forge-plugin`, or use this repository's URL on the
Plugins page.

Open the **Forge** panel (cloud icon) in the sidebar.

## Commands it runs

Every command also gets `--non-interactive`.

| Panel action | Command (run in the app folder) |
| --- | --- |
| Account | `forge whoami` |
| Log in | `forge login --email <email> --read-token`, with the token on standard input |
| Log out | `forge logout` |
| Environments | `forge environments list --json` |
| Installations | `forge install list --json` |
| Deploy | `forge deploy --environment <name>` |
| Install | `forge install --environment <name> --site <site> --product <app> --confirm-scopes` |
| Upgrade, also after a deploy | the install command with `--upgrade` |
| Uninstall | `forge uninstall --installation-id <id> --environment <name>` |

The plugin does not store the token. The Forge CLI keeps it, as it does for a login in a terminal.

## Limits

- Installing and upgrading approve the app's permissions (`--confirm-scopes`). The panel does not
  list them first; the log does.
- If your app's front end has its own build step, run it before you deploy.
- When a deploy needs an answer or an approval, it fails with the CLI's message. Run it from a
  terminal then.
- Upgrading apps that are installed in a unit instead of a site is not supported.
- Only workspaces on this machine (not SSH or WSL hosts).

## Development

```sh
npm test   # worker requests against a fake forge, output parsing and Git status
```

- `worker/forge.mjs` runs the CLI and shapes its output, `worker/project.mjs` finds apps and reads
  Git, `worker/main.mjs` answers the panel and runs jobs.
- `panel/` is plain HTML, CSS and JavaScript without a build step.
