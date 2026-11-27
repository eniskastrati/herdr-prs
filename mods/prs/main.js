// Pull requests and issues from every host `gh` is logged in to (github.com, GHE):
// a grouped list with search, sort and filters, and a detail view with summary, timeline and code.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, TextView, Avatar, AvatarImage, AvatarFallback } from "gpui-base";
import { theme, settings, spaces, run, props, window, checking, nextCommand } from "herdr";
import * as gh from "./gh.js";

// GitHub's own state colors read better than a theme's ANSI greens and reds.
function colors() {
  const t = theme(), dark = settings().dark !== false;
  return { ...t, ansi1: dark ? "#f85149" : "#d1242f", ansi2: dark ? "#3fb950" : "#1a7f37", ansi3: dark ? "#d29922" : "#9a6700", ansi5: dark ? "#a371f7" : "#8250df" };
}

const icon = (name) => svg(`mods/prs/icons/${name}.svg`);
const REFRESH_MS = 180000;

const SECTIONS = {
  prs: [["authored", "Authored", "pencil"], ["review", "Review requested", "eye"], ["others", "Others", "people"]],
  issues: [["assigned", "Assigned", "person"], ["created", "Created", "pencil"], ["mentioned", "Mentioned", "comment"]],
};
const SORTS = [["updated", "Recently updated"], ["created", "Newest"], ["size", "Largest change"], ["number", "Number"]];
const FILTERS = [["drafts", "Hide drafts"], ["failing", "Failing checks"], ["conflicts", "Merge conflicts"], ["approved", "Approved"]];

function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 365) return `${Math.floor(s / 86400)}d ago`;
  return `${Math.floor(s / 86400 / 365)}y ago`;
}
const num = (n) => String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const short = (host) => host === "github.com" ? "GitHub" : host.split(".")[0].toUpperCase();

// "#987" in a body links to that issue or PR on the same repo.
const linkRefs = (md, host, repo) => (md || "").replace(/(^|[\s(])#(\d+)\b/g, (_m, pre, n) => `${pre}[#${n}](https://${host}/${repo}/issues/${n})`);

function load(key, fallback) {
  try { const v = localStorage.getItem(`prs.${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(`prs.${key}`, JSON.stringify(value)); } catch {}
}

export default class PullRequests extends View {
  init(_props, cx) {
    this.view = props()?.view ?? load("view", "prs");
    this.sort = load("sort", "updated");
    this.filters = load("filters", {});
    this.hostFilter = load("host", null);
    this.collapsed = load("collapsed", {});
    // Last load, shown at once while the new one runs.
    this.hosts = load("hosts", []);
    this.data = load("cache", {});   // host -> { prs: {authored, review, others}, issues: {...} }
    this.version = 0;                // bumped when data changes, for the sections memo
    this.details = new Map();        // item key -> loaded detail
    this.prefetchActive = 0;
    this.hovered = null;
    this.patches = new Map();        // item key -> files with patches
    this.errors = {};
    this.avatars = {};       // `${host}/${login}` -> path under the app home
    this.selected = null;    // item key
    this.detail = null;
    this.tab = "summary";
    this.files = null;       // the selected PR's files with patches
    this.expanded = {};
    this.panel = null;       // "sort" | "filters" | "views" | "checkout"
    this.wide = false;       // detail without the list
    this.width = 1200;
    this.repos = {};
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Search pull requests, or label:bug repo:x author:y" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); cx.notify(); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.query = "";
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (const host of this.hosts) for (const [login, path] of Object.entries(await gh.knownAvatars(host))) this.avatars[`${host}/${login}`] = path;
      cx.notify();
    });
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    cx.spawn(async (cx) => {
      this.repos = await gh.localRepos(spaces().map(s => s.folder)).catch(() => ({}));
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c === "refresh") this.refresh(cx);
        else if (c === "next" || c === "prev") this.step(c === "next" ? 1 : -1, cx);
        else if (["summary", "timeline", "code"].includes(c) && this.detail) { this.tab = c; if (c === "code") this.loadFiles(cx); }
        else if (c === "expand-all" && Array.isArray(this.files)) this.expanded = Object.fromEntries(this.files.map(f => [f.filename, true]));
        else if (c === "prs" || c === "issues") this.setView(c);
        else if (c === "host") this.cycleHost();
        cx.notify();
      }
    });
  }

  // ---- data ----

  // The shown view first, section by section as each search returns; then the other view quietly.
  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!this.hosts.length) { this.hosts = await gh.hosts(); save("hosts", this.hosts); }
        const first = this.view, second = first === "prs" ? "issues" : "prs";
        await Promise.all(this.hosts.map(host => this.loadView(host, first, cx)));
        this.loadedAt = Date.now();
        this.loading = false;
        cx.notify();
        if (this.selected) this.openDetail(this.selected, cx, true);
        await Promise.all(this.hosts.map(host => this.loadView(host, second, cx)));
        save("cache", this.data);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  async loadView(host, view, cx) {
    const sections = SECTIONS[view].map(([id]) => id);
    const reposOf = () => [...new Set(["authored", "review"].flatMap(id => this.data[host]?.prs?.[id] ?? []).map(i => i.repo))].sort();
    const set = (id, items) => {
      this.data[host] ??= {};
      this.data[host][view] = { ...this.data[host][view], [id]: items };
      this.version++;
      cx.notify();
      this.fetchAvatars(items.map(i => [host, i.author]), cx);
    };
    try {
      const before = reposOf().join(" ");
      await Promise.all(sections.map(async id => set(id, await gh.loadSection(host, view, id, reposOf()))));
      // Others ran on the repos known before; run it again if the first two brought new ones.
      if (view === "prs" && reposOf().join(" ") !== before) set("others", await gh.loadSection(host, view, "others", reposOf()));
      delete this.errors[host];
    } catch (e) { this.errors[host] = String(e.message ?? e); cx.notify(); }
  }

  async fetchAvatars(pairs, cx) {
    const todo = new Map();
    for (const [host, a] of pairs) if (a?.login && !this.avatars[`${host}/${a.login}`]) todo.set(`${host}/${a.login}`, [host, a]);
    if (!todo.size) return;
    await Promise.all([...todo].map(async ([key, [host, a]]) => {
      const path = await gh.avatar(host, a.login, a.avatarUrl);
      if (path) this.avatars[key] = path;
    }));
    cx.notify();
  }

  allItems() {
    const out = [];
    for (const host of this.hosts) for (const list of Object.values(this.data[host]?.[this.view] ?? {})) out.push(...list);
    return out;
  }

  // Sections with the search, filters, host and sort applied; an item shows in its first section only.
  sections() {
    const memo = JSON.stringify([this.version, this.view, this.query, this.sort, this.filters, this.hostFilter, this.hosts]);
    if (this.memo?.key === memo) return this.memo.value;
    const value = this.computeSections();
    this.memo = { key: memo, value };
    return value;
  }

  computeSections() {
    const seen = new Set(), q = this.query.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const matches = (i) => terms.every(term => {
      const [k, v] = term.includes(":") ? term.split(/:(.*)/) : [null, term];
      if (k === "label") return i.labels.some(l => l.name.toLowerCase().includes(v));
      if (k === "repo") return i.repo.toLowerCase().includes(v);
      if (k === "author") return (i.author?.login ?? "").toLowerCase().includes(v);
      if (k === "is") return v === "draft" ? i.isDraft : v === "ready" ? !i.isDraft : true;
      return `#${i.number} ${i.title} ${i.repo} ${i.author?.login ?? ""} ${i.headRefName ?? ""}`.toLowerCase().includes(term);
    });
    const f = this.view === "prs" ? this.filters : {};
    const keep = (i) => (!this.hostFilter || i.host === this.hostFilter) && matches(i)
      && !(f.drafts && i.isDraft) && (!f.failing || ["FAILURE", "ERROR"].includes(i.checks))
      && (!f.conflicts || i.mergeable === "CONFLICTING") && (!f.approved || i.reviewDecision === "APPROVED");
    const by = {
      updated: (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      created: (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
      size: (a, b) => ((b.additions ?? 0) + (b.deletions ?? 0)) - ((a.additions ?? 0) + (a.deletions ?? 0)),
      number: (a, b) => b.number - a.number,
    }[this.sort];
    return SECTIONS[this.view].map(([id, title, glyph]) => {
      const items = [];
      for (const host of this.hosts) for (const i of this.data[host]?.[this.view]?.[id] ?? []) {
        if (seen.has(i.key)) continue;
        seen.add(i.key);
        if (keep(i)) items.push(i);
      }
      return { id, title, glyph, items: items.sort(by) };
    });
  }

  visibleItems() {
    return this.sections().flatMap(s => this.collapsed[`${this.view}.${s.id}`] ? [] : s.items);
  }

  select(item, cx) {
    if (!item) return;
    if (this.selected !== item.key) { this.tab = "summary"; this.files = null; this.expanded = {}; this.panel = null; this.confirming = false; this.note = null; }
    this.selected = item.key;
    this.openDetail(item.key, cx);
    cx.notify();
  }

  // Shows what's known at once (the list row, or the last load), then the fresh detail.
  openDetail(key, cx, quiet = false) {
    const item = this.allItems().find(i => i.key === key);
    if (!item) return;
    const known = this.details.get(key);
    if (!quiet || this.detail?.key !== key) this.detail = known ?? { ...item, loading: true, key };
    if (this.tab === "code") this.loadFiles(cx);
    cx.spawn(async cx => {
      try {
        const d = await this.fetchDetail(item);
        if (!d || this.selected !== key) return;
        this.detail = d;
        if (this.tab === "code") this.loadFiles(cx, true);
        cx.notify();
        const people = [d.author, ...(d.assignees ?? []), ...(d.requested ?? []), ...(d.reviews ?? []).map(r => r.author),
          ...(d.timeline ?? []).map(t => t.author ?? t.commit?.author?.user)];
        await this.fetchAvatars(people.filter(Boolean).map(a => [d.host, a]), cx);
      } catch (e) {
        if (this.selected === key && !known) { this.detail = { ...item, key, error: String(e.message ?? e) }; cx.notify(); }
      }
    });
  }

  // One request per item at a time; hovering a row starts it early.
  fetchDetail(item) {
    this.inflight ??= new Map();
    if (this.inflight.has(item.key)) return this.inflight.get(item.key);
    const isPull = item.kind ? item.kind === "pr" : this.view === "prs";
    const job = (async () => {
      const d = isPull ? await gh.loadPull(item.host, item.repo, item.number) : await gh.loadIssue(item.host, item.repo, item.number);
      const detail = { ...d, key: item.key };
      this.details.set(item.key, detail);
      return detail;
    })().finally(() => this.inflight.delete(item.key));
    this.inflight.set(item.key, job);
    return job;
  }

  hoverRow(item, hovered, cx) {
    if (!hovered) {
      if (this.hovered?.item.key === item.key) this.hovered = null;
      return;
    }
    const visit = { item, ready: false, view: this.view };
    this.hovered = visit;
    cx.timer.after(300, cx => {
      if (this.hovered !== visit || this.view !== visit.view) return;
      visit.ready = true;
      this.prefetch(cx);
    });
  }

  prefetch(cx) {
    const visit = this.hovered;
    if (!visit?.ready || visit.view !== this.view || this.prefetchActive >= 2) return;
    const item = visit.item;
    if (this.details.has(item.key) || this.inflight?.has(item.key)) return;
    visit.ready = false;
    this.prefetchActive++;
    cx.spawn(async cx => {
      try { await this.fetchDetail(item); } catch { /* A click surfaces errors. */ }
      finally {
        this.prefetchActive--;
        // Only the still-hovered row may wait for a slot. Cache-only loads don't redraw.
        this.prefetch(cx);
      }
    });
  }

  loadFiles(cx, force = false) {
    const d = this.detail;
    if (!d || d.kind !== "pr") return;
    const key = d.key;
    if (!this.files && this.patches.has(key)) this.files = this.patches.get(key);
    if (this.files && !force) return;
    cx.spawn(async (cx) => {
      try {
        const files = await gh.loadFiles(d.host, d.repo, d.number);
        this.patches.set(key, files);
        if (this.selected === key) this.files = files;
      } catch (e) { if (this.selected === key && !this.files) this.files = { error: String(e.message ?? e) }; }
      cx.notify();
    });
  }

  toggleViewed(path, cx) {
    const d = this.detail;
    if (!d?.viewed) return;
    const next = !d.viewed[path];
    d.viewed[path] = next;
    if (next) this.expanded[path] = false;
    cx.spawn(async (cx) => {
      try { await gh.setViewed(d.host, d.id, path, next); }
      catch (e) { d.viewed[path] = !next; this.note = `Could not mark as viewed: ${e.message ?? e}`; }
      cx.notify();
    });
    cx.notify();
  }

  merge(cx) {
    const d = this.detail;
    if (!this.confirming) {
      this.confirming = true;
      cx.timer.after(4000, (cx) => { this.confirming = false; cx.notify(); });
      return cx.notify();
    }
    this.confirming = false; this.merging = true; this.note = null;
    cx.spawn(async (cx) => {
      try { await gh.merge(d.host, d.repo, d.number, d.mergeMethod); this.note = `Merged #${d.number}`; this.details.delete(d.key); this.refresh(cx); }
      catch (e) { this.note = `Merge failed: ${e.message ?? e}`; }
      finally { this.merging = false; cx.notify(); }
    });
    cx.notify();
  }

  localRepo(d) { return this.repos[`${d.host}/${d.repo}`.toLowerCase()] ?? null; }

  checkoutHere(d) {
    const folder = this.localRepo(d);
    if (!folder) return;
    const argv = ["gh", "pr", "checkout", String(d.number)];
    const space = spaces().find(s => !s.machine && s.folder && (s.folder === folder || s.folder.startsWith(folder + "/")));
    if (space) run("tab.new", { space: space.id, name: `#${d.number}`, folder, argv });
    else run("space.new", { folder, argv });
  }

  checkoutWorktree(d) {
    const folder = this.localRepo(d);
    if (!folder) return;
    const branch = d.isCrossRepository ? `pr-${d.number}` : d.headRefName;
    // Same place the shipped New worktree dialog uses: ~/.herdr/worktrees/<repo>/<branch>.
    const target = `$HOME/.herdr/worktrees/${folder.split("/").pop()}/${branch.replace(/\//g, "-")}`;
    const script = `set -e
pr="$1"; head="$2"; branch="$3"; dir=$(eval echo "$4")
existing=$(git worktree list --porcelain | awk -v b="refs/heads/$branch" '/^worktree /{w=substr($0,10)} $0=="branch "b{print w}')
if [ -z "$existing" ]; then
  if [ "$branch" = "pr-$pr" ]; then git fetch origin "pull/$pr/head:$branch"
  else git fetch origin "+refs/heads/$head:refs/remotes/origin/$head"; fi
  mkdir -p "$(dirname "$dir")"
  if git show-ref --verify --quiet "refs/heads/$branch"; then git worktree add "$dir" "$branch"
  else git worktree add --track -b "$branch" "$dir" "origin/$head"; fi
  existing="$dir"
fi
cd "$existing" && exec "\${SHELL:-zsh}" -l`;
    run("space.new", { folder, argv: ["sh", "-c", script, "checkout", String(d.number), d.headRefName, branch, target] });
  }

  // ---- ui pieces ----

  avatar(host, a, size = 16) {
    const t = this.t, path = a?.login && this.avatars[`${host}/${a.login}`];
    const initial = (a?.login ?? a?.name ?? "?").slice(0, 1).toUpperCase();
    return Avatar.new().w(size).h(size).flex_none().rounded_full().overflow_hidden().bg(t.raised)
      .when(Boolean(path), (e) => e.image(AvatarImage.new(path).size_full()))
      .fallback(AvatarFallback.new().size_full().flex().items_center().justify_center().text_size(size * 0.55).text_color(t.muted).child(initial));
  }

  button(id, glyph, label, onClick, { active = false, chevron = false } = {}) {
    const t = this.t;
    return h_flex().id(id).h(32).px(12).gap(7).items_center().flex_none().rounded(8).border_1().border_color(active ? t.accent : t.border)
      .bg(active ? t.selected : t.background).cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { onClick(cx); cx.notify(); })
      .when(Boolean(glyph), e => e.child(icon(glyph).size(14).text_color(t.muted)))
      .when(Boolean(label), e => e.child(div().text_size(13).child(label)))
      .when(chevron, e => e.child(icon("chevron-down").size(12).text_color(t.dim)));
  }

  iconButton(id, glyph, onClick, tip) {
    const t = this.t;
    return div().id(id).w(28).h(28).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .hover(s => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => { onClick(cx); cx.notify(); }).child(icon(glyph).size(14).text_color(t.muted));
  }

  chip(id, label, on, onClick) {
    const t = this.t;
    return div().id(id).px(10).py(4).rounded(14).text_size(12).cursor_pointer().border_1()
      .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => { onClick(cx); cx.notify(); }).child(label);
  }

  stateIcon(i) {
    const t = this.t;
    if (this.view === "issues" || i.kind === "issue") return icon(i.state === "CLOSED" ? "issue-closed" : "issue-opened").size(15).text_color(i.state === "CLOSED" ? t.ansi5 : t.ansi2);
    if (i.merged || i.state === "MERGED") return icon("git-merge").size(15).text_color(t.ansi5);
    if (i.state === "CLOSED") return icon("git-pull-request-closed").size(15).text_color(t.ansi1);
    const base = icon(i.isDraft ? "git-pull-request-draft" : "git-pull-request").size(15).text_color(i.isDraft ? t.dim : t.ansi2);
    if (i.mergeable !== "CONFLICTING") return base;
    return div().relative().w(17).h(17).child(base).child(div().absolute().right(-2).bottom(-2).child(icon("alert").size(9).text_color(t.ansi1)));
  }

  checksIcon(state, size = 13) {
    const t = this.t;
    if (!state) return null;
    if (state === "SUCCESS") return icon("check-circle").size(size).text_color(t.ansi2);
    if (state === "FAILURE" || state === "ERROR") return icon("x-circle").size(size).text_color(t.ansi1);
    return icon("dot-fill").size(size).text_color(t.ansi3);
  }

  reviewIcon(decision) {
    const t = this.t;
    const color = decision === "APPROVED" ? t.ansi2 : decision === "CHANGES_REQUESTED" ? t.ansi1 : t.dim;
    return icon("person").size(13).text_color(color);
  }

  row(i, compact) {
    const t = this.t, selected = this.selected === i.key, pr = this.view === "prs";
    const checks = pr ? this.checksIcon(i.checks) : null;
    return h_flex().id(`row-${i.key}`).w_full().px(10).py(8).gap(10).items_start().rounded(8).cursor_pointer()
      .when(selected, e => e.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => this.select(i, cx))
      .on_hover((hovered, cx) => this.hoverRow(i, hovered, cx))
      .child(div().pt(1).w(18).flex_none().child(this.stateIcon(i)))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(h_flex().min_w(0).gap(6).items_center()
          .child(div().flex_none().text_size(12).font_family("JetBrains Mono").text_color(t.muted).child(`#${i.number}`))
          .child(div().min_w(0).truncate().text_size(13.5).child(i.title))
          .when(Boolean(checks), e => e.child(div().flex_none().child(checks)))
          .when(pr, e => e.child(div().flex_none().child(this.reviewIcon(i.reviewDecision))))
          .when(!compact, e => e.children(i.labels.slice(0, 3).map(l => this.label(l, `${i.key}-${l.name}`)))))
        .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
          .child(icon("mark-github").size(11).text_color(t.dim)).tooltip(i.host)
          .child(this.avatar(i.host, i.author, 14))
          .child(div().child(i.author?.login ?? "ghost"))
          .child(div().text_color(t.dim).truncate().child(i.repo))))
      .child(v_flex().flex_none().items_end().gap(3).text_size(11.5).font_family("JetBrains Mono")
        .child(pr ? h_flex().gap(4).child(div().text_color(t.ansi2).child(`+${num(i.additions)}`)).child(div().text_color(t.ansi1).child(`−${num(i.deletions)}`))
          : h_flex().gap(4).items_center().text_color(t.muted).child(icon("comment").size(11)).child(String(i.comments?.totalCount ?? 0)))
        .child(div().text_color(t.muted).font_family(settings().ui_font ?? "Geist").child(ago(i.updatedAt))));
  }

  label(l, id) {
    const c = `#${l.color || "888888"}`;
    return div().id(`label-${id}`).flex_none().px(7).py(1).rounded(10).text_size(11).border_1().border_color(c + "88").bg(c + "22").child(l.name);
  }

  toolbar() {
    const t = this.t, hostLabel = this.hostFilter ? short(this.hostFilter) : "All";
    return v_flex().gap(10).flex_none()
      .child(h_flex().gap(8).items_center()
        .child(h_flex().id("search").flex_1().min_w(120).h(32).px(10).gap(8).items_center().rounded(8).border_1()
          .border_color(this.typing ? t.accent : t.border).bg(t.background).cursor_text()
          .child(icon("search").size(14).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground)))
        .child(this.button("sort", "sort-desc", "Sort", () => this.toggle("sort"), { active: this.panel === "sort" }))
        .when(this.view === "prs", e => e.child(this.button("filters", "filter", "Filters", () => this.toggle("filters"), { active: this.panel === "filters" || Object.values(this.filters).some(Boolean) })))
        .child(this.button("views", "bookmark", "Views", () => this.toggle("views"), { active: this.panel === "views", chevron: true }))
        .child(this.button("hosts", "plug", hostLabel, () => this.cycleHost()))
        .child(div().id("refresh").w(32).h(32).flex().flex_none().items_center().justify_center().rounded(8).border_1().border_color(t.border)
          .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(this.loadedAt ? `Updated ${ago(new Date(this.loadedAt).toISOString())}` : "Refresh")
          .on_click((_e, cx) => this.refresh(cx))
          .child(this.loading ? icon("sync").size(14).text_color(t.accent).spin(900) : icon("sync").size(14).text_color(t.muted))))
      .when(this.panel === "sort", e => e.child(h_flex().gap(6).flex_wrap().children(SORTS.map(([k, label]) =>
        this.chip(`sort-${k}`, label, this.sort === k, () => { this.sort = k; save("sort", k); })))))
      .when(this.panel === "filters", e => e.child(h_flex().gap(6).flex_wrap().children(FILTERS.map(([k, label]) =>
        this.chip(`filter-${k}`, label, Boolean(this.filters[k]), () => { this.filters = { ...this.filters, [k]: !this.filters[k] }; save("filters", this.filters); })))))
      .when(this.panel === "views", e => e.child(h_flex().gap(6).children([["prs", "Pull requests"], ["issues", "Issues"]].map(([k, label]) =>
        this.chip(`view-${k}`, label, this.view === k, () => this.setView(k))))));
  }

  toggle(panel) { this.panel = this.panel === panel ? null : panel; }

  cycleHost() {
    const order = [null, ...this.hosts];
    this.hostFilter = order[(order.indexOf(this.hostFilter) + 1) % order.length];
    save("host", this.hostFilter);
  }

  setView(view) {
    this.view = view; save("view", view); this.selected = null; this.detail = null; this.panel = null;
    this.input.set_placeholder?.(view === "prs" ? "Search pull requests, or label:bug" : "Search issues, or label:bug");
  }

  list(compact) {
    const t = this.t, sections = this.sections();
    const empty = !this.hosts.some(h => this.data[h]);
    const errors = Object.entries(this.errors);
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id("prs-list").absolute().inset_0().overflow_y_scroll().pr(6).pb(16)
        .children(errors.map(([host, msg]) => div().px(10).py(6).text_size(12).text_color(t.ansi1).child(`${host}: ${msg}`)))
        .when(empty && this.loading, e => e.child(div().px(10).py(16).text_size(13).text_color(t.dim).child("Loading from GitHub…")))
        .children(empty ? [] : sections.map(s => {
          const key = `${this.view}.${s.id}`, folded = Boolean(this.collapsed[key]);
          return v_flex()
            .child(h_flex().id(`section-${s.id}`).h(30).mt(6).px(10).gap(8).items_center().cursor_pointer().text_size(12.5).text_color(t.muted)
              .on_click((_e, cx) => { this.collapsed = { ...this.collapsed, [key]: !folded }; save("collapsed", this.collapsed); cx.notify(); })
              .child(icon(s.glyph).size(13).text_color(t.dim))
              .child(div().child(s.title)).child(div().text_color(t.dim).child(String(s.items.length)))
              .child(div().flex_1().h(1).bg(t.border))
              .child(icon(folded ? "chevron-right" : "chevron-down").size(12).text_color(t.dim)))
            .when(!folded, e => e.children(s.items.map(i => this.row(i, compact))))
            .when(!folded && !s.items.length, e => e.child(div().px(38).py(6).text_size(12).text_color(t.dim).child("Nothing here")));
        })))
      .child(Scrollbar.vertical("prs-list").absolute().inset_0());
  }

  // ---- detail ----

  detailView() {
    const t = this.t, d = this.detail, pr = d.kind === "pr" || this.view === "prs";
    const passing = (d.checks && Array.isArray(d.checks)) ? d.checks.filter(c => c.state === "SUCCESS").length : 0;
    const local = this.localRepo(d);
    const canMerge = pr && d.state === "OPEN" && !d.isDraft && d.mergeable !== "CONFLICTING" && !d.loading;
    const tabs = pr ? [["summary", "Summary"], ["timeline", "Timeline"], ["code", "Code"]] : [["summary", "Summary"], ["timeline", "Timeline"]];
    return v_flex().size_full().min_w(0)
      // top bar
      .child(h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().px(8).py(2).gap(6).items_center().rounded(6).bg(t.raised).text_size(12).child(this.stateIcon(d)).child(`#${d.number}`))
        .child(div().flex_1())
        .child(this.iconButton("wide", this.wide ? "screen-normal" : "screen-full", () => { this.wide = !this.wide; }, this.wide ? "Show list" : "Expand"))
        .child(this.iconButton("close", "sidebar-expand", () => { this.selected = null; this.detail = null; this.wide = false; }, "Close")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("prs-detail").absolute().inset_0().overflow_y_scroll().px(18).pt(14).pb(24).gap(10)
          // header
          .child(h_flex().gap(8).items_center()
            .child(div().id("repo-link").text_size(12.5).text_color(t.muted).cursor_pointer().hover(s => s.text_color(t.foreground))
              .on_click(() => gh.open(d.url)).child(h_flex().gap(4).items_center().child(`${d.repo} `).child(div().text_color(t.accent).child(`#${d.number}`)).child(icon("link-external").size(11).text_color(t.accent))))
            .child(div().flex_1())
            .when(pr, e => e
              .child(h_flex().id("merge").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5)
                .bg(canMerge ? (this.confirming ? "#238636" : "#1f6feb") : t.raised).text_color(canMerge ? "#ffffff" : t.dim)
                .when(canMerge && !this.merging, e => e.cursor_pointer().on_click((_e, cx) => this.merge(cx)))
                .child(icon("git-merge").size(13))
                .child(this.merging ? "Merging…" : this.confirming ? `Confirm ${(d.mergeMethod ?? "merge").toLowerCase()}` : "Merge"))
              .child(this.button("checkout", "git-branch", "Check out", () => this.toggle("checkout"), { active: this.panel === "checkout", chevron: true }).h(28))))
          .when(this.panel === "checkout" && pr, e => e.child(h_flex().gap(6).flex_wrap().justify_end()
            .child(local ? this.chip("co-here", `Check out in ${local.split("/").pop()}`, false, () => { this.panel = null; this.checkoutHere(d); })
              : div().text_size(12).text_color(t.dim).child("No local clone found in your spaces or ~/Development"))
            .when(Boolean(local), e => e.child(this.chip("co-worktree", "New worktree", false, () => { this.panel = null; this.checkoutWorktree(d); })))
            .child(this.chip("co-copy", "Copy gh pr checkout", false, () => { this.panel = null; gh.copy(`gh pr checkout ${d.number}`); }))))
          .child(div().text_size(17).font_semibold().child(d.title))
          .child(h_flex().gap(8).items_center().text_size(12.5).text_color(t.muted)
            .child(this.avatar(d.host, d.author, 18)).child(div().text_color(t.foreground).child(d.author?.login ?? "ghost"))
            .child(div().text_color(t.dim).child(`· updated ${ago(d.updatedAt)}`))
            .child(div().flex_1())
            .when(pr, e => e.child(div().id("co-cmd").font_family("JetBrains Mono").text_size(12).cursor_pointer().hover(s => s.text_color(t.foreground))
              .tooltip("Copy").on_click(() => gh.copy(`gh pr checkout ${d.number}`)).child(`gh pr checkout ${d.number}`))))
          .when(pr && Boolean(d.baseRefName), e => e.child(h_flex().gap(8).items_center().text_size(12).font_family("JetBrains Mono")
            .child(div().text_color(t.ansi3).child(d.baseRefName))
            .when(d.mergeable === "CONFLICTING", e => e.child(icon("alert").size(12).text_color(t.ansi3).tooltip("Merge conflicts")))
            .child(icon("arrow-left").size(12).text_color(t.dim))
            .child(div().text_color(t.muted).truncate().child(d.headRefName ?? ""))
            .child(div().flex_1())
            .child(h_flex().gap(5).items_center().font_family(settings().ui_font ?? "Geist").text_color(t.muted)
              .child(icon("file").size(12)).child(`${d.changedFiles ?? "?"} ${d.changedFiles === 1 ? "file" : "files"}`))
            .child(div().text_color(t.ansi2).child(`+${num(d.additions)}`)).child(div().text_color(t.ansi1).child(`−${num(d.deletions)}`))))
          .when(Boolean(this.note), e => e.child(div().text_size(12).text_color(this.note?.startsWith("Merged") ? t.ansi2 : t.ansi1).child(this.note)))
          // tabs
          .child(h_flex().mt(4).pb(8).gap(4).items_center().border_b(1).border_color(t.border)
            .child(h_flex().p(3).gap(2).rounded(8).bg(t.raised).children(tabs.map(([k, label]) =>
              div().id(`tab-${k}`).px(12).py(4).rounded(6).text_size(13).cursor_pointer()
                .when(this.tab === k, e => e.bg(t.background).text_color(t.foreground)).when(this.tab !== k, e => e.text_color(t.muted))
                .on_click((_e, cx) => { this.tab = k; if (k === "code") this.loadFiles(cx); cx.notify(); }).child(label))))
            .child(div().flex_1())
            .when(pr && d.checksTotal > 0, e => e.child(h_flex().gap(6).items_center().text_size(12.5).text_color(t.muted)
              .child(this.checksIcon(passing === d.checksTotal ? "SUCCESS" : d.checks.some(c => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(c.state)) ? "FAILURE" : "PENDING"))
              .child(`${passing} of ${d.checksTotal} passing`))))
          .when(Boolean(d.error), e => e.child(div().text_size(12).text_color(t.ansi1).child(d.error)))
          .when(Boolean(d.loading), e => e.child(div().text_size(12).text_color(t.dim).child("Loading…")))
          .when(!d.loading && !d.error, e => e.child(this.tab === "timeline" ? this.timeline(d) : this.tab === "code" ? this.code(d) : this.summary(d, pr))))
        .child(Scrollbar.vertical("prs-detail").absolute().inset_0()));
  }

  field(glyph, label, content) {
    const t = this.t;
    return h_flex().gap(10).items_center().min_h(26)
      .child(h_flex().w(96).flex_none().gap(7).items_center().text_size(12.5).text_color(t.muted).child(icon(glyph).size(13)).child(label))
      .child(h_flex().flex_1().gap(6).items_center().flex_wrap().text_size(12.5)
        .children((Array.isArray(content) ? content : [content]).filter(value => value != null)));
  }

  summary(d, pr) {
    const t = this.t;
    const reviewState = (s) => ({ APPROVED: t.ansi2, CHANGES_REQUESTED: t.ansi1, COMMENTED: t.muted, DISMISSED: t.dim }[s] ?? t.ansi3);
    const reviewers = [
      ...(d.reviews ?? []).map(r => ({ who: r.author, state: r.state })),
      ...(d.requested ?? []).filter(r => !(d.reviews ?? []).some(x => x.author?.login === r.login)).map(r => ({ who: r, state: "PENDING" })),
    ];
    const bad = (d.checks ?? []).filter(c => c.state !== "SUCCESS" && c.state !== "SKIPPED" && c.state !== "NEUTRAL");
    return v_flex().gap(6).pt(4)
      .when(pr, e => e.child(this.field("people", "Reviewers", reviewers.length ? reviewers.map((r, n) =>
        h_flex().id(`rv-${n}`).gap(5).items_center().tooltip(`${r.who?.login ?? r.who?.name}: ${r.state.toLowerCase().replace("_", " ")}`)
          .child(div().p(1).rounded_full().border_1().border_color(reviewState(r.state)).child(this.avatar(d.host, r.who, 18)))) : div().text_color(t.dim).child("None"))))
      .when((d.assignees ?? []).length > 0, e => e.child(this.field("person", "Assignees", d.assignees.map((a, n) =>
        h_flex().id(`as-${n}`).gap(5).items_center().child(this.avatar(d.host, a, 18)).child(a.login ?? "ghost")))))
      .child(this.field("tag", "Labels", (d.labels ?? []).length ? d.labels.map(l => this.label(l, `d-${l.name}`)) : div().text_color(t.dim).child("None")))
      .when(bad.length > 0, e => e.child(v_flex().mt(6).gap(2)
        .child(div().text_size(12.5).text_color(t.muted).pb(2).child("Checks needing attention"))
        .children(bad.map((c, n) => h_flex().id(`check-${n}`).gap(8).items_center().px(6).py(3).rounded(6).text_size(12.5)
          .when(Boolean(c.url), e => e.cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => gh.open(c.url)))
          .child(this.checksIcon(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(c.state) ? "FAILURE" : "PENDING"))
          .child(div().flex_1().truncate().child(c.name ?? "Unnamed check")).child(div().text_size(11).text_color(t.dim).child((c.state ?? "").toLowerCase()))))))
      .child(h_flex().mt(10).gap(6).items_center().text_size(12.5).text_color(t.muted).child("Description").child(icon("chevron-down").size(11)))
      .child(div().text_size(13.5).text_color(t.foreground).child(d.body?.trim()
        ? TextView.markdown(`body-${d.key}`, linkRefs(d.body, d.host, d.repo)).selectable(true)
        : div().text_color(t.dim).child("No description provided.")));
  }

  timeline(d) {
    const t = this.t, items = [...(d.timeline ?? [])].reverse();
    const when = (n) => n.createdAt ?? n.submittedAt ?? n.commit?.committedDate;
    if (!items.length) return div().text_size(12.5).text_color(t.dim).child("Nothing yet.");
    return v_flex().gap(8).pt(4).children(items.map((n, k) => {
      const at = when(n) ? ago(when(n)) : "";
      if (n.__typename === "IssueComment" || (n.__typename === "PullRequestReview" && n.body?.trim())) {
        const review = n.__typename === "PullRequestReview";
        const verb = review ? { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed", DISMISSED: "review dismissed" }[n.state] ?? "reviewed" : "commented";
        const color = review ? ({ APPROVED: t.ansi2, CHANGES_REQUESTED: t.ansi1 }[n.state] ?? t.muted) : t.muted;
        return v_flex().id(`tl-${k}`).rounded(8).border_1().border_color(t.border).overflow_hidden()
          .child(h_flex().px(10).py(6).gap(7).items_center().bg(t.raised).text_size(12.5)
            .child(this.avatar(d.host, n.author, 18)).child(div().font_semibold().child(n.author?.login ?? "ghost"))
            .child(div().text_color(color).child(verb)).child(div().text_color(t.dim).child(at)).child(div().flex_1())
            .when(Boolean(n.url), e => e.child(this.iconButton(`tl-open-${k}`, "link-external", () => gh.open(n.url), "Open on GitHub"))))
          .child(div().px(12).py(8).text_size(13).child(TextView.markdown(`tl-md-${d.key}-${k}`, linkRefs(n.body, d.host, d.repo)).selectable(true)));
      }
      const line = (glyph, text, color = t.muted) => h_flex().id(`tl-${k}`).px(4).gap(8).items_center().text_size(12.5).text_color(color)
        .child(div().w(18).flex().justify_center().child(icon(glyph).size(13))).child(div().flex_1().min_w(0).truncate().child(text)).child(div().text_color(t.dim).child(at));
      const actor = n.actor?.login ?? "someone";
      switch (n.__typename) {
        case "PullRequestReview": return line("eye", `${n.author?.login ?? "ghost"} ${({ APPROVED: "approved", CHANGES_REQUESTED: "requested changes" })[n.state] ?? "reviewed"}${n.comments?.totalCount ? ` · ${n.comments.totalCount} comments` : ""}`, n.state === "APPROVED" ? t.ansi2 : n.state === "CHANGES_REQUESTED" ? t.ansi1 : t.muted);
        case "PullRequestCommit": return line("git-commit", `${n.commit.oid.slice(0, 7)}  ${n.commit.messageHeadline}`);
        case "HeadRefForcePushedEvent": return line("git-branch", `${actor} force-pushed`);
        case "ReviewRequestedEvent": return line("person-add", `${actor} requested review from ${n.requestedReviewer?.login ?? n.requestedReviewer?.name ?? "someone"}`);
        case "MergedEvent": return line("git-merge", `${actor} merged`, t.ansi5);
        case "ClosedEvent": return line("x-circle", `${actor} closed`, t.ansi1);
        case "ReopenedEvent": return line("sync", `${actor} reopened`);
        case "ReadyForReviewEvent": return line("eye", `${actor} marked ready for review`);
        case "ConvertToDraftEvent": return line("git-pull-request-draft", `${actor} converted to draft`);
        case "CrossReferencedEvent": return line("link-external", `${actor} mentioned this in #${n.source?.number ?? "?"} ${n.source?.title ?? ""}`);
        default: return div();
      }
    }));
  }

  code(d) {
    const t = this.t;
    if (!this.files) return div().text_size(12.5).text_color(t.dim).child("Loading files…");
    if (this.files.error) return div().text_size(12.5).text_color(t.ansi1).child(this.files.error);
    const viewed = Object.values(d.viewed ?? {}).filter(Boolean).length;
    const mono = settings().font_family ?? "JetBrains Mono";
    const statusColor = (s) => ({ added: t.ansi2, removed: t.ansi1, renamed: t.ansi4 }[s] ?? t.ansi3);
    return v_flex().gap(2)
      .child(h_flex().h(30).gap(10).items_center().text_size(12.5).text_color(t.muted)
        .child(`${this.files.length} ${this.files.length === 1 ? "file" : "files"}`).child(div().text_color(t.dim).child(`${viewed} / ${this.files.length} viewed`))
        .child(div().flex_1())
        .child(this.iconButton("expand-all", "chevron-down", () => { const all = this.files.every(f => this.expanded[f.filename]); this.expanded = Object.fromEntries(this.files.map(f => [f.filename, !all])); }, "Expand or collapse all")))
      .children(this.files.map((f, n) => {
        const open = Boolean(this.expanded[f.filename]), isViewed = Boolean(d.viewed?.[f.filename]);
        const lines = open ? (f.patch ?? "").split("\n").slice(0, 1500) : [];
        return v_flex().id(`file-${n}`).rounded(6).when(open, e => e.border_1().border_color(t.border).overflow_hidden())
          .child(h_flex().id(`file-head-${n}`).h(30).px(6).gap(8).items_center().rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
            .when(open, e => e.bg(t.raised))
            .on_click((_e, cx) => { this.expanded = { ...this.expanded, [f.filename]: !open }; cx.notify(); })
            .child(icon(open ? "chevron-down" : "chevron-right").size(12).text_color(t.dim))
            .child(icon("dot-fill").size(12).text_color(statusColor(f.status)))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_family(mono).text_color(isViewed ? t.dim : t.foreground).child(f.filename))
            .child(div().text_size(11.5).font_family(mono).text_color(t.ansi2).child(`+${f.additions}`))
            .child(div().text_size(11.5).font_family(mono).text_color(t.ansi1).child(`−${f.deletions}`))
            .child(h_flex().id(`viewed-${n}`).gap(5).px(6).py(2).items_center().rounded(5).text_size(11.5).text_color(t.muted)
              .hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.toggleViewed(f.filename, cx); })
              .child(div().w(13).h(13).flex().items_center().justify_center().rounded(3).border_1().border_color(isViewed ? t.accent : t.input ?? t.border)
                .when(isViewed, e => e.bg(t.accent).child(icon("check").size(10).text_color(t.accent_foreground))))
              .child("Viewed")))
          .when(open, e => e.child(v_flex().font_family(mono).text_size(12).py(2).children(
            !f.patch ? [div().px(12).py(6).text_color(t.dim).child("No text diff (binary or too large)")] : lines.map((l, k) => {
              const kind = l[0];
              return div().id(`pl-${n}-${k}`).px(10).min_h(18).whitespace_nowrap().truncate()
                .when(kind === "+", e => e.bg(t.ansi2 + "18")).when(kind === "-", e => e.bg(t.ansi1 + "18"))
                .when(kind === "@", e => e.bg(t.raised).text_color(t.dim)).child(l.replace(/\t/g, "    ") || " ");
            }))));
      }));
  }

  // ---- render ----

  render(cx) {
    const t = this.t = colors();
    const showDetail = Boolean(this.detail), compact = showDetail;
    const title = this.view === "prs" ? "Pull requests" : "Issues";
    const listPane = v_flex().size_full().min_w(0).px(showDetail ? 14 : 0).pt(14).gap(10)
      .child(this.toolbar()).child(this.list(compact));
    return v_flex().id("prs-root").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_size_change((size, cx) => { this.width = size.width / (settings().zoom ?? 1); cx.notify(); })
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().h(36).flex_none().px(16).items_center().child(div().text_size(13.5).font_semibold().child(title)))
      .child(div().flex_1().min_h(0).child(showDetail
        ? h_flex().size_full()
          .when(!this.wide, e => e.child(div().w(Math.min(680, Math.max(380, this.width * 0.42))).flex_none().h_full().border_r(1).border_color(t.border).child(listPane)))
          .child(div().flex_1().min_w(0).h_full().child(this.detailView()))
        : h_flex().size_full().justify_center().child(div().w_full().max_w(1120).h_full().px(24).child(listPane))));
  }

  step(by, cx) {
    const items = this.visibleItems(), at = items.findIndex(i => i.key === this.selected);
    this.select(items[Math.max(0, Math.min(items.length - 1, at < 0 ? 0 : at + by))], cx);
  }

  key(e, cx) {
    if (this.typing) {
      if (e.key === "escape") { this.input.blur(); this.handle.focus(); cx.stop_propagation(); }
      return;
    }
    if (e.key === "down" || e.key === "j") this.step(1, cx);
    else if (e.key === "up" || e.key === "k") this.step(-1, cx);
    else if (e.key === "escape" && this.detail) { this.selected = null; this.detail = null; this.wide = false; }
    else if (e.key === "/") this.input.focus();
    else if (e.key === "r" && !e.modifiers?.platform && !e.modifiers?.control) this.refresh(cx);
    else if (e.key === "o" && this.detail) gh.open(this.detail.url);
    else return;
    cx.stop_propagation();
    cx.notify();
  }
}
