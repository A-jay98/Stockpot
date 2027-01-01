# Onboarding: welcome tour, tips and What's new

Teaching people the app without nagging them. Three pieces, one registry:
`web/src/features/onboarding/registry.ts`.

| Piece | Who sees it | When |
| --- | --- | --- |
| Welcome tour | New users | First visit. 3 to 5 swipeable cards; Skip counts as done. |
| Tips | Everyone, once per tip | The first time they reach a screen. One at a time, in the page flow, never blocking. |
| What's new | People who already use the app | When a feature ships. Counts on the bell and sits on top of the notifications sheet; opening it marks it read. |

## Shipping a feature: what to add

Every user-facing feature should add **a tip, a What's new entry, or both**.

**A tip** (a screen people should learn on first visit):

1. Add the id to `TipId` and an entry to `tips` in `registry.ts`. Ids start with `tip.`
   (`tip.<area>.<thing>`). Set `added` to the day it ships (`YYYY-MM-DD`).
2. Render `<Tip id="tip.<area>.<thing>" />` near the top of that screen's content
   (`import { Tip } from '../onboarding'`). It renders nothing when it isn't due.

Keep tips to one short sentence or two. People who joined before `added` get the
tip too; people who joined before onboarding existed skip tips older than
2026-12-09.

**A What's new entry** (existing users should hear about it):

Add an object at the top of `whatsNew` with `id: 'YYYY-MM-DD-<slug>'` (ids sort by
date, so use the ship date), a short title, a one-to-three-sentence body and an
optional `link` to the feature. New users never see entries older than their
first tour, so there is no need to hold back.

**Changing the tour**: edit `tourCards`. To show new cards to people who already
saw the tour, bump `TOUR_VERSION` and give the new cards `since: <new version>`;
they then see only those cards. A new user sees every card.
Rewording a card needs no bump; that shows it to new users only. Keep the cards in tab
order, and update them when a tab or the + button changes.

Tests seed `onboardedState` in `renderApp` so tours and tips stay out of the
way; pass `{ onboarding }` to test them. E2E seeds a `user_onboarding` row.

## How it is stored

Per user on the server (`user_onboarding`, migration 00025), so phones and
laptops agree and a reinstalled PWA doesn't replay the tour:

- `seen`: `{"welcome": 1, "tip.shopping.start": 1}`, id to version seen.
- `whats_new_seen`: newest What's new id read.
- `known_until`: tips added on or before this day are skipped (set for people
  who used the app before onboarding shipped).

No row = new user. `GET /v1/me/onboarding` reads it; `PATCH` merges (versions
only go up, the What's new mark only moves forward, `resetTips` forgets tips).
Admin → Users → a user → **Reset onboarding** deletes the row (audited as
`user.onboarding.reset`), so their next visit is a new user's. Settings has
**What's new**, **Replay the tour** and **Show tips again**.
