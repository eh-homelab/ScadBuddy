import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Loader2Icon } from "lucide-react";
import { api } from "../api/client";
import type {
  Activity,
  ActivityFacets,
  ActivityPage as ActivityPageData,
} from "../api/types";
import { ACTIVITY_STATUSES } from "../components/activity/labels";
import { ActivityDrawer } from "../components/activity/ActivityDrawer";
import { ActivityTable } from "../components/activity/ActivityTable";
import { NeedsYouSection } from "../components/activity/NeedsYou";
import { QueryBox } from "../components/activity/QueryBox";
import { activityFields } from "../components/activity/queryFields";
import { HeldFacets } from "../components/activity/renderers/prints";
import { TimeRangePicker } from "../components/activity/TimeRangePicker";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  isActivityFiltered,
  joinList,
  parseActivityQuery,
  rangeParams,
  splitList,
  toActivityParams,
  type ActivityQuery,
} from "../lib/activityQuery";
import { queryFromText, textFromQuery } from "../lib/queryTokens";
import type { TimeRange } from "../lib/timeRange";
import { useAsync } from "../lib/useAsync";
import { getRealtime } from "../lib/realtime";

const PAGE = 50;
/** The API's largest page; a live re-read of what is loaded stays within it. */
const MAX_LOADED = 200;
/** The facets are an aggregate: a burst of changes re-reads them at most this often. */
const FACETS_EVERY_MS = 3000;
const LIST_DEBOUNCE_MS = 500;
const LIST_MAX_WAIT_MS = 2000;

/** The facets' time window for a `from|to` key. */
function factsRange(rangeKey: string): { since?: string; until?: string } {
  const [from = "", to = ""] = rangeKey.split("|");
  return rangeParams({ from, to });
}

/**
 * The typed query without a status the API does not know (it answers 422), nor a kind
 * the facets do not list once they loaded: a value being typed (`status:fai`) filters
 * nothing until it is whole. The box keeps the text.
 */
function knownOnly(
  query: ActivityQuery,
  facets: ActivityFacets | undefined,
): ActivityQuery {
  const statuses = new Set<string>(facets?.statuses ?? ACTIVITY_STATUSES);
  const kinds = facets ? new Set(facets.kinds.map((k) => k.key)) : null;
  return {
    ...query,
    status: joinList(splitList(query.status).filter((s) => statuses.has(s))),
    kind: kinds
      ? joinList(splitList(query.kind).filter((k) => kinds.has(k)))
      : query.kind,
  };
}

export function ActivityPage() {
  const [params, setParams] = useSearchParams();
  const query = parseActivityQuery(params);
  const key = toActivityParams(query).toString();
  // How many rows to hold for this query. A live re-read asks for that many, so rows
  // already loaded stay current and a new row cannot open a gap before the next page.
  const want = useRef({ key, count: PAGE });
  // Pages appended past the cap, by cursor. While any are held the list is not re-read
  // (a new row would open a gap before them); the facets stay live.
  const [older, setOlder] = useState<{
    key: string;
    items: Activity[];
    cursor: string | null;
  } | null>(null);
  const olderRef = useRef(older);
  const dataRef = useRef<{ key: string; data: ActivityPageData } | undefined>(
    undefined,
  );
  const gate = useRef<{
    range: string | null;
    loaded: boolean;
    last: number;
    pending: Promise<ActivityFacets> | null;
    timer: ReturnType<typeof setTimeout> | undefined;
  }>({ range: null, loaded: false, last: 0, pending: null, timer: undefined });
  const rangeKey = `${query.from}|${query.to}`;
  const rangeRef = useRef(rangeKey);
  useEffect(() => {
    rangeRef.current = rangeKey;
  });
  // A query change drops the pages appended under the old one.
  const [seenKey, setSeenKey] = useState(key);
  if (seenKey !== key) {
    setSeenKey(key);
    setOlder(null);
  }

  const facets = useAsync(
    () => {
      const g = gate.current;
      const read = () =>
        api
          .activityFacets(factsRange(rangeRef.current))
          .then((f) => {
            g.loaded = true;
            return f;
          });
      // Only a live re-read is throttled; a first read (until one lands: a mount's effect
      // can run twice), or one for another range, is not.
      if (g.range !== rangeKey || !g.loaded) {
        g.range = rangeKey;
        clearTimeout(g.timer);
        g.pending = null;
        g.last = Date.now();
        return read();
      }
      const wait = g.last + FACETS_EVERY_MS - Date.now();
      if (wait <= 0) {
        g.last = Date.now();
        return read();
      }
      g.pending ??= new Promise<ActivityFacets>((resolve, reject) => {
        g.timer = setTimeout(() => {
          g.pending = null;
          g.last = Date.now();
          read().then(resolve, reject);
        }, wait);
      });
      return g.pending;
    },
    [rangeKey],
    ["activity"],
  );
  // When the rows on screen were read: an older page reads the same window, so a relative
  // range (`now-7d`) does not move between pages.
  const readAt = useRef(new Date());
  const list = useAsync(() => {
    if (want.current.key !== key) {
      want.current = { key, count: PAGE };
      olderRef.current = null;
    }
    const kept = dataRef.current;
    if (olderRef.current?.key === key && kept?.key === key)
      return Promise.resolve(kept.data);
    readAt.current = new Date();
    return api.listActivity(query, { limit: want.current.count, now: readAt.current });
  }, [key]);
  // The list re-reads on `activity` signals, but a burst (every render writes several) is
  // read once: signals within LIST_DEBOUNCE_MS merge, and none waits past LIST_MAX_WAIT_MS.
  const { refresh: refreshList, staleFor: listStaleFor } = list;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = 0;
    const schedule = () => {
      clearTimeout(timer);
      const now = Date.now();
      if (first === 0) first = now;
      timer = setTimeout(
        () => {
          first = 0;
          refreshList();
        },
        Math.max(0, Math.min(LIST_DEBOUNCE_MS, first + LIST_MAX_WAIT_MS - now)),
      );
    };
    const stop = getRealtime().subscribe("activity", (_signal, confirmation) => {
      // The confirmation is news only if something passed since the first read (#1039).
      if (!confirmation) return schedule();
      void listStaleFor("activity", confirmation).then((stale) => {
        if (stale) schedule();
      });
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [refreshList, listStaleFor]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState<string>();
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    dataRef.current = list.data ? { key, data: list.data } : undefined;
  }, [list.data, key]);
  useEffect(() => {
    const g = gate.current;
    return () => {
      clearTimeout(g.timer);
      g.pending = null;
    };
  }, []);

  // The box's text as typed, with the URL it was typed on (`from`) and the URL it produced
  // (`key`). While the URL is either, the box shows the text as typed: a half-typed `status:`
  // filters nothing, the caret stays, and the router applies the navigation as a transition,
  // after the text. Any other URL (a link, back to another query, Clear) shows `textFromQuery`.
  const [typed, setTyped] = useState<{ text: string; from: string; key: string } | null>(null);
  const boxText =
    typed && (typed.key === key || typed.from === key) ? typed.text : textFromQuery(query);
  // Memoized: the box re-reads an open list when its fields change identity.
  const fields = useMemo(
    () => activityFields(facets.data, splitList(query.kind)),
    [facets.data, query.kind],
  );

  function onText(text: string, { typing }: { typing: boolean }) {
    // The facets that are keys are those of the kind the text selects; before the facets
    // load, those the URL already holds (any other facet token joins `q` until then).
    const kinds = splitList(queryFromText(text, new Set(), query).kind);
    const names = new Set(
      facets.data
        ? activityFields(facets.data, kinds).map((f) => f.key)
        : Object.keys(query.facets),
    );
    const next = toActivityParams(
      knownOnly(queryFromText(text, names, query), facets.data),
    );
    setTyped({ text, from: key, key: next.toString() });
    setParams(next, { replace: typing });
  }

  function onRange(range: TimeRange) {
    const next = toActivityParams({ ...query, ...range });
    setTyped((t) =>
      t && (t.key === key || t.from === key) ? { text: t.text, from: key, key: next.toString() } : null,
    );
    setParams(next);
  }

  function clear() {
    setTyped(null);
    setParams(new URLSearchParams());
  }

  const held = older?.key === key ? older : null;
  const base = list.data?.items ?? [];
  const items = [
    ...base,
    ...(held?.items ?? []).filter((i) => !base.some((b) => b.id === i.id)),
  ];
  const hasMore = held ? held.cursor !== null : list.data?.next_cursor != null;
  const capped = base.length >= MAX_LOADED;

  useEffect(() => {
    setLoadingMore(false);
  }, [list.data]);

  function keepOlder(next: typeof older) {
    olderRef.current = next;
    setOlder(next);
  }

  function loadMore() {
    setLoadingMore(true);
    setMoreFailed(undefined);
    if (!capped) {
      const previous = want.current.count;
      want.current = { key, count: Math.min(MAX_LOADED, base.length + PAGE) };
      list.refresh(undefined, () => {
        want.current = { key, count: previous };
        setLoadingMore(false);
        setMoreFailed(key);
      });
      return;
    }
    const cursor = held ? held.cursor : (list.data?.next_cursor ?? null);
    if (!cursor) return;
    // Freeze before asking, so a live re-read cannot move the base past the cursor.
    const before = held;
    keepOlder({ key, items: before?.items ?? [], cursor });
    api.listActivity(query, { cursor, limit: PAGE, now: readAt.current }).then(
      (page) => {
        keepOlder({
          key,
          items: [...(before?.items ?? []), ...page.items],
          cursor: page.next_cursor,
        });
        setLoadingMore(false);
      },
      () => {
        keepOlder(before);
        setLoadingMore(false);
        setMoreFailed(key);
      },
    );
  }

  function showLatest() {
    want.current = { key, count: PAGE };
    keepOlder(null);
    list.refresh();
  }

  return (
    // #3747 — the page is its own scroll container, as every page is: the shell's
    // <main> clips, so a page that does not scroll cannot reach what is below the fold.
    <div className="h-full overflow-y-auto" data-testid="activity-page">
      <div className="mx-auto flex max-w-page flex-col gap-4 px-4 py-6">
        <h1 className="text-xl font-semibold tracking-tight">Activity</h1>
        {/* #6399 — everything waiting on the person (#4813: what an MCP client prepared among it). */}
        <NeedsYouSection />
        <div
          role="search"
          aria-label="Activity filters"
          className="flex flex-wrap items-center gap-2"
        >
          <div className="w-full min-w-0 sm:w-auto sm:flex-1">
            <QueryBox
              value={boxText}
              fields={fields}
              onChange={onText}
              label="Search activity"
              placeholder="Search, or key:value"
            />
          </div>
          <TimeRangePicker
            value={{ from: query.from, to: query.to }}
            onChange={onRange}
          />
          {isActivityFiltered(query) && (
            <Button type="button" variant="ghost" size="sm" onClick={clear}>
              Clear
            </Button>
          )}
        </div>
        {list.error ? (
          <p role="alert" className="text-[13px] text-warn">
            Could not load activity: {list.error.message}
          </p>
        ) : list.loading ? (
          <div
            role="status"
            aria-label="Loading activity"
            className="flex flex-col gap-2"
          >
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
            No activity matches.
          </p>
        ) : (
          <ActivityTable items={items} facets={facets.data} onOpen={setOpen} />
        )}
        {moreFailed === key && (
          <p role="alert" className="text-[13px] text-warn">
            Could not load more. Try again.
          </p>
        )}
        {held && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            Live updates paused, showing older activity.
            <Button size="sm" variant="outline" onClick={showLatest}>
              Show latest
            </Button>
          </p>
        )}
        {hasMore && (
          <div className="flex justify-center">
            <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
              {loadingMore && <Loader2Icon className="animate-spin" />}
              Load more
            </Button>
          </div>
        )}
        {/* Keyed: each row's drawer captures its own opener for focus return. */}
        {open && (
          <HeldFacets.Provider value={facets.data}>
            <ActivityDrawer key={open} id={open} onClose={() => setOpen(null)} />
          </HeldFacets.Provider>
        )}
      </div>
    </div>
  );
}
