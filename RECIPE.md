# Pull requests

A tab with your open GitHub pull requests and issues, from every host `gh` is logged in to. Grouped list on the left, click one and the details open on the right: description, reviewers, checks, timeline and the changed files.

![Pull requests](preview.png)

## What you see

- Top: the title ("Pull requests" or "Issues"), 13.5px semibold, 36px bar.
- Toolbar, 32px high: search field (flex), then buttons Sort, Filters (PRs only), Views, a host button ("All", or the short name of one host, like "GitHub"), and a square refresh button. Buttons have 8px radius and a 1px `border`. Clicking Sort, Filters or Views opens a row of chips under the toolbar instead of a dropdown.
- List, grouped in sections with a small header (icon, title, count, a 1px line, chevron):
  - PRs: Authored, Review requested, Others (other open PRs in the repos from the first two)
  - Issues: Assigned, Created, Mentioned
  - An item only shows in the first section it belongs to.
- Each row, about 54px: state icon (open PR green `#3fb950`, draft grey, merged purple `#a371f7`, closed red `#f85149`, a small red alert badge on merge conflicts), `#number` in mono, title, a checks icon (check-circle green, x-circle red, dot yellow), a person icon colored by review decision. Second line: GitHub mark, 14px avatar, author, repo dimmed. Right side: `+adds −dels` in mono and "29d ago". Issues show a comment count instead of the line counts.
- With nothing selected the list is centered, max 1120px wide. With a selection the list becomes a column (42% of the width, 380 to 680px) and the detail fills the rest.
- Detail: a small bar with the `#number` pill, an expand button and a close button. Below: `owner/repo #n` link, blue Merge button (`#1f6feb`), Check out button, the title at 17px, author with avatar and "updated x ago", `gh pr checkout n` on the right, then `base ← head` in mono with the file count and line counts. Then a segmented control Summary / Timeline / Code and "13 of 27 passing" on the right.
  - Summary: Reviewers (avatars with a ring colored by review state), Assignees, Labels (pills in the label color), failing or pending checks, and the description rendered as Markdown.
  - Timeline: comments and reviews as cards with a header, commits and events as single dim lines. Newest first.
  - Code: "N files · x / N viewed", then one row per file with chevron, status dot, path, counts and a Viewed checkbox. A row expands into its patch.

## How it behaves

- Loads on open and every 3 minutes while the window is visible. The refresh icon spins while loading.
- Search filters client side. `label:`, `repo:`, `author:`, `is:draft` / `is:ready` work, everything else matches number, title, repo, author and branch.
- Sort: recently updated, newest, largest change, number. Filters: hide drafts, failing checks, merge conflicts, approved. Sort, filters, host, view and folded sections are remembered in `localStorage`.
- The host button cycles All → each host → All.
- Click a section header to fold it.
- Click a row to open it, click the close button or press Esc to close. Expand hides the list.
- Merge: first click turns the button green with "Confirm squash" (the repo's default method) for 4 seconds, second click runs `gh pr merge`. Disabled for drafts, conflicts and anything not open.
- Check out shows chips: check out in the local clone (new tab in the matching space, or a new space, running `gh pr checkout n`), new worktree under `~/.herdr/worktrees/<repo>/<branch>`, or copy the command.
- Viewed toggles `markFileAsViewed` / `unmarkFileAsViewed` on GitHub, optimistic.
- Keys: j/k or arrows, esc, `/` for search, r refresh, o open in browser.
- Mod commands (for keys.json): `prs.next`, `prs.prev`, `prs.refresh`, `prs.summary`, `prs.timeline`, `prs.code`, `prs.expand-all`, `prs.prs`, `prs.issues`, `prs.host`.

## Built from

- One mod, `mods/prs`, opened as a tab: `tab.new {name, mod: "prs", props: {view: "prs" | "issues"}}`. `mod.json` has `place: "none"`, `focusable: true` and two palette entries.
- `gh.js` does all the data work with `exec("gh", ...)`:
  - hosts from `~/.config/gh/hosts.yml`
  - lists with `gh api graphql --hostname <host>` and the search API (`is:pr is:open author:@me`, `review-requested:@me`, then `repo:a repo:b` for Others; issues with `assignee:@me`, `author:@me`, `mentions:@me`)
  - one PR with a `repository.pullRequest` query: reviews, review requests, files with `viewerViewedState`, the status check rollup contexts and the last 60 timeline items
  - patches with REST `repos/{repo}/pulls/{n}/files` (`--paginate --slurp`)
  - merge with `gh pr merge --repo host/owner/repo`
- Avatars are downloaded with `curl` into `cache/prs/avatars/` under the app home, because `image()` only reads files from there. Drawn with `Avatar` and an initial as fallback.
- Local clones: `git remote get-url origin` for every space folder plus `~/Development/*`, `~/Developer/*`, `~/src/*`.
- UI: `v_flex`/`h_flex`, `Input`, `Scrollbar`, `TextView.markdown` for bodies, Octicons SVGs in `icons/`.
- State colors are GitHub's (green, red, yellow, purple, with lighter-theme variants), the rest comes from `theme()`.

## Watch out

- `image()` can't load URLs, only files under the app home. Don't reference an avatar before it's on disk or you get a broken image; show the initial until then.
- There's no `deferred()`, so dropdowns drawn inside the view end up under the list. That's why Sort, Filters, Views and Check out open as a chip row instead.
- `herdr-app check` runs `init()` for real. Return early when `checking()` so it doesn't call GitHub.
- The search API needs `first: 50` or so; more than 50 items per section are cut off.
- `#123` in Markdown bodies is turned into a link to the same repo. It's a regex, so it can also hit code blocks.
- macOS only as written: `pbcopy` for copying, `open` for links.

## Done when

- The palette shows "Pull requests" and "Issues", and each opens a tab with the right list.
- PRs from more than one host show in the same list, and the host button narrows it to one.
- Clicking a row opens the detail with the description, and the Timeline and Code tabs load.
- Expanding a file shows its diff with green and red lines.
- Ticking Viewed on a file shows it as viewed on github.com after a reload.
- `herdr-app check ~/.config/herdr-app/mods/prs` passes.
