# What an event sets off: a notification, a suggested fix, a flow

Epic: #9516, its third group of parts. Date: 2026-12-24. Read on main at `1bd5aafc`.
It follows the [event library](2026-12-24-event-library-design.md), which says what happened.

## 1. The ask

The owner, 2026-12-24, by voice:

> And we should suggest, if we can, like we should suggest the resolution and make it easy for
> the user and just present them via notification. Hey, this happened. We should be raising
> events. And then having things happen as part of the events. Like running a flow to do things.
> With the prompts.

and, on the spool swap: "Do we also have notifications for the event processing thing for the
spool stuff we did?"

## 2. What exists

- **"Needs you"** lists what waits for a person: flow grants, tasks, unknown trays, dry boxes,
  spool offers, mesh checks, label printers (`frontend/src/lib/needsYou.ts`).
- **Notifications from an open tab** cover each of those, while the tab is hidden
  (`frontend/src/agent/attentionNotifications.ts`). They have no button.
- **Notifications with every tab closed** (Web Push, ntfy, Home Assistant:
  `agent/src/notify/`) cover the assistant's requests, and what core's
  `internal/notify/waiting.go` lists: flow grants and tasks opened with `notify`. No spool
  item is on that list, so none reaches a phone or a closed browser. A task with one confirm
  field has a button that answers it (`frontend/public/push-sw.js`).
- **Saved suggestions:** core's event rules match events and keep an offer in `event_offers`
  ([spec](2026-12-24-event-matching-design.md)). The spool swap is the first rule.
- **Flows** start on an event. A script can call an AI model (`agent`, `ask_session`) and ask a
  person (`prompt`, with `notify`).
- **One notification path** is the owner's decision of 2026-12-19
  ([spec](2026-12-19-gooey-served-ui-design.md) §5.8): #10891 builds the notifier and each
  person's rules, #10892 moves the old senders onto it.

So the pieces are there. What is missing is the join between an event, its suggestion and the
notification, and the spools on the list.

## 3. Design

### 3.1 No second path

An event's notification goes through the path that exists: core's waiting list and the agent's
push now, the notifier of #10891 once it is built. #10892 moves these kinds with the others.
Nothing here sends by itself.

### 3.2 Spools first

The unknown tray, the dry box that waits and the spool offer join core's waiting list, so they
reach a phone or a browser with every tab closed. Each has the id that "Needs you" gives it, so
the push and an open tab's notification replace each other, and it closes when the item is gone.

A swap offer has a button that accepts it from the notification: it makes the same write as the
window's own answer, with the same undo, and refuses when the offer no longer holds. The rest
open the window with the suggestion filled in.

### 3.3 Which events notify

A kind says in the event library whether it notifies by default. On by default:

- something waits for the person, or has a suggested fix;
- a print finished, failed or is blocked;
- something ScadBuddy does by itself went wrong: a sync, an import, a sensor's alert, a mail
  that did not go out.

Every other kind is off: a person's own edit, progress, and what another event tells better.
Each person changes it per kind in Settings, with the rules of #10891, and can turn a kind on or
off from the Event library page too. One thing gives one notification: a later event about the
same thing replaces it, and one that settles it closes it.

### 3.4 A suggested fix

A fix is an offer: a row of `event_offers`, made by an event rule or by a flow. It says what
happened, what it suggests, and which action that is. An action is one of a closed list in core.
Each names what it does in the person's words, checks that the offer still holds, and has one of
two ways to accept:

- **One tap:** it changes only ScadBuddy's own records and can be undone. Putting a spool in a
  dry box, linking a tray, adding to the shopping list, retrying a sync.
- **Confirm:** a tap opens the page that shows what will happen, and the person confirms there.
  Always for a delete, a print start, stop or anything that moves or heats a printer, money, and
  a message to a customer. An action with no undo is always here.

The list says which, in code, and a test holds the second group to it. Nothing accepts itself. A
no covers the offer's kind and subject, as today.

### 3.5 An event runs a flow

A flow already starts on an event by itself, held to its grant. Added:

- **From the notification:** a fix can be "run this flow". It starts the flow with the event's
  facts, under the flow's own grant, and what needs approval still asks.
- **With prompts,** in both meanings. A flow can ask an AI model, for example why a print failed
  and what to try, and save the answer as an offer. And it can ask the person, whose question
  comes as a notification with its answers as buttons where one tap can answer.
- **Starter flows** for common events, to copy and change, from the Event library page.

Matching related events stays outside flows, as the owner said on 2026-12-24. A flow is what an
event sets off, not how events are matched.

A flow's own writes raise events. A trigger never starts on an event that a run it started
raised, so two flows cannot start each other for ever.

## 4. Parts, in order

1. The spools' notifications, and accepting a swap from one.
2. The suggested fix: actions, the two ways to accept, and offers that a flow makes.
3. Which kinds notify, and each person's choice. With #10891.
4. Flows from a notification, flows with prompts, and starter flows.

Part 1 needs nothing else. Its change waits while the owner tries a real swap (#11554).
