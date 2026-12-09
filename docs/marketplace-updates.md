# Updating your marketplace

[Get release updates](https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare). On GitHub, choose **Watch → Custom → Releases** to hear when a new version is available. [Read the release notes](https://github.com/SimpleThingsLtd/pando-marketplace-cloudflare/releases).

## Before the first update

Check your installed `release.json` for `buildFiles`. When upgrading from a release without that list, inspect the build entry point `examples/operator-ink/build-wallet.mjs`, the asset list `examples/cloudflare-marketplace/assets.mjs`, and the imports under `apps/api/src/ui/` (including `design-build.mjs`, `design-check.mjs`, `design-css.mjs` and `reserved-classes.mjs`). The earlier updater can omit these from its summary. The updated checker uses the build imports recorded in both release manifests.

Pushing a branch to a connected repository can run its code on your host before review. A branch build can receive production secrets if you have shared them with previews.

- **Vercel.** In your project's **Settings → Environment Variables**, scope production credentials, including the production database URL, to **Production** only. Check the scope of integration-provided variables too. Give **Preview** its own credentials or leave it without them. Verify that your production branch is the one you merge into. [Vercel environment variables](https://vercel.com/docs/environment-variables#environments) · [Vercel production branch](https://vercel.com/docs/git#production-branch)
- **Cloudflare Workers Builds.** Open your Worker's **Settings → Build → Branch control** and turn off **Enable Preview Builds**. Cloudflare says the older preview model uses production settings. Keep runtime secrets under **Settings → Variables and Secrets** and check **Settings → Build → Build variables and secrets** for credentials passed to build commands. [Cloudflare build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/#preview-builds) · [Cloudflare build and runtime secrets](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#environment-variables)

Review every workflow change locally before pushing an update branch. On a push, GitHub uses the workflow file from the pushed commit. [GitHub push event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#push)

## Engine, design and settings

The **engine** handles venue reads, orders, simulation, setup and wallet review. Updates replace engine files with the release versions. If you have edited an engine file, the manual updater stops and names it so you can review what would be replaced.

Cloudflare can commit its Worker name (`name`), account identifier (`account_id`) and the R2 bucket name for the `MEDIA` binding to `wrangler.jsonc`. Review the values against your Cloudflare dashboard and commit them. The check compares the rest of the configuration with the installed release. Routine updates carry these deployment values forward. A release that changes the Wrangler configuration itself requires the usual review of files that run. Other identifiers, including rate-limit namespaces, follow the engine-file rules. If the check reports an unrecognised edit, inspect the diff before using the replacement flags.

Your template includes a **design** under `themes/trader/` (Cloudflare) or `themes/plain/` (Vercel); its README links to the design guide. Updates apply new defaults to design files you left alone and try to merge changes into files you have edited.

Your **settings**, including your site name, collections, fee wallet, venues and design choice, live on your site. The update branch changes repository files only.

## Prepare and review an update

Commit or stash any staged, unstaged or new design files before running `npm run update` from your marketplace branch. Git includes untracked files with `git stash push --include-untracked -- themes/` and ignored files with `git stash push --all -- themes/`. The updater and check skip untracked `.DS_Store`, `Thumbs.db`, `desktop.ini` and files ending in `~`, `.swp` or `.swo` under `themes/`, whether or not Git ignores them. The updater uses the design in your latest commit. It fetches the latest final release as Git objects, checks the files against `release.json` and creates a local review branch while you stay on your own branch. It prints a `git diff` command and a summary. Run the command first with `--stat`, then remove `--stat` to read the full diff before pushing or merging.

The updater compares the hash of your committed file with the hash in your own `release.json`. An untouched file takes the new default even if the old release tag is missing or its file fails verification. If you edited the file and the release changes it too, Git compares both versions with the verified default from the release your manifest names. A clean merge goes onto the update branch. A conflict keeps your committed file byte for byte, including a deletion. If the merge needs an old default that is missing or fails verification, the updater keeps your copy and asks you to review it. Each later update uses the default from the release named by the latest merged manifest. Binary files and files with any version larger than 1 MiB need manual review when both sides change. If a new default uses a path you already added, or the release removes a default you customized, your version stays on the branch. A file and directory sharing a path, or paths that differ only by case, can stop the update.

The summary gives both versions and the size of the version jump, the template address, changed workflow and build files the updater recognises, counts of added, changed and removed files, and the names of operator edits the new branch replaces. The template writes the changelog below that summary. Review the full diff for changes to dependencies, data migrations, network destinations, wallet requests and fee recipients. The summary cannot tell you what the code will do.

- **Design files updated** lists additions and changed defaults applied to files you had left alone.
- **Design files removed** lists defaults removed from the update branch that you had left alone.
- **Design files merged** lists the files where Git combined your changes with the release changes. Review the resulting file on the branch.
- **Design files that need your hand** lists each path the branch keeps as you committed it and the reason it needs review. A preview shows up to 40 lines and 4,000 characters and gives Git commands for the full diff and a full file or tree view. When the old default is missing or fails verification, the preview compares your committed copy with the new release. The weekly workflow puts previews in the pull request or issue body. The combined preview budget is 32,000 characters. If it runs out, the summary lists every path and says how many previews it left out. A long release changelog may also be shortened to fit.
- **Design files you changed that this release leaves alone** counts your edits and deletions where the default stayed the same and files you added at paths the template still leaves open.

For a file that needs your hand, fetch the two release tags from your template repository if the commits in the printed commands are missing locally. For example, run `git fetch <template-address> refs/tags/v<old-version> refs/tags/v<new-version>` with the versions in the summary, omitting a tag the template no longer has. Use the printed diff to identify the release changes you want. If a preview was omitted, run `git diff v<old-version> v<new-version> -- <path>` with the two versions and the listed path. Use `HEAD` for the first version if the old default is unavailable or fails verification. For a binary asset you can redirect the printed `git show` command to a temporary file. Switch to the update branch only after reviewing the diff. Edit the file, restore it if you want it back, or remove it if you want to follow a removal. Commit the result and run `node check-release.mjs` before merging. You can also merge the update with your committed design as listed in the summary.

Pass options after `npm run update --` when you have reviewed the reason the updater stopped:

- `--keep-going` prepares the branch despite engine edits. It can replace those edits on the proposed branch while leaving your current branch, working files and index in place. Extra tracked files stay in the proposed update, and a collision with a new engine file stops it.
- `--allow-files-that-run` accepts changes to workflows, package or npm files, updater scripts and known host build files.
- `--allow-repository <new-address>` confirms the exact new template address. A manual rehearsal or fork can set `MARKETPLACE_TEMPLATE_REPOSITORY` to choose where to fetch. A change to the address recorded in the manifest still needs confirmation.
- `--allow-prerelease` includes prereleases in version selection. `--allow-major` accepts an update to a higher major version.

On GitHub, enable **Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests** and enable Issues. The weekly workflow runs from your default branch. It opens a pull request for routine updates, including ones with design conflicts. It opens an issue without pushing a branch when changes to files that run, the template address or the major version need approval by hand. A private template requires separate read access through Git. The workflow token only grants access to the operator's own repository. GitLab and Bitbucket copies use the command by hand. [GitHub Actions permissions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests)

## What the checks can tell you

Run `node check-release.mjs` from the repository root to see **Design files you have changed**. The check also recognises the Cloudflare deployment fields listed above. An engine difference, forbidden design file kind, link or executable design file fails the check. The checker and updater determine the layer from each path and check that the manifest agrees.

The template publishes the files and the manifest together. Their hashes and Git file modes catch hand edits and broken downloads. Someone who takes over the template repository can change both, so your protection is reading the full pull request before merging. The updater reads Git objects and only runs its own code and local Git. It neither checks out nor builds the fetched release. `node check-release.mjs` also compares `release.json` byte for byte with the local `v<version>` tag when it exists. If the tag is absent, the check says it could not compare the manifest with the tag.

A next step would be to sign release tags with a dedicated signing key. Copies would ship with the public verification key and check the signature before preparing an update. That signature check has yet to be built.

A local copy of the published v0.1.1 template prepared an update to v0.1.2. The weekly workflow opening a pull request in an operator’s GitHub repository still awaits a live check.
