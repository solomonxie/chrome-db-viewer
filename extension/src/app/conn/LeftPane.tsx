// Left pane: Schema (lazy object tree with search highlight and type filter), Collections (named
// queries: Postman-style), Workflows (multi-step pipelines: dbt-style), and History.

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { ObjectNode, ObjectPath, ObjectType } from "@core/types";
import * as db from "../store/db";
import { readSchemaCache, writeSchemaCache } from "../store/schemaCache";
import { fmtAgo, fmtMs } from "../lib/format";
import { Highlight } from "../components/ui";
import { fuzzyMatch } from "../lib/fuzzy";
import { packCatalog, SEARCH_LIMIT, termRanges, type PackedCatalog } from "@core/catalog";
import { childrenOfIn, closeCatalog, loadCatalog, putCatalog, putPartialCatalog, searchCatalogIn } from "../store/catalogClient";
import { CATALOG_MAX_AGE_MS } from "../store/schemaCatalog";
import { roundedMeta } from "../lib/approxCount";
import { pathKey, type ConnCtx } from "./model";
import { Icon } from "../components/Icon";
import { isFavorite, loadFavorites, saveFavorites, toggleFavorite, type Favorite } from "../lib/favorites";
import type { NamedQuery } from "../../collections/model";
import { CollectionsTree } from "../collections/CollectionsTree";
import { WorkflowsList } from "../chains/WorkflowsList";
import { SaveAsNamedQuery } from "../collections/SaveAsNamedQuery";
import { ContextMenu } from "../components/ui";
import { Chevron, KindIcon, PaneSections } from "../components/TreeRow";

const OPENABLE = new Set<ObjectType>(["table", "view", "materialized_view", "dictionary", "file", "key"]);
/** Containers that can be starred too; a starred one opens its branch in the tree. */
const STARRABLE_CONTAINERS = new Set<ObjectType>(["database", "schema", "dataset"]);
const TYPE_FILTERS: { type: ObjectType; label: string }[] = [
  { type: "table", label: "Tables" },
  { type: "view", label: "Views" },
  { type: "materialized_view", label: "Materialized views" },
  { type: "function", label: "Functions" },
  { type: "dictionary", label: "Dictionaries" },
];

interface TreeState {
  children: Map<string, ObjectNode[]>;
  expanded: Set<string>;
  loading: Set<string>;
  errors: Map<string, string>;
}

export function LeftPane(props: {
  ctx: ConnCtx;
  activePath: ObjectPath | null;
  onOpen: (path: ObjectPath, newTab: boolean) => void;
  onOpenSql: (sql: string, title?: string) => void;
  /** History clicks; reuses a tab instead of opening a new one each time. */
  onOpenHistory?: (sql: string) => void;
  historyVersion: number;
  refreshKey: number;
  /** Collections tab: open a named query in a query tab bound to it. */
  onOpenNamedQuery?: (q: NamedQuery) => void;
  activeNamedQueryId?: string;
}) {
  const { ctx } = props;
  const { driver, nodeTypes } = ctx;
  // Where the tree starts: the top, or inside BigQuery's one project (Driver.rootPath).
  const root = useMemo(() => driver.rootPath?.() ?? [], [driver]);
  const rootKey = pathKey(root);
  const [tab, setTab] = useState<PaneTabKey | null>("items");
  const [q, setQ] = useState("");
  const [hidden, setHidden] = useState<Set<ObjectType>>(new Set());
  const [showTypeMenu, setShowTypeMenu] = useState(false);
  const [tree, setTree] = useState<TreeState>({ children: new Map(), expanded: new Set(), loading: new Set(), errors: new Map() });
  const [favorites, setFavorites] = useState<Favorite[]>([]);

  useEffect(() => {
    let cancelled = false;
    loadFavorites(ctx.cfg.id).then((f) => !cancelled && setFavorites(f), () => !cancelled && setFavorites([]));
    return () => {
      cancelled = true;
    };
  }, [ctx.cfg.id]);

  const star = (n: Pick<ObjectNode, "path" | "name" | "type">) => {
    setFavorites((list) => {
      const next = toggleFavorite(list, n);
      saveFavorites(ctx.cfg.id, next).catch((e) => ctx.toast(`Couldn't save the star: ${(e as Error).message}`));
      return next;
    });
  };

  const load = useCallback(
    async (parent: ObjectPath) => {
      const k = pathKey(parent);
      setTree((t) => ({ ...t, loading: new Set(t.loading).add(k) }));
      try {
        const nodes = await driver.listObjects(parent);
        for (const n of nodes) nodeTypes.set(pathKey(n.path), n.type);
        setTree((t) => {
          const children = new Map(t.children).set(k, nodes);
          const loading = new Set(t.loading);
          loading.delete(k);
          const errors = new Map(t.errors);
          errors.delete(k);
          return { ...t, children, loading, errors };
        });
        return nodes;
      } catch (e) {
        setTree((t) => {
          const loading = new Set(t.loading);
          loading.delete(k);
          return { ...t, loading, errors: new Map(t.errors).set(k, (e as Error).message) };
        });
        return [];
      }
    },
    [driver, nodeTypes],
  );

  // Open: show the items cached from the last visit right away, then reload them in the
  // background (the root and every open branch) and swap in the fresh lists. With nothing cached:
  // load the root and auto-expand single containers (one schema, Tables group) like TablePlus.
  const cacheReady = useRef(false);
  useEffect(() => {
    let cancelled = false;
    cacheReady.current = false;
    (async () => {
      const cached = await readSchemaCache(ctx.cfg.id);
      if (cancelled) return;
      if (cached?.children[rootKey]) {
        const children = new Map(Object.entries(cached.children));
        for (const nodes of children.values()) for (const n of nodes) nodeTypes.set(pathKey(n.path), n.type);
        setTree({ children, expanded: new Set(cached.expanded), loading: new Set(), errors: new Map() });
        cacheReady.current = true;
        // Root first, then the open branches, each replacing its cached list when it arrives.
        const open = cached.expanded.filter((k) => children.has(k));
        await load(root);
        await Promise.all(open.map((k) => load(JSON.parse(k) as ObjectPath)));
        if (cancelled) return;
        // Branches cached but folded are dropped, so opening one loads it fresh.
        setTree((t) => ({ ...t, children: new Map([...t.children].filter(([k]) => k === rootKey || t.expanded.has(k))) }));
        return;
      }
      setTree({ children: new Map(), expanded: new Set(), loading: new Set(), errors: new Map() });
      cacheReady.current = true;
      let level = await load(root);
      const expand: string[] = [];
      for (let depth = 0; depth < 3 && !cancelled; depth++) {
        const containers = level.filter((n) => n.hasChildren);
        const next = containers.length === 1 ? containers[0] : containers.find((n) => n.type === "group" && /tables/i.test(n.name));
        if (!next) break;
        expand.push(pathKey(next.path));
        level = await load(next.path);
      }
      if (!cancelled) setTree((t) => ({ ...t, expanded: new Set([...t.expanded, ...expand]) }));
    })();
    return () => {
      cancelled = true;
    };
  }, [load, props.refreshKey, ctx.cfg.id, nodeTypes, root, rootKey]);

  // Keep the cache in step with what's loaded and open (debounced).
  useEffect(() => {
    if (!cacheReady.current || !tree.children.has(rootKey)) return;
    const t = setTimeout(() => void writeSchemaCache(ctx.cfg.id, tree.children, tree.expanded), 500);
    return () => clearTimeout(t);
  }, [tree.children, tree.expanded, ctx.cfg.id, rootKey]);

  const toggle = (n: ObjectNode) => {
    const k = pathKey(n.path);
    const open = tree.expanded.has(k);
    setTree((t) => {
      const expanded = new Set(t.expanded);
      if (open) expanded.delete(k);
      else expanded.add(k);
      return { ...t, expanded };
    });
    if (!open && !tree.children.has(k)) void load(n.path);
  };


  const needle = q.trim().toLowerCase();
  const catalog = useCatalog(ctx, props.refreshKey);
  // Deferred: typing stays smooth while a search over millions of names catches up.
  const deferredNeedle = useDeferredValue(needle);
  // The list lives in the catalog worker; the page only gets the hits it shows.
  const [found, setFound] = useState<{ needle: string; hits: ObjectNode[] }>({ needle: "", hits: [] });
  const catalogHits = found.hits;
  // The box's text has moved on from the shown results: a search is on its way.
  const searching = !!needle && catalog.count > 0 && found.needle !== needle;
  useEffect(() => {
    if (!deferredNeedle || !catalog.count) {
      setFound({ needle: "", hits: [] });
      return;
    }
    let stale = false;
    searchCatalogIn(ctx.cfg.id, deferredNeedle, SEARCH_LIMIT).then(
      (hits) => !stale && setFound({ needle: deferredNeedle, hits }),
      () => !stale && setFound({ needle: deferredNeedle, hits: [] }),
    );
    return () => {
      stale = true;
    };
  }, [ctx.cfg.id, deferredNeedle, catalog.count, catalog.at]);
  // What's in a matching project / dataset, asked for only when it's shown (first 50 + a count).
  // Rows shown that way are remembered (a few hundred at most) so opening one knows its type.
  const shownNodes = useRef(new Map<string, ObjectNode>()).current;
  const childrenOf = useCallback(
    async (path: ObjectPath) => {
      const { items, total } = await childrenOfIn(ctx.cfg.id, path, DATASET_PREVIEW);
      if (shownNodes.size > 5000) shownNodes.clear();
      for (const n of items) shownNodes.set(pathKey(n.path), n);
      return { items: items.filter((n) => !hidden.has(n.type)), total };
    },
    [ctx.cfg.id, hidden, shownNodes],
  );
  // With a saved list, a search shows its results alone, grouped by dataset, so the tree's
  // name-only filter can't hide what the list finds (it matches "project.dataset.name").
  // Also while a first listing is under way and has names so far (catalog.count > 0).
  const catalogMode = !!needle && !!driver.listAllObjects && (catalog.at > 0 || catalog.count > 0);

  // With a search, show loaded nodes whose name (or a descendant's) matches; unmatched branches
  // hide. Everything under a node whose own name matches stays (search a project, see its datasets).
  const matches = useCallback(
    (n: ObjectNode): boolean => {
      if (!needle) return true;
      if (fuzzyMatch(n.name, needle)) return true;
      return (tree.children.get(pathKey(n.path)) ?? []).some(matches);
    },
    [needle, tree.children],
  );

  // Starred items leave the tree for the Favorites block at the top, except while searching,
  // when Favorites hides and they show in their place so the search finds them.
  const starredKeys = useMemo(() => new Set(favorites.map((f) => pathKey(f.path))), [favorites]);
  const pullStarred = !needle;

  /** A favorite as a tree node: the loaded one when its parent is loaded, else built from the star. */
  // A star on the tree's starting point (BigQuery's one project) would just repeat the tree.
  const shownFavorites = favorites.filter((f) => !hidden.has(f.type) && pathKey(f.path) !== rootKey);
  const favoriteNode = (f: Favorite): ObjectNode =>
    (tree.children.get(pathKey(f.path.slice(0, -1))) ?? []).find((n) => pathKey(n.path) === pathKey(f.path)) ?? {
      path: f.path,
      name: f.name,
      type: f.type,
      hasChildren: !OPENABLE.has(f.type),
    };

  const renderLevel = (parent: ObjectPath, depth: number, showAll = false): React.ReactNode[] => {
    const k = pathKey(parent);
    const nodes = tree.children.get(k) ?? [];
    const out: React.ReactNode[] = [];
    for (const n of nodes) {
      if (hidden.has(n.type)) continue;
      if (pullStarred && starredKeys.has(pathKey(n.path))) continue;
      if (!showAll && !matches(n)) continue;
      out.push(...renderNode(n, depth, showAll));
    }
    return out;
  };

  const renderNode = (n: ObjectNode, depth: number, showAll = false): React.ReactNode[] => {
    const out: React.ReactNode[] = [];
    {
      const self = !!needle && !showAll && !!fuzzyMatch(n.name, needle);
      const nk = pathKey(n.path);
      const open = tree.expanded.has(nk) || (!!needle && !showAll && n.hasChildren && tree.children.has(nk));
      const active = props.activePath && pathKey(props.activePath) === nk;
      const openable = OPENABLE.has(n.type);
      const starrable = openable || STARRABLE_CONTAINERS.has(n.type);
      out.push(
        <button
          key={nk}
          className={"node k-" + n.type + (active ? " active" : "") + (n.type === "group" ? " grp" : "")}
          style={{ paddingLeft: 4 + depth * 14, ["--depth" as string]: depth }}
          onClick={(e) => (openable ? props.onOpen(n.path, e.altKey || e.metaKey) : n.hasChildren && toggle(n))}
          onDoubleClick={() => openable && n.hasChildren && toggle(n)}
          onKeyDown={(e) => {
            if (starrable && e.key.toLowerCase() === "f" && !e.metaKey && !e.ctrlKey && !e.altKey) {
              e.preventDefault();
              star(n);
            }
          }}
          title={n.path.join(".") + (starrable ? " · F to star" : "")}
          role="treeitem"
          aria-expanded={n.hasChildren ? open : undefined}
        >
          <Chevron
            open={open}
            leaf={!n.hasChildren}
            loading={tree.loading.has(nk)}
            onToggle={(e) => {
              if (n.hasChildren) {
                e.stopPropagation();
                toggle(n);
              }
            }}
          />
          <KindIcon type={n.type} />
          <span className="nm">
            <Highlight text={n.name} needle={showAll ? "" : needle} fuzzy />
          </span>
          {n.meta && (
            <span className="meta" title={/^~?\d+$/.test(n.meta) ? `About ${Number(n.meta.replace("~", "")).toLocaleString()} rows (estimate)` : undefined}>
              {roundedMeta(n.meta, n.type)}
            </span>
          )}
          {starrable && <StarToggle on={starredKeys.has(nk)} name={n.name} onToggle={() => star(n)} />}
        </button>,
      );
      if (open) out.push(...renderLevel(n.path, depth + 1, showAll || self));
      const err = tree.errors.get(nk);
      if (err && open) {
        out.push(
          <div key={nk + ":err"} className="err" style={{ margin: "2px 6px 2px " + (22 + depth * 14) + "px" }}>
            {err}
          </div>,
        );
      }
    }
    return out;
  };

  const bodies: Record<PaneTabKey, React.ReactNode> = {
    items: (
      <>
        <div className="psearch">
          <Icon name="search" className="ico psearch-ico" />
          <input placeholder="Search schema" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQ("")} aria-label="Search schema" />
          {q && (
            <button className="btn icon ghost" onClick={() => setQ("")} title="Clear" aria-label="Clear search">
              <Icon name="clear" />
            </button>
          )}
          <button className="btn icon ghost" title="Object types" aria-pressed={hidden.size > 0} onClick={() => setShowTypeMenu(!showTypeMenu)} aria-label="Object types">
            <Icon name="filter" />
          </button>
        </div>
        {showTypeMenu && (
          <div className="typefilter">
            {TYPE_FILTERS.map((f) => (
              <label key={f.type}>
                <input
                  type="checkbox"
                  checked={!hidden.has(f.type)}
                  onChange={(e) => {
                    const h = new Set(hidden);
                    if (e.target.checked) h.delete(f.type);
                    else h.add(f.type);
                    setHidden(h);
                  }}
                />
                {f.label}
              </label>
            ))}
          </div>
        )}
        <div className="tree" role="tree">
          {tree.loading.has(rootKey) && !tree.children.has(rootKey) && <div className="empty">Loading…</div>}
          {tree.errors.get(rootKey) && <div className="err">{tree.errors.get(rootKey)}</div>}
          {pullStarred && shownFavorites.length > 0 && (
            <div className="favorites" role="group" aria-label="Favorites">
              <div className="fav-head">Favorites</div>
              {shownFavorites.flatMap((f) => renderNode(favoriteNode(f), 0))}
            </div>
          )}
          {!catalogMode && renderLevel(root, 0)}
          {needle && driver.listAllObjects && (
          <FoundSection
            catalog={catalog}
            hits={catalogHits.filter((n) => !hidden.has(n.type))}
            searching={searching}
            childrenOf={childrenOf}
            activePath={props.activePath}
            needle={needle}
            onOpen={(path, newTab) => {
              // Results aren't in the tree, so the table tab learns the type (view or table) here.
              const hit = catalogHits.find((n) => pathKey(n.path) === pathKey(path)) ?? shownNodes.get(pathKey(path));
              if (hit) ctx.nodeTypes.set(pathKey(path), hit.type);
              props.onOpen(path, newTab);
            }}
            isStarred={(path) => isFavorite(favorites, path)}
            onStar={star}
          />
          )}
        </div>
      </>
    ),
    collections: <CollectionsTree onOpenQuery={(q) => props.onOpenNamedQuery?.(q)} activeQueryId={props.activeNamedQueryId} toast={ctx.toast} />,
    workflows: <WorkflowsList toast={ctx.toast} />,
    history: (
      <HistoryList
        connectionId={ctx.cfg.id}
        onOpen={props.onOpenHistory ?? props.onOpenSql}
        version={props.historyVersion}
        dialect={ctx.driver.dialect.name}
        onSavedNamed={(q) => {
          setTab("collections");
          props.onOpenNamedQuery?.(q);
        }}
      />
    ),
  };

  return (
    <div className="pane-left">
      <PaneSections
        sections={TAB_KEYS.map((t) => ({ key: t, label: TAB_LABEL[t], icon: TAB_ICON[t], hint: TAB_HINT[t], body: bodies[t] }))}
        value={tab}
        onChange={setTab}
      />
    </div>
  );
}

/** Star on a tree row: always shown when starred, on hover otherwise. A span, since rows are buttons. */
function StarToggle({ on, name, onToggle }: { on: boolean; name: string; onToggle: () => void }) {
  return (
    <span
      className={"star" + (on ? " on" : "")}
      role="button"
      aria-pressed={on}
      aria-label={on ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
      title={on ? "Remove from favorites" : "Add to favorites"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <Icon name="star" className="ico sm" />
    </span>
  );
}

interface Catalog {
  /** How many names the saved list holds (0 until one exists); the list itself is in the worker. */
  count: number;
  /** What the last listing couldn't reach (a project it can't read, a region that failed …). */
  notes: string[];
  /** When it was listed; 0 when never. */
  at: number;
  refreshing: boolean;
  error?: string;
}

/**
 * The connection's object names for the schema search: the saved list right away, refreshed in
 * the background when it's older than CATALOG_MAX_AGE_MS (or missing), and on refresh().
 */
function useCatalog(ctx: ConnCtx, refreshKey: number): Catalog & { refresh: () => void } {
  const { driver } = ctx;
  const id = ctx.cfg.id;
  const [state, setState] = useState<Catalog>({ count: 0, notes: [], at: 0, refreshing: false });
  const running = useRef<AbortController | null>(null);
  /** A finished list is in the worker (loaded or just listed), so partial ones aren't wanted. */
  const hasSaved = useRef(false);

  const refresh = useCallback(() => {
    if (!driver.listAllObjects) return;
    running.current?.abort();
    const ac = new AbortController();
    running.current = ac;
    setState((s) => ({ ...s, refreshing: true, error: undefined }));
    // With no saved list yet, what's listed so far is searchable while the rest arrives. A
    // refresh over a saved list keeps searching the saved one until the new one is complete.
    const onProgress = (partial: PackedCatalog) => {
      if (ac.signal.aborted || hasSaved.current) return;
      void putPartialCatalog(id, partial).then(
        (info) => !ac.signal.aborted && !hasSaved.current && setState((s) => ({ ...s, count: info.count })),
        () => undefined,
      );
    };
    driver
      .listAllObjects(ac.signal, onProgress)
      .then(async ({ objects, packed, notes }) => {
        if (ac.signal.aborted) return;
        // Packed here if the driver didn't, then handed to the worker, which saves it.
        const info = await putCatalog(id, packed ?? packCatalog(objects ?? []), notes ?? [], Date.now(), driver.catalogScope?.());
        if (ac.signal.aborted) return;
        hasSaved.current = true;
        setState({ ...info, refreshing: false });
      })
      .catch((e: Error) => !ac.signal.aborted && setState((s) => ({ ...s, refreshing: false, error: e.message })));
  }, [driver, id]);

  useEffect(() => {
    if (!driver.listAllObjects) return;
    let cancelled = false;
    void loadCatalog(id).then(
      (info) => {
        if (cancelled) return;
        // Listed for other projects (BigQuery's scope changed in Edit connection): not shown, listed again.
        const sameScope = (info.scope ?? undefined) === (driver.catalogScope?.() ?? undefined);
        hasSaved.current = info.at > 0 && sameScope;
        if (info.count && sameScope) setState({ ...info, refreshing: false });
        if (!info.count || !sameScope || Date.now() - info.at > CATALOG_MAX_AGE_MS) refresh();
      },
      () => !cancelled && refresh(),
    );
    return () => {
      cancelled = true;
      running.current?.abort();
    };
  }, [driver, id, refresh, refreshKey]);
  // The worker's copy is let go when this connection's pane goes away; the saved one stays.
  useEffect(() => () => closeCatalog(id), [id]);

  return { ...state, refresh };
}

/** Search hits not already shown in the loaded tree, each with where it lives, and Refresh. */
/**
 * Search hits grouped under their schema / dataset, in first-hit order. A container hit (a
 * dataset that matches) is its own group's heading (`self`); a table goes under its parent.
 */
export function groupHits(hits: ObjectNode[]): { path: ObjectPath; self: boolean; type?: ObjectType; items: ObjectNode[] }[] {
  const groups = new Map<string, { path: ObjectPath; self: boolean; type?: ObjectType; items: ObjectNode[] }>();
  for (const n of hits) {
    const path = n.hasChildren ? n.path : n.path.slice(0, -1);
    const key = pathKey(path);
    let g = groups.get(key);
    if (!g) {
      g = { path, self: false, items: [] };
      groups.set(key, g);
    }
    if (n.hasChildren) {
      g.self = true;
      g.type = n.type;
    }
    else g.items.push(n);
  }
  return [...groups.values()];
}

/** Most tables listed under a matching dataset; the rest are counted. */
const DATASET_PREVIEW = 50;

/** Marks each search word where it appears in `text`, "-" and "_" alike (how results match). */
function TermHighlight({ text, needle }: { text: string; needle: string }) {
  const ranges = termRanges(text, needle);
  if (!ranges.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let i = 0;
  for (const [a, b] of ranges) {
    if (a > i) out.push(text.slice(i, a));
    out.push(<mark key={a}>{text.slice(a, b)}</mark>);
    i = b;
  }
  out.push(text.slice(i));
  return <>{out}</>;
}

/** One result group: its heading, the matching tables, and, for a matching project or dataset, what's in it. */
function FoundGroup(props: {
  group: ReturnType<typeof groupHits>[number];
  activePath: ObjectPath | null;
  needle: string;
  childrenOf: ChildrenOf;
  onOpen: (path: ObjectPath, newTab: boolean) => void;
  isStarred: (path: ObjectPath) => boolean;
  onStar: (n: Pick<ObjectNode, "path" | "name" | "type">) => void;
}) {
  const g = props.group;
  const inside = useChildren(props.childrenOf, g.self ? g.path : null);
  const seen = new Set(g.items.map((n) => pathKey(n.path)));
  const shown = g.self ? [...g.items, ...inside.items.filter((n) => !seen.has(pathKey(n.path)))] : g.items;
  const more = g.self ? Math.max(0, inside.total - inside.items.length) : 0;
  return (
        <div className="found-group" role="group" aria-label={g.path.join(".")}>
          <div className="found-headrow">
            <div className="found-head" title={g.path.join(".")}>
              {g.path.length > 1 && (
                <span className="found-parent">
                  <TermHighlight text={g.path.slice(0, -1).join(".")} needle={props.needle} />.
                </span>
              )}
              <span className="found-name">
                <TermHighlight text={g.path.at(-1)!} needle={props.needle} />
              </span>
            </div>
            {g.type && (
              <StarToggle on={props.isStarred(g.path)} name={g.path.at(-1)!} onToggle={() => props.onStar({ path: g.path, name: g.path.at(-1)!, type: g.type! })} />
            )}
          </div>
          {shown.map((n) => (
            <FoundRow key={pathKey(n.path)} node={n} depth={1} {...props} />
          ))}
          {g.self && inside.loaded && inside.total === 0 && <div className="empty">Nothing listed in it.</div>}
          {more > 0 && <div className="empty">{more.toLocaleString()} more; add part of a name to narrow</div>}
        </div>
  );
}

type ChildrenOf = (path: ObjectPath) => Promise<{ items: ObjectNode[]; total: number }>;

/** What's in a place, asked for when `path` is set (a group shown, a row expanded). */
function useChildren(childrenOf: ChildrenOf, path: ObjectPath | null): { items: ObjectNode[]; total: number; loaded: boolean } {
  const [state, setState] = useState<{ items: ObjectNode[]; total: number; loaded: boolean }>({ items: [], total: 0, loaded: false });
  const key = path ? pathKey(path) : "";
  useEffect(() => {
    if (!path) {
      setState({ items: [], total: 0, loaded: false });
      return;
    }
    let stale = false;
    childrenOf(path).then(
      (r) => !stale && setState({ ...r, loaded: true }),
      () => !stale && setState({ items: [], total: 0, loaded: true }),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [childrenOf, key]);
  return state;
}

/** A result row: a table opens; a dataset (under a matching project) expands in place. */
function FoundRow(props: {
  node: ObjectNode;
  depth: number;
  activePath: ObjectPath | null;
  needle: string;
  childrenOf: ChildrenOf;
  onOpen: (path: ObjectPath, newTab: boolean) => void;
  isStarred: (path: ObjectPath) => boolean;
  onStar: (n: Pick<ObjectNode, "path" | "name" | "type">) => void;
}) {
  const n = props.node;
  const [open, setOpen] = useState(false);
  const active = props.activePath && pathKey(props.activePath) === pathKey(n.path);
  const kids = useChildren(props.childrenOf, open ? n.path : null);
  return (
    <>
      <button
        className={"node" + (active ? " active" : "")}
        style={{ paddingLeft: 4 + props.depth * 12 }}
        onClick={(e) => (n.hasChildren ? setOpen(!open) : props.onOpen(n.path, e.altKey || e.metaKey))}
        title={n.path.join(".")}
        role="treeitem"
        aria-expanded={n.hasChildren ? open : undefined}
      >
        {n.hasChildren && <Chevron open={open} leaf={false} />}
        <KindIcon type={n.type} />
        <span className="nm">
          <TermHighlight text={n.name} needle={props.needle} />
        </span>
        <StarToggle on={props.isStarred(n.path)} name={n.name} onToggle={() => props.onStar(n)} />
      </button>
      {kids.items.map((k) => (
        <FoundRow key={pathKey(k.path)} {...props} node={k} depth={props.depth + 1} />
      ))}
      {open && kids.loaded && kids.total === 0 && <div className="empty" style={{ paddingLeft: 16 + props.depth * 12 }}>Nothing listed in it.</div>}
      {kids.total > kids.items.length && <div className="empty">{(kids.total - kids.items.length).toLocaleString()} more; search for one to narrow</div>}
    </>
  );
}

function FoundSection(props: {
  catalog: Catalog & { refresh: () => void };
  hits: ObjectNode[];
  /** A newer search is running; the hits shown are for the text before. */
  searching: boolean;
  /** The saved list's datasets in a project, or tables in a dataset / schema: first 50 + count. */
  childrenOf: ChildrenOf;
  activePath: ObjectPath | null;
  needle: string;
  onOpen: (path: ObjectPath, newTab: boolean) => void;
  isStarred: (path: ObjectPath) => boolean;
  onStar: (n: Pick<ObjectNode, "path" | "name" | "type">) => void;
}) {
  const { catalog } = props;
  const listed = catalog.at > 0;
  // A first listing with some names in: searches run on those while the rest arrives.
  const partial = !listed && catalog.count > 0;
  let empty = "";
  if (props.searching && props.hits.length === 0) empty = "Searching…";
  else if (props.hits.length === 0) {
    if (partial) empty = `No match in the ${catalog.count.toLocaleString()} names listed so far. Still listing…`;
    else if (!listed) empty = catalog.refreshing ? "Listing every table…" : "";
    else if (catalog.refreshing) empty = "No match in the saved names. Still refreshing…";
    else empty = "No tables, views or datasets match.";
  }
  return (
    <div className={"favorites found" + (props.searching && props.hits.length ? " stale" : "")} role="group" aria-label="In the database" aria-busy={props.searching}>
      <div className="fav-head">
        In the database
        {props.searching && <span className="muted"> · searching…</span>}
      </div>
      {empty && <div className="empty">{empty}</div>}
      {groupHits(props.hits).map((g) => (
        <FoundGroup key={pathKey(g.path)} group={g} {...props} />
      ))}
      {props.hits.length >= SEARCH_LIMIT && (
        <div className="empty">Showing the first {SEARCH_LIMIT} matches; add a word to narrow.</div>
      )}
      {catalog.error && <div className="err">Refresh failed: {catalog.error}</div>}
      <div className="catalog-foot">
        <span className="muted">
          {partial
            ? `Still listing · ${catalog.count.toLocaleString()} names so far`
            : catalog.refreshing
              ? "Refreshing names…"
              : listed
                ? `${catalog.count.toLocaleString()} names · listed ${fmtAgo(catalog.at)}`
                : ""}
        </span>
        <button className="btn ghost sm" onClick={catalog.refresh} disabled={catalog.refreshing} title="List every table name again">
          Refresh
        </button>
      </div>
    </div>
  );
}

// Collections and Workflows are separate tabs: one holds reusable named queries, the other
// pipelines built from them. Each is a folding section; one is open at a time.
const TAB_KEYS = ["items", "collections", "workflows", "history"] as const;
type PaneTabKey = (typeof TAB_KEYS)[number];
const TAB_LABEL = { items: "Schema", collections: "Collections", workflows: "Workflows", history: "History" } as const;
const TAB_ICON = { items: "items", collections: "collections", workflows: "workflow", history: "history" } as const;
const TAB_HINT = {
  items: "Tables, views and other objects",
  collections: "Named queries in folders, with variables and environments (⌘S in a query tab saves here)",
  workflows: "Multi-step pipelines: queries, local transforms, variables, exports and checks",
  history: "Every statement run on this connection, newest first",
} as const;

function HistoryList({ connectionId, onOpen, version, dialect, onSavedNamed }: { connectionId: string; onOpen: (sql: string) => void; version: number; dialect: ConnCtx["driver"]["dialect"]["name"]; onSavedNamed: (q: NamedQuery) => void }) {
  const [rows, setRows] = useState<db.HistoryEntry[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; sql: string } | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [show, setShow] = useState<HistoryFilter>("typed");
  useEffect(() => {
    db.historyFor(connectionId).then(setRows, () => setRows([]));
  }, [connectionId, version]);
  const hits = useMemo(() => filterHistory(rows, show, q), [rows, show, q]);
  return (
    <>
      <div className="psearch">
        <input placeholder="Search history" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search history" />
      </div>
      <div className="seg hseg" role="group" aria-label="Which statements to show">
        {(["typed", "all"] as const).map((v) => (
          <button key={v} aria-pressed={show === v} onClick={() => setShow(v)}>
            {v === "typed" ? "Typed by me" : "All, incl. browsing"}
          </button>
        ))}
      </div>
      <div className="hlist">
        {hits.length === 0 && <div className="empty">{show === "typed" ? "No queries typed yet. Run one in a query tab and it shows up here." : "Nothing run yet."}</div>}
        {hits.map((r) => (
          <button
            key={r.id}
            className={"hitem" + (r.error ? " error" : "")}
            onClick={() => onOpen(r.sql)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, sql: r.sql });
            }}
            title={r.error ?? r.sql}
          >
            <code>
              <Highlight text={r.sql.replace(/\s+/g, " ")} needle={q} />
            </code>
            <small>
              {sourceLabel(r.source)} · {fmtAgo(r.at)}
              {r.ms !== undefined && ` · ${fmtMs(r.ms)}`}
              {r.rows !== undefined && ` · ${r.rows} rows`}
              {r.error && " · error"}
              <span
                className="hsave"
                role="button"
                title="Save to a collection"
                aria-label="Save to a collection"
                onClick={(e) => {
                  e.stopPropagation();
                  setSaving(r.sql);
                }}
              >
                <Icon name="named-query" className="ico sm" /> Save
              </span>
            </small>
          </button>
        ))}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Open", onClick: () => onOpen(menu.sql) },
            { label: "Copy SQL", onClick: () => void navigator.clipboard.writeText(menu.sql) },
            { label: "Save to a collection…", onClick: () => setSaving(menu.sql) },
          ]}
        />
      )}
      {saving !== null && <SaveAsNamedQuery sql={saving} dialect={dialect} connectionId={connectionId} onClose={() => setSaving(null)} onSaved={onSavedNamed} />}
    </>
  );
}

export type HistoryFilter = "typed" | "all";

/** "typed" keeps statements run from a query tab and commits; "all" adds the SELECTs browsing generates. */
export function filterHistory(rows: db.HistoryEntry[], show: HistoryFilter, needle: string): db.HistoryEntry[] {
  const n = needle.toLowerCase();
  return rows.filter((r) => (show === "all" || (r.source ?? "editor") !== "browse") && r.sql.toLowerCase().includes(n));
}

function sourceLabel(source: db.HistorySource | undefined): string {
  return { editor: "Typed", browse: "Browsing", apply: "Commit" }[source ?? "editor"];
}
