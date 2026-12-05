# Proof of concept: reports, help alerts, check-in and rule checks

A working model of the Phase 2 workflow with **real sign-ins**, on this computer only. It is for
trying the workflow with Solio's staff and finding what is wrong with it before the real build.
None of this is in the live app: `vite build` builds `index.html` alone.

## Run it

    npm run poc                  # then open http://localhost:5300/poc.html
    POC_SPEED=60 npm run poc     # escalation timers 60x faster: one minute passes in a second

- **Staff accounts** are made on the first run: `manager`, `ranger1`, `ranger2`, `guide` (looks,
  cannot act) and `wall` (the view-only wall screen). Their PINs are written to
  `tools/poc/data/accounts.local.txt`. That folder is not in git.
- **Guests** make their own account by filling in the details form on the guest page.
- Open the guest page and the staff page in separate windows. `&seat=2` in the address gives a
  second guest, or a second member of staff, on the same computer.
- **Start again from nothing:** stop it and delete `tools/poc/data/`.

## Test data for the staff console

    npm run poc:scenario            # while it is running: four made-up vehicles drive for 90 seconds
    npm run poc:scenario -- help    # the same, and one of them asks for help (the alarm rings)

One speeds (62 km/h), one leaves the road, two send road reports. Each run adds four new guests; mark them
"has left" in Check-in, or start again from nothing.

    npm run poc:week                # a week of made-up history ending now, written into the local database
    npm run poc:week -- clear       # take it out again

The week has quiet days, one 30-vehicle day, vehicles out on the reserve now, both rangers' patrols, rule
flags (reviewed and waiting), road reports in every state and four resolved help alerts. It fills the
Movements tab and the export. Running it again replaces its own rows only. Nobody in it moves: use
`poc:scenario` for that.

## The two maps

Guests see the artwork, as in the guest app. Staff see satellite pictures at true positions, with our own
roads and reserve edge drawn on top. The pictures come from Esri's public World Imagery over the internet,
with no account: fine for this computer, not for the real thing. With no signal the staff map still shows
the roads, the edge and every mark, on a plain background.

## On a phone

    npm run poc -- --host        # then open http://<this computer's address>:5300/poc.html

Anyone on the same Wi-Fi can then open it, so use it with test names only.
A phone on plain `http` is not given its GPS position by the browser. On the guest page use
**Test tools → Set where I am on the map**, or the test drive. On this computer (`localhost`) the
browser's real position is used.

## From the desk to the field

A ranger or manager who takes a help alert gets a bar under the header, on any screen: who, how far by road,
how old their position is, with Call, Show the route and the next step. Sign in on a phone with the same
account and the same bar is there. On a phone the header is one row (the rest is behind Menu), the tabs
slide sideways, and "Bigger map" gives the map the screen. The route avoids blocked road sections.

## What is real and what is not

| Real | Not real |
|---|---|
| Sign-up form saved to a database; staff sign-in with roles | No push and no WhatsApp: each message shows inside the app, only while it is open |
| The rules: who can see and do what, enforced on the server | SQLite and a small Node server stand in for Supabase. None of the server code carries over |
| Saved on the phone first, sent later, never twice | The page itself needs this computer: it does not open with no signal the way the live app does |
| Escalation timers running on the server | No photos on reports |
| Verified reports block real road sections; distances go round | Road ids are the runtime index, not ids that survive a rebuild of the road data |
| 40 km/h and off-road checks on recorded positions | Positions only while the page is open (as the spec says for the web app) |
| Movements tab (managers): where anyone was at a given time; positions kept two weeks, each look logged |  |
| Every alert, report, flag and notice opens its place on the map | Satellite pictures need the internet, and are not licensed for real use |

## Tests

    npm run test:poc             # the server's rules: 14 checks, about 10 seconds

`e2e/` holds two walk-throughs in a headless browser (a guest's phone and a ranger; then the staff
tools). They need Playwright, which is not a dependency of this repo. In one terminal, start an
empty copy with a known PIN and fast timers:

    POC_DATA=/tmp/solio-poc POC_PIN=246810 POC_SPEED=60 npm run poc

In another, with `PLAYWRIGHT_DIR` set to a folder that holds `node_modules/playwright` (ending in `/`):

    node tools/poc/e2e/1_guest_and_ranger.mjs
    node tools/poc/e2e/2_staff_tools.mjs          # after the first, against the same server

Spec: `Solio Vault/Specs/Phase 2 — Guest Reports & Help Alerts — Spec & Plan.md`, section 15.
