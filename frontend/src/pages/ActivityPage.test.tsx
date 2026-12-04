import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { server } from "../mocks/server";
import { fakeRealtime } from "../lib/realtime.fake";
import { getRealtime } from "../lib/realtime";
import { seedActivity, setActivityFacets, setActivityListCursor } from "../mocks/features/activity";
import { resetMockState } from "../mocks/handlers";
import { renderPage } from "../test/utils";
import type { Activity } from "../api/types";
import { principalLabel } from "../components/activity/labels";
import { ActivityPage } from "./ActivityPage";

function Location() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function Back() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => void navigate(-1)}>
        Go back
      </button>
      <button type="button" onClick={() => void navigate("/activity?kind=render")}>
        Open renders
      </button>
    </>
  );
}

const box = () =>
  screen.getByRole("combobox", { name: "Search activity" }) as HTMLInputElement;
const location = () => screen.getByTestId("location").textContent;

// A role query walks every row; with 250 of them it alone outlasts a loaded runner.
const button = (name: string) => screen.getByText(name, { selector: "button" });

function render(route = "/activity") {
  return renderPage(
    <>
      <ActivityPage />
      <Location />
      <Back />
    </>,
    { route },
  );
}

function activity(
  id: string,
  at: string,
  extra: Partial<Activity> = {},
): Activity {
  return {
    id,
    kind: "render",
    status: "running",
    title: `Row ${id}`,
    principal: "browser",
    session: null,
    via_tool: null,
    subject: "",
    parent_id: null,
    detail: {},
    created_at: at,
    updated_at: at,
    finished_at: null,
    ...extra,
  };
}

/** `count` rows, newest first, one minute apart. */
function many(count: number): Activity[] {
  return Array.from({ length: count }, (_, i) =>
    activity(
      `r${String(i).padStart(3, "0")}`,
      new Date(Date.UTC(2026, 9, 9, 12) - i * 60_000).toISOString(),
    ),
  );
}

describe("labels", () => {
  it("names the principals", () => {
    expect(principalLabel("browser")).toBe("You");
    expect(principalLabel("system")).toBe("System");
    expect(principalLabel(null)).toBe("Unknown");
    expect(principalLabel("token:t1")).toBe("token:t1");
    expect(principalLabel("Zo%C3%AB")).toBe("Zoë");
    expect(principalLabel("100%")).toBe("100%");
  });
});

/** The seeded rows are from 2026-10-09: the default seven-day range holds them at this time. */
const NOW = new Date("2026-10-10T00:00:00Z");

describe("ActivityPage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    resetMockState();
    window.localStorage.clear();
  });
  afterEach(() => vi.useRealTimers());

  it("completes the facets' kinds in the box, including a kind it has no code for", async () => {
    const { user } = render();
    await user.type(box(), "kind:");
    expect(
      await screen.findByRole("option", { name: /Install a font/ }),
    ).toBeInTheDocument();
  });

  it("is its own scroll container, so rows below the filters can be reached (#3747)", async () => {
    render();
    await screen.findAllByTestId(/^activity-row-/);
    expect(screen.getByTestId("activity-page")).toHaveClass("h-full", "overflow-y-auto");
  });

  it("names a subject by its label, and filters by its reference (#3856)", async () => {
    const facets = await (await fetch("/api/v1/activity/facets")).json();
    setActivityFacets({
      ...facets,
      subjects: [
        { value: "keychain", count: 4, label: "Name Keychain" },
        { value: "library:89", count: 3 },
      ],
    });
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), "subject:");
    await user.click(await screen.findByRole("option", { name: /Library file 89/ }));
    await waitFor(() => expect(location()).toContain("subject=library%3A89"));
    expect(box()).toHaveValue("subject:library:89 ");
  });

  it("filters by a status typed in the box, and keeps it in the URL", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), "status:fail");
    await screen.findByRole("option", { name: /Failed/ });
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(1),
    );
    expect(location()).toBe("/activity?status=failed");
  });

  it("leaves a half-typed status or kind out of the read, and keeps the table", async () => {
    const list = vi.spyOn(api, "listActivity");
    const { user } = render();
    const rows = (await screen.findAllByTestId(/^activity-row-/)).length;
    await user.type(box(), "status:fai");
    expect(box()).toHaveValue("status:fai");
    expect(location()).toBe("/activity");
    await user.keyboard("{Escape}");
    await user.type(box(), " kind:rend");
    expect(location()).toBe("/activity");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(rows);
    for (const [query] of list.mock.calls) {
      expect(query.status).toBe("");
      expect(query.kind).toBe("");
    }
  });

  it("offers a kind’s own facets once the kind is selected", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.click(box());
    await user.keyboard("{Control>} {/Control}");
    await screen.findByRole("option", { name: /Kind/ });
    expect(screen.queryByRole("option", { name: /Template/ })).toBeNull();
    await user.keyboard("{Escape}");
    await user.type(box(), "kind:render ");
    await user.keyboard("{Control>} {/Control}");
    expect(await screen.findByRole("option", { name: /Template/ })).toBeInTheDocument();
  });

  it("offers a facet's named values by name, and filters by the value (#4442 review)", async () => {
    const garage = "00000000-0000-4000-8000-0000000000aa";
    const facets = await (await fetch("/api/v1/activity/facets")).json();
    setActivityFacets({
      ...facets,
      kinds: [
        ...facets.kinds.filter((k: { key: string }) => k.key !== "print_run"),
        {
          key: "print_run",
          label: "Print",
          facets: [
            {
              name: "printer",
              type: "keyword",
              label: "Printer",
              filterable: true,
              options: [{ value: garage, label: "Garage" }],
            },
          ],
        },
      ],
    });
    const { user } = render("/activity?kind=print_run");
    expect(box()).toHaveValue("kind:print_run");
    await screen.findByText("No activity matches.");
    await user.type(box(), " printer:");
    await user.click(await screen.findByRole("option", { name: /Garage/ }));
    await waitFor(() => expect(location()).toContain(`facet.printer=${garage}`));
    expect(box()).toHaveValue(`kind:print_run printer:${garage} `);
  });

  it("keeps the text as typed while the URL catches up", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), "status:");
    // A key with no value filters nothing; the box still shows it, caret at the end.
    expect(location()).toBe("/activity");
    expect(box()).toHaveValue("status:");
    expect(box().selectionStart).toBe("status:".length);
    await user.keyboard("{Escape}");
    await user.type(box(), "failed  boxes");
    expect(location()).toBe("/activity?status=failed&q=boxes");
    expect(box()).toHaveValue("status:failed  boxes");
  });

  it("shows the URL's query when the URL changes from outside", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), "status:");
    await user.click(screen.getByRole("button", { name: "Open renders" }));
    await waitFor(() => expect(box()).toHaveValue("kind:render"));
  });

  it("replaces the history entry while typing, and adds one on an accept", async () => {
    const { user } = render();
    await user.click(screen.getByRole("button", { name: "Open renders" }));
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), " boxes");
    expect(location()).toBe("/activity?kind=render&q=boxes");
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(location()).toBe("/activity"));
    await user.type(box(), "status:fail");
    await screen.findByRole("option", { name: /Failed/ });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(location()).toBe("/activity?status=failed"));
    await user.click(screen.getByRole("button", { name: "Go back" }));
    // `status:fail` is no status: it never reached the URL.
    await waitFor(() => expect(location()).toBe("/activity"));
  });

  it("shows the earlier query in the box after Back from a picked value (#9670)", async () => {
    seedActivity([
      activity("ok", "2026-10-09T12:00:00Z", { status: "succeeded" }),
      activity("bad", "2026-10-09T11:00:00Z", { status: "failed" }),
    ]);
    const { user } = render();
    await user.click(screen.getByRole("button", { name: "Open renders" }));
    await waitFor(() => expect(box()).toHaveValue("kind:render"));
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(2),
    );
    await user.type(box(), " status:");
    await user.click(await screen.findByRole("option", { name: /Failed/ }));
    await waitFor(() => expect(location()).toBe("/activity?kind=render&status=failed"));
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(1),
    );
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(location()).toBe("/activity?kind=render"));
    expect(box()).toHaveValue("kind:render");
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(2),
    );
  });

  it("sets the range from the picker, and Back restores it", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.click(screen.getByRole("button", { name: "Last 7 days" }));
    await user.click(screen.getByRole("button", { name: "Last 24 hours" }));
    await waitFor(() => expect(location()).toBe("/activity?from=now-24h"));
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(location()).toBe("/activity"));
  });

  it("reads a range that does not resolve as the default range", async () => {
    const facets = vi.spyOn(api, "activityFacets");
    const { user } = render("/activity?from=garbage");
    await screen.findAllByTestId(/^activity-row-/);
    expect(screen.getByRole("button", { name: "Last 7 days" })).toBeInTheDocument();
    expect(facets).toHaveBeenLastCalledWith({
      since: new Date(NOW.getTime() - 7 * 86_400_000).toISOString(),
    });
    await user.type(box(), "boxes");
    expect(location()).toBe("/activity?q=boxes");
  });

  it("drops the typed text on a range change once the URL came from elsewhere", async () => {
    const { user } = render();
    await screen.findAllByTestId(/^activity-row-/);
    await user.type(box(), "status:failed");
    await user.click(screen.getByRole("button", { name: "Open renders" }));
    await waitFor(() => expect(box()).toHaveValue("kind:render"));
    await user.click(screen.getByRole("button", { name: "Last 7 days" }));
    await user.click(screen.getByRole("button", { name: "Last 24 hours" }));
    await waitFor(() => expect(location()).toBe("/activity?kind=render&from=now-24h"));
    expect(box()).toHaveValue("kind:render");
  });

  it("still filters by a legacy since=24h", async () => {
    seedActivity([
      activity("recent", "2026-10-09T12:00:00Z"),
      activity("old", "2026-10-08T12:00:00Z"),
    ]);
    const facets = vi.spyOn(api, "activityFacets");
    render("/activity?since=24h");
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(1),
    );
    expect(screen.getByTestId("activity-row-recent")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Last 24 hours" })).toBeInTheDocument();
    expect(facets).toHaveBeenLastCalledWith({
      since: new Date(NOW.getTime() - 24 * 3_600_000).toISOString(),
    });
  });

  it("reads the facets for the range as it stands at each read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    const facets = vi.spyOn(api, "activityFacets");
    render("/activity?from=now-1h");
    await screen.findByText("No activity matches.");
    await vi.advanceTimersByTimeAsync(7000);
    await realtime.signal("activity", "activity.changed");
    const first = Date.parse(facets.mock.calls[0]?.[0]?.since ?? "");
    expect(first).toBe(NOW.getTime() - 3_600_000);
    await waitFor(() => expect(facets.mock.calls.length).toBeGreaterThan(1));
    // The window moved with the clock: `now` is resolved again at each read.
    const last = Date.parse(facets.mock.lastCall?.[0]?.since ?? "");
    expect(last - first).toBeGreaterThanOrEqual(7000);
  });

  it("updates live when an activity changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    render();
    await screen.findAllByTestId(/^activity-row-/);
    seedActivity([
      {
        id: "render:new",
        kind: "render",
        status: "running",
        title: "Render lid",
        principal: "browser",
        session: null,
        via_tool: null,
        subject: "",
        parent_id: null,
        detail: {},
        created_at: "2026-10-09T11:00:00Z",
        updated_at: "2026-10-09T11:00:00Z",
        finished_at: null,
      },
    ]);
    await realtime.signal("activity", "activity.changed", {
      activity_id: "render:new",
    });
    expect(await screen.findByText("Render lid")).toBeInTheDocument();
  });

  it("loads more, and a live insert loses no row", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    seedActivity(many(60));
    const { user } = render();
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50),
    );
    await user.click(button("Load more"));
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(60),
    );
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    seedActivity([activity("new", "2026-10-09T13:00:00Z"), ...many(60)]);
    await realtime.signal("activity", "activity.changed", {
      activity_id: "new",
    });
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(61),
    );
    expect(screen.getByTestId("activity-row-r059")).toBeInTheDocument();
  });

  it("shows a deep link's query in the box", async () => {
    render("/activity?kind=render&facet.slug=box");
    expect(box()).toHaveValue("kind:render slug:box");
    await screen.findAllByTestId(/^activity-row-/);
  });

  it("shows an applied value the facets do not list, and clears it", async () => {
    const { user } = render("/activity?principal=ghost&from=now-24h");
    expect(box()).toHaveValue("by:ghost");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(location()).toBe("/activity"));
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("nests a child under its parent when both are loaded", async () => {
    seedActivity([
      activity("child", "2026-10-09T12:05:00Z", { parent_id: "parent" }),
      activity("other", "2026-10-09T12:03:00Z"),
      activity("parent", "2026-10-09T12:00:00Z"),
    ]);
    render();
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(3),
    );
    const order = screen
      .getAllByTestId(/^activity-row-/)
      .map((r) => r.getAttribute("data-testid"));
    expect(order).toEqual([
      "activity-row-other",
      "activity-row-parent",
      "activity-row-child",
    ]);
    expect(
      within(screen.getByTestId("activity-row-child"))
        .getByText("Row child")
        .closest("td"),
    ).toHaveClass("pl-8");
  });

  it("keeps the loaded rows when a Load more fails, and says to try again", async () => {
    seedActivity(many(60));
    const { user } = render();
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50),
    );
    server.use(
      http.get("/api/v1/activity", () =>
        HttpResponse.json({ detail: "down" }, { status: 500 }),
      ),
    );
    await user.click(button("Load more"));
    expect(
      await screen.findByText("Could not load more. Try again."),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50);
    expect(button("Load more")).toBeEnabled();
  });

  it("reads an older page over the same window as the rows it follows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    seedActivity(many(260));
    const seen: { cursor: string | null; since: string | null }[] = [];
    server.events.on("request:start", ({ request }) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v1/activity")
        seen.push({ cursor: url.searchParams.get("cursor"), since: url.searchParams.get("since") });
    });
    const { user } = render();
    for (const n of [50, 100, 150, 200]) {
      if (n > 50) await user.click(button("Load more"));
      await waitFor(() =>
        expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(n),
      );
    }
    const base = seen.filter((r) => r.cursor === null).at(-1)!;
    vi.setSystemTime(new Date(Date.now() + 3_600_000));
    await user.click(button("Load more"));
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(250),
    );
    server.events.removeAllListeners("request:start");
    expect(seen.find((r) => r.cursor !== null)?.since).toBe(base.since);
  });

  it("pauses live updates past the cap, and Show latest brings them back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    seedActivity(many(260));
    const { user } = render();
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50),
    );
    for (const n of [100, 150, 200]) {
      await user.click(button("Load more"));
      await waitFor(() =>
        expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(n),
      );
    }
    expect(screen.queryByText(/Live updates paused/)).toBeNull();
    await user.click(button("Load more"));
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(250),
    );
    expect(
      screen.getByText(/Live updates paused, showing older activity/),
    ).toBeInTheDocument();
    seedActivity([activity("new", "2026-10-09T13:00:00Z"), ...many(260)]);
    await realtime.signal("activity", "activity.changed", {
      activity_id: "new",
    });
    expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(250);
    expect(screen.queryByTestId("activity-row-new")).toBeNull();
    await user.click(button("Show latest"));
    expect(await screen.findByTestId("activity-row-new")).toBeInTheDocument();
    expect(screen.queryByText(/Live updates paused/)).toBeNull();
  }, 60_000);

  it("reads the list once for a burst of signals", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    const list = vi.spyOn(api, "listActivity");
    render();
    await screen.findAllByTestId(/^activity-row-/);
    await vi.advanceTimersByTimeAsync(2000);
    const before = list.mock.calls.length;
    for (let i = 0; i < 5; i++)
      await realtime.signal("activity", "activity.changed");
    expect(list.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(700);
    expect(list.mock.calls.length).toBe(before + 1);
  });

  it("re-reads the facets at most once per throttle window", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    const realtime = fakeRealtime();
    const facets = vi.spyOn(api, "activityFacets");
    render();
    await screen.findAllByTestId(/^activity-row-/);
    await vi.advanceTimersByTimeAsync(7000);
    const before = facets.mock.calls.length;
    for (let i = 0; i < 3; i++)
      await realtime.signal("activity", "activity.changed");
    expect(facets.mock.calls.length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(3500);
    expect(facets.mock.calls.length).toBe(before + 2);
  });

  it("drops the held pages when the query changes, and Back shows a fresh first page", async () => {
    seedActivity(many(260));
    const { user } = render();
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50),
    );
    for (const n of [100, 150, 200, 250]) {
      await user.click(button("Load more"));
      await waitFor(() =>
        expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(n),
      );
    }
    expect(screen.getByText(/Live updates paused/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open renders" }));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toContain(
        "kind=render",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/activity"),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(50),
    );
    expect(screen.queryByText(/Live updates paused/)).toBeNull();
  }, 60_000);
});

describe("ActivityPage's first read and the subscription's confirmation (#1039)", () => {
  beforeEach(() => {
    resetMockState();
    window.localStorage.clear();
    setActivityListCursor("e5");
  });
  let started: (({ request }: { request: Request }) => void) | undefined;
  afterEach(() => {
    vi.useRealTimers();
    if (started) server.events.removeListener("request:start", started);
    started = undefined;
  });

  /** How many times the list itself is read. */
  function countLists() {
    let reads = 0;
    started = ({ request }) => {
      if (new URL(request.url).pathname === "/api/v1/activity") reads += 1;
    };
    server.events.on("request:start", started);
    return () => reads;
  }

  async function settle() {
    await screen.findAllByTestId(/^activity-row-/);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
  }

  it("reads the list once when its first read saw the server's last event", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    fakeRealtime({ confirmation: { last: "e5" } });
    const check = vi.spyOn(getRealtime(), "check");
    const reads = countLists();
    render();
    await settle();
    expect(reads()).toBe(1);
    expect(check).not.toHaveBeenCalled();
  });

  it("asks the server otherwise, and reads again only when it names the topic", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    fakeRealtime({ confirmation: { last: "e9" } });
    const check = vi.spyOn(getRealtime(), "check").mockResolvedValue([]);
    const reads = countLists();
    render();
    await settle();
    expect(check).toHaveBeenCalledWith(["e5"], ["activity"]);
    expect(reads()).toBe(1);
  });

  it("reads again when the server names the topic", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    fakeRealtime({ confirmation: { last: "e9" } });
    vi.spyOn(getRealtime(), "check").mockResolvedValue(["activity"]);
    const reads = countLists();
    render();
    await settle();
    expect(reads()).toBe(2);
  });
});

