# herdr-prs

My open pull requests and issues inside [Herdr](https://herdr.dev), so I don't have to keep a browser tab open for them.

![preview](preview.png)

It talks to GitHub through the `gh` CLI, so it works with every host you're logged in to. I use it with github.com and a GitHub Enterprise (ghe.com) instance at the same time, and both show up in one list.

What it does:

- Lists PRs I authored, PRs waiting for my review, and the other open PRs in those repos
- Same for issues (assigned, created, mentioned), switch under Views
- Search with plain text or `label:`, `repo:`, `author:`, `is:draft`
- Click a PR to see the description, reviewers, failing checks, the timeline and the changed files with diffs
- "Viewed" on a file marks it viewed on GitHub too
- Merge (click twice to confirm) and check out, either with `gh pr checkout` in a new tab or as a worktree

## Install

You need Herdr.app and [`gh`](https://cli.github.com) logged in (`gh auth login`, and `gh auth login --hostname your.ghe.com` for enterprise).

```sh
git clone https://github.com/eniskastrati/herdr-prs.git
cp -R herdr-prs/mods/prs ~/.config/herdr-app/mods/
```

Then open the command palette and pick **Pull requests** or **Issues**. Or just tell your agent `install herdr.dev/mods/eniskastrati/prs`.

## Keys

| key | |
|---|---|
| `j` / `k` or arrows | next / previous |
| `esc` | close the detail |
| `/` | search |
| `r` | refresh |
| `o` | open in browser |

It refreshes on its own every 3 minutes. Avatars get cached in `~/.config/herdr-app/cache/prs/`.

For "check out" it looks for a local clone in your open spaces and in `~/Development`, `~/Developer` and `~/src`.

## Notes

Only tested on macOS. Copying uses `pbcopy` and links open with `open`, so Linux would need small changes.

Icons are [Octicons](https://github.com/primer/octicons) (MIT).
