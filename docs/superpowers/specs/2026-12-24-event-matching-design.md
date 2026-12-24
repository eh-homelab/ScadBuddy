# Event matching: events that happen within minutes of each other

Date: 2026-12-24. Issues: #11553 (the platform), #11554 (its first rule, the spool swap). Epic:
#9516 (events are the source of truth). The dry box window's own questions are #11547.

## 1. The request

The owner (2026-12-24), on a dry box window that asked about the wrong box:

> we should do like complex event processing

> we're going to have many scenarios like this, and it might be good to have a platform.

> Let's go ahead and use temporal for that

> So for the flow, do not build this on top of flows, actually.

> I want it to be treated like any other subscriber, really.

The first case, in the owner's telling: a red spool with no RFID tag sits in an AMS slot. A green
spool comes out of its dry box and goes into the AMS, which reads its tag, so its box is empty.
Red came out of a slot at about the same time, so offer red for green's box. Red can go into
another slot instead and show as an unknown spool within minutes, so offer red as that one.
Offer, never assume: the owner picks.

## 2. What production shows

Read from the spools' ledger on 2026-12-24.

- On 2026-12-21 at 10:32:21Z, S-57 came out of an AMS slot and S-62 went into the same slot from
  Dry box 9, in one report. S-57 was put into Dry box 9 by hand at 22:42Z. Its own box was
  Dry box 12.
- The other unloads that a load followed were 13 s to 79 s before it.

So the box that just emptied goes before the spool's own, minutes are enough to match, and an
offer has to wait for hours.

## 3. The shape

```
events ──▶ subscriber ──signal──▶ workflow ──activity──▶ rule ──▶ event_offers ──▶ page
 (log)     (a cursor)             (the window)                    needs_you.changed
```

Everything is in `tools/go/core`: the platform in `internal/eventrules`, the spool swap in
`internal/spooloffers`.

**A rule** is one Go value: a name, a window, how long an offer waits, the event kinds it wants
(with a payload field to choose by, and the fields to take), a match function and a function that
says which offers still hold. A new case is a new rule.

**The subscriber** is one like `history` and `price_book`: a row of `event_subscribers`, a read of
`events` past it every 2 s, an advisory lock so one replica applies. The bus and the publishers
know nothing of it. It sends each rule's workflow one signal per batch, with only the events that
rule wants and only the fields it takes, and then moves its cursor. A signal that fails leaves the
cursor, so nothing is lost while Temporal is out of reach.

**The workflow** is a rule's memory. Signal-With-Start starts it on the first event. It keeps the
events of the window, drops one it had by its `seq`, and has an activity look at what it holds. It
forgets the events older than the window before the newest one, but only after a look, so the
events of an outage are matched too. It ends when no event came for a window's length, and it
continues as new when Temporal asks. It holds no rule's logic, so a rule can change while its
workflow runs.

**The activity** reads the data behind the ids, saves new matches as offers, asks the rule which
offers hold, and publishes `needs_you.changed` when those are others than before, in the same
transaction.

**An offer** is a row of `event_offers`. It changes nothing by itself. Its key comes from the
events, so a match found again is not saved again. A person's no covers the offer's kind and
subject, so the same question does not come back with another answer filled in. Whether an offer
holds is decided on each read, so a page never shows one that the data has overtaken.

## 4. The spool swap

Window 10 minutes; an offer waits 7 days. The rule takes `spool.changed` of a load, an unload, a
move, an archive and a restore, and `needs_you.changed` of the unknown trays.

- **Out:** a spool whose unload is in the window.
- **Box:** a dry box whose spool moved out of it and was loaded, both in the window. The person can
  scan the spool out of its box before the AMS sees it.
- **Slot:** an unknown tray with no tag, first seen after the spool came out.

Every out is paired with every box and slot within the window. The read picks among the pairs that
hold: each spool, box and slot once, a slot before a box, then the box whose spool took this one's
slot, then the nearest in time. The slot goes first because something is in it.

A pair holds while

- the spool is in stock with grams left, in no slot and no dry storage, and no person put it
  anywhere since. A move back to no place leaves it waiting, so an undone move brings the offer
  back;
- the box is a live, empty dry box, and the spool that left it is still in a slot. Once that one
  comes out, the box is asked about for it;
- the slot shows the same unknown spool, and the spool that came out has no Bambu tag. The AMS
  would have read one.

Routes, with the area `unknown-trays` as the unknown spool list is:
`GET /api/v1/filament/spool-offers` and `POST /api/v1/filament/spool-offers/{id}/dismiss`.

**The pages.** "Needs you" has one item per spool. It opens the dry box window with the box and
the spool filled in and the reason said, or the unknown spool window with the spool first. The
person can choose another. Those windows' own writes do the rest, with their own undo. Dismissing
the offer leaves the ordinary question.

## 5. Decided against

- **Flows.** The owner's word (§1). No flow script, run or trigger takes part.
- **Temporal Workflow Streams for the offers.** The owner asked whether streaming could help. It is
  a [public preview](https://docs.temporal.io/workflow-streams) (read 2026-12-24), a stream lives
  as long as its workflow while an offer is answered hours after its window, and each read is an
  update in the workflow's history. The pages follow the bus already.
- **A workflow for each spool or printer.** One spool's event says nothing of which other spools
  belong with it, so the rule needs them together. A rule with a natural key can get one later.
- **Moving or linking the spool.** The owner picks.
- **The reported material and colour as a match.** For a spool with no tag they are what somebody
  last set on the slot, not what the spool is.
