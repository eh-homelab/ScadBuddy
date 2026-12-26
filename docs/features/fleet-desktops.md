# Remote desktops

`/fleet/desktops` shows another computer's desktop over RDP or VNC, and lets you use it
([#11896](https://github.com/eh-homelab/ScadBuddy/issues/11896)). The picture is MJPEG in an
`<img>`, not a video, so it also shows in a browser that blocks video, as the Tesla's does while the car
is in Drive. "Remote desktops" on the Fleet page opens it.

## Turn it on

The first time, the page has one button, "Turn on". It is the setting `fleet_desktops` (Settings,
Administration), off by default, and only a person changes it. On, each person who signs in to ScadBuddy can
connect to any computer that the server reaches, with that computer's own user name and password. The
cluster's own addresses are refused.

The computer needs a remote desktop of its own: Remote Desktop on Windows, GNOME's or KDE's remote
desktop, `xrdp` or a VNC server on Linux, Screen Sharing on a Mac.

## Connect

- **A typed host.** Pick RDP or VNC, type a host and a port (3389 and 5900 are filled in), the user name
  and the password, and press "Connect". "Save this connection" is on, with a name of your choice.
- **A saved connection.** Each fleet machine you may command is in the list from the start, marked "Fleet", at the
  address it reports, else its name. Your own are beside them. "Connect" asks for the password. What you change of a machine
  (its name, address, protocol or user) is yours alone, and "Delete" gives it back its own.

ScadBuddy saves no password (`tools/go/core/fleet_desktops_test.go` `TestNoPasswordIsKept`).
A saved RDP connection keeps the computer's certificate from the first connect; if it changes, the page asks
before it goes on, and the password is not sent until you agree. "More options" has a Windows domain and, for
RDP, the screen size (this window's by default). A VNC server shows the size it has.

## Use it

| On a touch screen | Does |
|---|---|
| Tap, two taps | Click, double-click |
| Press and hold | Right click |
| Drag one finger | Drag with the left button |
| Drag two fingers | Turn the wheel; zoomed in, move the view |
| Spread two fingers | Zoom |

The mouse, the wheel and the keyboard work as they do at the computer; Ctrl and the wheel zooms. "Keys" shows a
box to type into, which opens the on-screen keyboard, and the keys such a keyboard lacks: Ctrl, Alt, Shift and Win
wait for the next key. A paste is typed, so it works in a login screen too; a text of several lines asks
first, since each new line presses Enter. "Picture quality" trades sharpness for data. "Full screen" fills
the screen.

Leaving the page leaves the desktop open, and another device of yours finds it under "Open now".
"Disconnect" ends it. One that nobody watches for half an hour ends by itself, and so does any after twelve
hours.

## Let an MCP client use it

An MCP client of ScadBuddy's can look at a desktop you have open, and type, press keys and click in it
([#11901](https://github.com/eh-homelab/ScadBuddy/issues/11901)). You approve each step in ScadBuddy, where the
pending action shows the machine's address and the whole text, keys or point. An approved look lets that one asker
read the picture for ten minutes. They cannot open a desktop, and no tool takes a password. The setting
`person_routes_also_allow` must name `delegated`, as for every fleet action of the assistant, and `fleet_desktops`
must be on at each step. An assistant session in
ScadBuddy gets none of this, as for a [shell](fleet-shell.md): another browser caller may have written its turn.

The tools are `fleet_desktop_look`, `fleet_desktop_picture`, `fleet_desktop_type`, `fleet_desktop_press` and
`fleet_desktop_click` (`agent/src/tools/fleetDesktops.ts`; `tools/go/core/README.md`, "The assistant's actions").

## How it works

The desktop service (`tools/go/fleetdesktop/README.md`) holds the connection. Core checks who asks,
keeps the saved connections and passes the picture and the input on (`tools/go/core/README.md`, "Remote
desktops"); Python does not serve these routes. The page's `components/fleet/desktops/useDesktop.ts`
keeps an input socket, which comes back by itself, and asks for a new picture stream with it and every
`RENEW_MS`, because an `<img>` does not say when its stream stopped. The old picture stays until the new one
shows. `fingers.ts` turns touches into the pointer, and `input.ts` keys and boxes into key presses.

Who may do what, and what is audited: [trust boundaries](../security/trust-boundaries.md).

Tests: `pages/FleetDesktopsPage.test.tsx`, `pages/FleetDesktopPage.test.tsx`,
`components/fleet/desktops/input.test.ts`, `components/fleet/desktops/fingers.test.ts`, and
`e2e/fleet-desktops.spec.ts`, which also holds the browser to showing the last frame of a stream that stands
still. Mocks: `mocks/features/fleetDesktops.ts`.
