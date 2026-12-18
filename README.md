# Redline

Figma-style commenting for API designs. Load an OpenAPI spec (YAML or JSON), then pin comment
threads on any operation, parameter, response, schema, property or source line. Reviewers see each
other and new comments live.

## Run

```bash
npm install
npm run dev            # http://127.0.0.1:4321 (Vite in middleware mode, one port)
                       # reads .env.development.local if it exists (e.g. RESEND_API_KEY for real approval mail)
npm run build && npm start   # production build, same port
npm test               # unit + API tests (node:test)
npm run test:e2e       # end-to-end: Chrome against the production build (Playwright)
npm run typecheck
```

Requires Node 22.5 or later (uses the built-in `node:sqlite`). Data is in `data/redline.db`.
The server binds to 127.0.0.1. Set `HOST` and `PORT` to change it.

Import from the command line:

```bash
npm run import -- spec.yaml --name "Apideck Accounting API" --label "v0.3"
npm run import -- spec-v0.4.yaml --into <documentId> --label "v0.4"
```

## How to use it

| Key | Action |
|---|---|
| `C` | Comment mode: click any row or source line to start a thread |
| `Esc` | Close the composer, then leave comment mode |
| `J` / `K` | Next / previous open thread |
| `1` `2` `3` | Design / Split / Source view |
| `⌘↵` | Post a comment or reply |

Outside comment mode, hover a row and click `+` to comment on it.

## How comments stay attached

A thread is anchored to a JSON Pointer into the parsed spec (for example
`/components/schemas/Balance/properties/type`), not to a line number. When a new version is
uploaded:

- The thread stays on its node, wherever the node moved in the file.
- **changed since vN**: the node's content differs from when the comment was written.
- **detached**: the node no longer exists in the version you are viewing.

"Changes since vN" in the toolbar marks added and changed operations, schemas and properties, and
lists what was removed.

## Inline comments in and out

On upload, comment blocks of the form `# name: text` (a common convention in spec review drafts, for
example `# apideck: ...`) become threads by `name`, on the node below them. Continuation lines belong to
the same comment. Blocks without a name can be imported too, as "source". A re-uploaded draft that
still carries earlier comments does not create duplicates (same node, author and text).

Export writes the threads back into the spec in the same `# name: text` form, with replies as
`# re name: ...`, or as a Markdown report. Inline comments that are already threads are removed
from the source first, so each appears once. JSON specs export as YAML, because JSON has no
comments.

## Live mock

Every version of a review is also a running mock of the API it describes. Nothing is stored: each call
answers from the spec.

- **Try it** on an operation card pre-fills the parameters and the body from the spec, then shows the response.
- From outside: `curl '<host>/api/mock/<review id>/v2/accounts?share=<link token>'`. Use `latest`
  instead of `v2` to follow new uploads. Any secret link works; a view link is enough.
- Requests are checked against the spec: required and typed parameters, enum, pattern, min/max,
  required and read-only body fields. A request that breaks the spec gets a 400 (or the 422 the
  operation declares) that lists every problem.
- The response is the first 2xx. `Prefer: code=404` (or `?__code=404`) picks another, and
  `Prefer: example=<name>` picks a named example.
- The body is the spec's example; without one, it is generated from the schema.
- When the spec's own example breaks its schema, the `x-redline-mock-notes` header says so.
- CORS is open, so a front-end prototype can call the mock directly.
- Not supported: state (a POST does not change the next GET), external `$ref`s, Swagger 2.

## Postman collection (Portman)

Export → **Postman collection** runs [Portman](https://github.com/apideck-libraries/portman) on the
version and downloads a collection with contract tests for every operation: status code, content
type, JSON body, response schema and declared headers.

- `baseUrl` points at this version's live mock, so the collection runs as downloaded:
  `npx newman run <file>.postman_collection.json`. Point `baseUrl` at a real implementation to test
  it against the design, and clear `redlineShare`.
- Required parameters (also an `Authorization` header parameter) are filled in from the spec.
- A guest's collection carries their own link token. The owner's export creates one view link,
  labelled "Postman collection (mock access)"; revoke it under Share to switch those collections off.
- A test fails where the spec contradicts itself, for example a `nextCursor` that is not nullable while
  the examples send `null`.

## Review icons

Hover a card on the home page to set an icon (PNG, JPEG, WebP, GIF or SVG; bitmaps are shrunk to
256 px). It shows on the card and in the review's top bar.

## Share a review

Click **Share** on a review to make a secret link: *can comment* or *can view*, with an optional expiry.
A link opens that one review and nothing else. Guests choose a display name. They can edit and delete
only their own comments. **Revoke** cuts access within a few seconds.

- **Locally**, the browser on this computer is the owner. `npm run share` opens a temporary
  Cloudflare tunnel, and new links then use its address.
- **Deployed**, there is no "this computer". The owner clicks "Owner? Sign in" and pastes the
  owner key (`REDLINE_OWNER_KEY`).

## Deploy (Vercel)

Production: https://redline.apideck.dev (Vercel team *Apideck*, project `redline`; also https://redline-inky-three.vercel.app).

- The UI is static (`vite build`). The API is one function, `api/index.js`. `vercel.json` rewrites
  `/api/*` to it.
- Storage is Neon Postgres (`redline-db`, through the Vercel Marketplace), which sets `DATABASE_URL`.
  Locally, storage is SQLite in `data/` unless `DATABASE_URL` is set.
- Live updates use polling (every 2 s, 10 s in a background tab), because serverless functions cannot
  hold WebSockets.
- `REDLINE_OWNER_KEY` is a sensitive env var. The local copy is `data/deployed-owner.key` (mode 600,
  not uploaded: see `.vercelignore`).

```bash
vercel deploy --prod --scope apideck
DATABASE_URL=... node scripts/copy-to-postgres.mjs   # one-time copy of a local database
DATABASE_URL=... npm run import -- spec.yaml --name "..." # import straight into Postgres
```

## Layout

- `shared/spec.js`: parse and index a spec, pointer <-> line mapping, inline import and export,
  diff. Used by the server and the browser.
- `server/app.js`: the HTTP API and access rules. `server/db.js`: the store, with SQLite and
  Postgres drivers. `server/index.js`: the local server. `api/index.js`: the Vercel function.
- `src/`: React UI. `components/Canvas.tsx` renders the cards, `Workspace.tsx` places the pins.

## Not built yet

- Accounts. A guest's name comes from their browser, so two people on one link can use the same
  name. The link, not the name, is the credential.
- Mentions and notifications.
- External `$ref`s (other files) are shown but not followed.
