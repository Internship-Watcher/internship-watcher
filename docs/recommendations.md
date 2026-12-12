# INTRN recommendations

Open `/?view=for-you` for the signed-in shortlist. Latest remains chronological. Switching views preserves the degree and URL filters. A user without preferences or usable saved categories gets a link to Settings. An error reading private data produces an error state. A signed-out visitor can sign in and return to the same view.

## Candidate selection

The server reads the authenticated user's preferences, company list, tracked identities and saved categories. It never queries tracker notes. `site/src/lib/recommendation-feed.ts` selects candidates from the [shared public snapshot](../site/README.md#feed-responsiveness) using the selected degree, search and other explicit filters. The default horizon is 45 days. It omits closed listings and applies the same pay and sponsorship evidence as Latest. Only the ranked shortlist goes to the browser. The app does not persist a personalized ranking or call a model.

## Ranking policy

Exclude tracked identities, excluded role phrases, conflicting terms, and companies outside the user's list when the company restriction is on. New profiles default to that restriction. Change it under Settings → What you're looking for. When the user requests a term, a missing or placeholder term passes only if they allow unknown terms. Unknown terms never score.

Each signal scores at most once. A role phrase earns 40 points, a category 30, a matching term 12, a location 8 and a company on the user's list 4. These values determine order and are not probabilities. A company alone cannot qualify a role. A category shared with a saved role can qualify it and breaks ties. Remaining ties favor recent discoveries and then stable IDs. The engine deduplicates identities and returns up to ten roles with one or two reasons each.

## Verification and limits

Run `npm test`, `npm run lint`, `./node_modules/.bin/tsc --noEmit` and `npm run build` in `site/`. In the browser verify the login return link, degree switching, keyboard navigation and saving a suggestion. A newly saved role stays visible for undo in the current list and drops out on the next server load.

Before the shared snapshot was added, a sample run over 5,098 public undergraduate listings took about three seconds to read the data and 39 ms to rank it. This was a local sample with fictional preferences. Measure database traffic before rolling out broadly. If the pool grows, move candidate filtering closer to the database. Keep user history and preference data scoped to the signed-in request.
