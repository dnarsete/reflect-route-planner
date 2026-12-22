# Route Planner

A day-planner for field reps: load a list of accounts, get an ordered,
time-blocked route back, then drive it in Google Maps, Waze or Apple Maps.

## Running it

Double-click `serve.py`, or from Terminal:

    python3 "/Users/dannarsete/Desktop/The Reflect Co/route-planner/serve.py"

Then open <http://localhost:5176> in any browser. It also works on a phone on the
same wifi if you change `127.0.0.1` to `0.0.0.0` in `serve.py`.

To put it online, the folder can be pushed to GitHub Pages exactly as it is —
there is no build step.

## Files

| File | What it is |
|---|---|
| `index.html` | The screens: Find, Route, Map, Help |
| `search.js` | Find: search, live filters, results list, deleting saved accounts |
| `paste.js` | Website reading, Prollenium, account-file upload (Excel, CSV, JSON) |
| `app.js` | Geocoding, optimizer, scheduler, Route and Map, exports |
| `styles.css` | Theme, matched to the Reflect CRM (navy / burnt sienna) |
| `serve.py` | Local test server on port 5176 |

## Where Find looks

Find searches only what the rep chooses: **My saved accounts** (uploaded files
and accounts saved earlier), plus any links entered under **Also search these
websites**. Nothing is filled in for them, and the **Prollenium / Revanesse
provider directory** is off until ticked. For the BOTOX Cosmetic directory,
pick it from the label suggestions on a site row and its address fills in; it
then searches the area and radius set on Find. The links entered and the
Prollenium tick are remembered on that computer.

### Directories searched by location

These are asked for the Search around area directly, so nothing is copied,
pasted or uploaded:

| Source | How |
|---|---|
| BOTOX Cosmetic directory | label suggestion; search address with location and 2/5/10/25 miles |
| JUVEDERM directory | label suggestion; same kind of search address (discover.juvederm.com) |
| Xtresse (any xtresse.com link) | its provider list, filtered by the search point |
| Revanesse / Prollenium | the Prollenium search |

The BOTOX and JUVEDERM directories show 10 providers a page in their own
"relevance" order and say how many there are. Every page is read, up to 15
pages (150 providers); past that the Find message says how many there were and
that a smaller radius reads all of them. Their addresses are already limited
to the area, so they are looked up several at a time.

**Ending the day somewhere else.** With "End the day" set to "Somewhere
else", Find looks along the way: an account counts as near when it is within
the radius of the straight line from Search around to the ending point, and the
distance column reads "Mi off route". BOTOX and JUVEDERM are asked at points
along that line (about 0.8 radius apart, at most 10), Prollenium at points 1.5
radii apart with a 1.25-radius circle, and Xtresse, saved accounts and big
website lists are filtered by distance from the line. Changing the ending point
searches again. With "Back where I started" nothing changes from before.

**Saved copies.** A practice saved more than once (same address and suite, and the same
name, the same phone, or one name inside the other) is listed once, using its fullest copy; the note says how many
copies there are, so the extras can be deleted in Manage. Nothing is deleted
automatically.

**How each source is read (fastest first, the next one only if needed).**

| Source | 1st | 2nd | 3rd |
|---|---|---|---|
| BOTOX, JUVEDERM | shared memory (a day) | Allē provider search, directly | directory pages through Jina |
| Other websites | shared memory (a day) | the app's own reader (Supabase function, "pages") | Jina |
| Map positions | Allē's pin is only a fallback: address in shared memory (180 days) | Census, then OpenStreetMap | the pin, if the address cannot be found |

*Allē.* The BOTOX and JUVEDERM pages get their lists from Allergan's Allē
provider search, which answers requests from any website (checked December
2026). The app asks it directly at each search point: up to 100 providers per
request, with phone, practice type (Dermatology, Med spa, Plastic surgery) and
opening hours. It asks the radius plus 3 miles, then looks up each address,
because its pins are mostly right but not always (of 39 checked, half within
0.05 mi of the Census position, 3 over half a mile, one 2.3 mi). It is not a
published service for other apps: on an error, no answer in 20 seconds, or an
answer in an unexpected form, the directory pages are read as before and the
Find message says so. Up to 1,000 providers per search point.

*Shared memory.* A Supabase table, `shared_cache`, holds public listings only:
Allē answers and page text (used for a day) and address and ZIP positions (180
days), so the next rep's search of the same area skips those steps. Set it up
once by running `supabase/shared_cache.sql` in the Supabase SQL Editor. Without
the table, everything works as before.

*Own reader.* `fetch-accounts` also answers `{ "pages": [url] }` with the page
as text, laid out like Jina's. It has no browser, so a list drawn by script
comes back without addresses and the page goes to Jina; so does a page the site
refuses to it. The function is redeployed automatically when it changes on
main, so on the laptop before uploading, pages go to Jina as before.

**Page reader limit.** Web pages are read through Jina Reader, which allows
20 requests a minute without an API key and answers 429 past that (short
bursts above 20 were accepted when measured). Pages are read at full speed; once
the reader answers 429, that page is waited out and tried again, and reading is
paced to 18 a minute for the next 2 minutes. A page read in the last 30 minutes
is reused. A directory results page that still cannot be read is reported in the
Find message instead of being skipped quietly. Only searches that need many
pages (25 miles, or along a long way) slow down.

**Closed locators.** Links to Evolus (Jeuveau), Restylane and RealSelf are not
read; the Find message says why.

**Specialty of website accounts.** A provider read from a website gets its
specialty from the directory's own label where there is one (BOTOX and
JUVEDERM print MEDICAL SPA, DERMATOLOGY or PLASTIC SURGERY above many), and
otherwise from its name, the same rule uploads use. With a Specialty ticked,
an account known to be another specialty is hidden; one whose specialty is not
listed anywhere stays in the list marked "specialty not listed", and the Find
message counts them.

Sites checked and not connectable (December 2026): RealSelf refuses automated
readers (403); Jeuveau (Evolus) answers only its own website; Restylane
(Galderma) answers "no permission". When a link gives nothing, the Find
message says why: refused (error 403), page not found (404), the address does
not exist, or no addresses on the page.

### Big provider lists

Some sites (national store locators) hand over their whole list, thousands
of providers with no map position. Before looking any address up, Find keeps
only providers in the states the search circle reaches, then (if more than
25 are left) only those whose ZIP code is within the radius plus 10 miles,
and only then looks up the full addresses that remain. A provider that still
cannot be placed on the map is left out rather than listed as near; the Find
message says how many were out of reach and how many could not be located.
Lookups are remembered on that computer, so a repeat search is quick. A
**Stop** button shows while a search runs; anything not located by then is
left out.

A link to the Xtresse site (xtresse.com) is not read as a web page. Find
fetches Xtresse's provider list directly (`app.xtresse.com/api/locations`,
the same list its own map loads; it has a map pin for every provider) and
keeps only providers whose pin is within the radius plus 20 miles of the
Search around point. Only those addresses are looked up, several at once,
and the distance and route use the address, because some Xtresse pins sit
miles from the address they list. A provider whose address cannot be found
keeps its pin, and the Find message says how many. If the list cannot be
fetched, the link is read as a web page instead and the message says so.

A link to the Revanesse or Prollenium site is searched with the Prollenium
directory's own search by area and radius, the same as ticking its box,
because that page holds no providers until a search is made.

## Export to Excel (Find)

One workbook for the day:

- **Route**: the route in one column, in the order it is driven, and every
  account found in a second column beside it, nearest first, with why each is
  or is not on the route (Stop N, closed that day, left off further out, or
  unticked).
- **Route details**: each stop in visit order with arrival, address, phone,
  hours, website, drive and miles, plus the start, end and totals.
- **All accounts**: the full row for every account found.
- **How this was built**: the search settings.

## Account files

On Find, **Choose a file** takes Excel (.xlsx, .xls), CSV or a JSON brand list.
Headers can be named loosely: `Account Name`, `Street Address` and `Zip Code`
all get matched, and a title row above the headers is skipped.

| Column | Required | Notes |
|---|---|---|
| Name | **yes** | |
| Address | yes | Street line; or the whole address in one cell, which is split |
| Suite, City, State, Zip | no | Used when present |
| Phone | no | Becomes a tap-to-call button |
| Specialty | no | Otherwise guessed from the name |

Opening hours come from a column per weekday (`Monday` ... `Sunday`, with text
such as `9:30am - 5:00pm`, `8-12, 1-5` or `Closed`) or from one `Hours` column
(`Mon-Fri 9am-5pm; Sat 9-12; Sun closed`). `Contact for hours` is kept as
unknown. When some days are given, a day left out counts as closed.
Uploading a file again fills in or updates the hours of accounts that are
already saved.

Addresses without coordinates are looked up; any that cannot be found are
left out and named. **Download template** writes a correctly shaped file.

## Opening hours on the route

For the **Day of the route** chosen on Find, each stop shows its hours. The
planner waits for a practice to open rather than arrive early, and flags a
stop that would be closed by the planned time. An account whose hours say it
is closed all that day is flagged "Closed on Tuesdays, left off the route" in
the Find list, its tick box is locked, and it never goes on the route; the
next closest ticked account takes its place. Pick a day it is open and it
comes back as it was.

The route is planned for the next date that falls on the chosen day,
counting today (Tuesday picked on a Friday is the following Tuesday). Find
shows that date under the day and the itinerary names it. A stop with no
hours says so and links to the practice's website.

### How the order is chosen

The planner follows the usual set-up for routing with time windows: opening
hours (and any fixed appointment) must be kept, and under that the day with
the least driving and waiting wins. **Order the day** is a preference on top
of that, not a strict rule: *Nearest first* (start close, work outwards) or
*Finish near home* (start furthest, work back). Each mile driven the wrong
way counts as 3 minutes of extra driving, so the planner steps back only when
that clearly saves driving, and never crosses town just to keep every stop
further out than the last.

For a day of up to 8 stops the planner tries every possible order (8 stops is
40,320 orders) and keeps the best, so a small day is always the best the app
can work out from its drive-time estimates. For a bigger day it improves the
order by small moves, starting from several different orders (a fixed set, so
the same stops always give the same day) and keeping the best result.

## Past routes

Routes are not saved while you are only looking: changing the day, ticks or
settings re-plans without saving. A route is saved under the date it is for
when you press **Save route** on Route, or use it (Open in Google Maps, a
Google Maps part link, Export itinerary, Copy itinerary or Print). Each route
is saved once; re-plan and use it again and that is saved as another route,
so one date can hold several. Past routes lists them newest date first, with
the time each was saved.

If an older database allows only one route per date, saving a second one says
so. Run this once in the Supabase SQL editor to allow several:

```sql
do $$
declare c text;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.routes'::regclass and contype = 'u' loop
    execute format('alter table public.routes drop constraint %I', c);
  end loop;
  for c in select indexname from pg_indexes
           where schemaname = 'public' and tablename = 'routes'
             and indexdef ilike 'create unique index%' and indexname not like '%pkey' loop
    execute format('drop index public.%I', c);
  end loop;
end $$;
```

## Deleting saved accounts

**Manage**, next to "My saved accounts" on Find, lists every saved account with
a filter box, no search needed. Each one there, and each saved account in the
Find results, has a **Delete** button. It removes the account from the
`candidates` table in Supabase for good (past routes keep
their own copy of each stop). Supabase only allows it if the table has a
delete policy; if the button reports that nothing was deleted, run this once
in the Supabase SQL Editor:

    create policy "Owners can delete their candidates"
      on public.candidates for delete
      to authenticated
      using (owner_id = auth.uid());

Uploading hours for accounts already saved updates them, and so does a search
that finds a saved account on a directory: what the saved account lacks is
filled in (opening hours when none are saved, a phone, and a specialty when
none was saved), never anything it already has. Both need an update policy.
If the upload or the Find message says Supabase did not allow it, run:

    create policy "Owners can update their candidates"
      on public.candidates for update
      to authenticated
      using (owner_id = auth.uid())
      with check (owner_id = auth.uid());

## How the route is chosen

Every candidate ordering is scored as **driving minutes + waiting minutes**,
with a heavy penalty for missing a fixed appointment. Driving and waiting are
weighed the same because both are time off the clock — minimizing the two
together is the same as finishing the day as early as possible. A
nearest-neighbour pass seeds the order and 2-opt improves it; stops with fixed
appointments are laid down first in clock order and the rest are slotted into
whichever gap costs least.

Buffer is padding added after each visit, on top of drive time. It starts at the
minimum you set. When the schedule runs early into a fixed appointment, the
idle time is rolled back into the preceding buffer up to the maximum; anything
past that is flagged as open time — room for another stop.

## Routing engines

**Without a Google Maps API key** (the default) addresses are located with
OpenStreetMap's Nominatim and drive times come from OSRM, which routes on real
roads at typical speeds. Live traffic then comes from Google Maps or Waze when
you actually navigate. These are free public services; Nominatim is rate-limited
to one lookup per second, so a 20-stop import takes about 25 seconds the first
time. Results are cached, so re-planning is instant.

**With a Google Maps API key** (Timing → Advanced) the planning itself becomes
traffic-aware: Google predicts what each leg will take at your departure time
and the day is sequenced against those numbers. Google's Directions service
handles 23 stops per route; past that the free engine sequences the day. A key
requires a Google Cloud account with billing enabled.

## Limits

- 60 stops per plan.
- Google Maps' share links carry 10 points each, so longer days open as
  numbered parts that chain end-to-start.
- Waze and Apple Maps take one destination at a time — those are the per-stop
  buttons on each card.
- Single day. Multi-day trip splitting is not built.

## Data

Stops, addresses and settings are saved in the browser's local storage on that
device only. Addresses go to the mapping service to be located; nothing else
leaves the app. Clearing the browser's site data clears the stop list.
