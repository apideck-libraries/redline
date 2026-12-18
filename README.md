<div align="center">

<img src="docs/logo.svg" width="56" height="56" alt="">

# Redline

**Figma-style comments for API designs.**

Pin threads on any operation, schema, field or line of an OpenAPI spec.<br>
Share a secret link, try every call on a live mock, and see what changed between drafts.

[![License: MIT](https://img.shields.io/badge/license-MIT-e5484d.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.5-1c1c1a.svg)](https://nodejs.org)
[![OpenAPI 3.x](https://img.shields.io/badge/OpenAPI-3.x-12a594.svg)](https://spec.openapis.org/oas/latest.html)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fapideck-libraries%2Fredline&project-name=redline&repository-name=redline&env=REDLINE_OWNER_KEY&envDescription=A%20long%20random%20secret%20that%20you%20paste%20to%20sign%20in%20as%20the%20owner.%20Generate%20one%20with%3A%20openssl%20rand%20-base64%2032&envLink=https%3A%2F%2Fgithub.com%2Fapideck-libraries%2Fredline%23environment-variables&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%7D%5D)

<br>

<img src="docs/screenshot.png" alt="A Redline review: an operation card with a pinned thread on a query parameter, and the comment list on the right" width="900">

</div>

<br>

## What it does

| | |
|---|---|
| 💬 **Comments pinned to the spec** | Threads attach to a JSON Pointer, not a line number, so they follow their node through every new version. |
| 🔗 **Secret links** | Invite reviewers to view or comment, without accounts. Set an expiry. Revoke in one click. |
| 🧪 **A live mock of every version** | Each version answers real HTTP calls, checks requests against the spec, and flags examples that break it. |
| 🔀 **Versions and changes** | Upload the next draft and see what changed. Open threads carry over. |
| ✅ **Approvals** | Name approvers with a link. Open threads marked major block approval. A new version starts again at zero. |
| 📝 **Works with your YAML** | Inline `# name: text` comments import as threads and export back into the file, for teams that review in Git. |
| 🧾 **Contract tests** | Export a Postman collection with [Portman](https://github.com/apideck-libraries/portman) tests, ready to run against the mock or a real API. |
| ✨ **AI review (optional)** | Claude reads a version and posts its findings as threads, next to the human ones. |

## Quick start

```bash
git clone https://github.com/apideck-libraries/redline.git
cd redline
npm install
npm run dev        # http://127.0.0.1:4321
```

Open the page and upload an OpenAPI file (YAML or JSON), or paste a link to one. Locally, the browser on
your computer is the owner, and data is stored in SQLite at `data/redline.db`. Requires Node 22.5 or
later, for the built-in `node:sqlite`.

<details>
<summary>All commands</summary>

```bash
npm run dev            # one port: Vite in middleware mode plus the API
                       # reads .env.development.local if it exists
npm run build && npm start   # production build, same port
npm test               # unit and API tests (node:test)
npm run test:e2e       # end-to-end: Chrome against the production build (Playwright)
npm run verify         # typecheck, lint, format check, tests and build
npm run share          # open a temporary Cloudflare tunnel so others can reach your local copy
```

The server binds to 127.0.0.1. Set `HOST` and `PORT` to change it.

Import from the command line:

```bash
npm run import -- spec.yaml --name "Accounting API" --label "v0.3"
npm run import -- spec-v0.4.yaml --into <documentId> --label "v0.4"
```

</details>

## Deploy your own

### One click

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fapideck-libraries%2Fredline&project-name=redline&repository-name=redline&env=REDLINE_OWNER_KEY&envDescription=A%20long%20random%20secret%20that%20you%20paste%20to%20sign%20in%20as%20the%20owner.%20Generate%20one%20with%3A%20openssl%20rand%20-base64%2032&envLink=https%3A%2F%2Fgithub.com%2Fapideck-libraries%2Fredline%23environment-variables&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%7D%5D)

The button copies this repository to your GitHub account, creates a Vercel project, adds a Neon
Postgres database, and asks for one secret: `REDLINE_OWNER_KEY`. Generate it with:

```bash
openssl rand -base64 32
```

Keep the key. When the deploy is done, open the site, click **Owner? Sign in** and paste it.

### With the CLI

1. Clone the repository and link a project: `vercel link`.
2. Add a database: `vercel install neon`. This sets `DATABASE_URL` on the project.
3. Add the owner key: `openssl rand -base64 32 | vercel env add REDLINE_OWNER_KEY production`.
4. Deploy: `vercel deploy --prod`.

The tables are created on the first request. There is no migration step.

### How it runs on Vercel

- The UI is static (`vite build`). The API is one function, `api/index.js`. `vercel.json` rewrites
  `/api/*` to it.
- Storage is Postgres. Locally, storage is SQLite unless `DATABASE_URL` is set.
- Live updates use polling (every 2 s, 10 s in a background tab), because serverless functions cannot
  hold WebSockets.
- There is no "this computer" in a deployment, so the owner signs in with the owner key.

### Environment variables

| Variable | Required | What it does |
|---|---|---|
| `DATABASE_URL` | Yes, when deployed | Postgres connection string. The Neon integration sets it. `POSTGRES_URL` also works. |
| `REDLINE_OWNER_KEY` | Yes, when deployed | The secret the owner pastes to sign in. Mark it as sensitive. |
| `RESEND_API_KEY` | No | Sends approval codes by email through [Resend](https://resend.com). Without it, codes go to the server log. |
| `RESEND_FROM` | No | The sender for approval email, for example `Redline <redline@example.com>`. Use a domain verified in Resend. |
| `ANTHROPIC_API_KEY` | No | Turns on **AI review**. Without it, the button reports that AI review is not set up. |
| `PUBLIC_URL` | No, local only | The address used in share links from a local server, for example a tunnel URL. |
| `REDLINE_DB` | No, local only | Path of the SQLite file. Default: `data/redline.db`. |
| `HOST`, `PORT` | No, local only | Where the local server listens. Default: `127.0.0.1:4321`. |

Copy a local database to Postgres, or import a spec straight into it:

```bash
DATABASE_URL=... node scripts/copy-to-postgres.mjs
DATABASE_URL=... npm run import -- spec.yaml --name "..."
```

## Using it

### Keyboard

| Key | Action |
|---|---|
| `C` | Comment mode: click any row or source line to start a thread |
| `Esc` | Close the composer, then leave comment mode |
| `J` / `K` | Next / previous open thread |
| `1` `2` `3` | Design / Split / Source view |
| `⌘↵` | Post a comment or reply |

Outside comment mode, hover a row and click `+` to comment on it.

### Share a review

Click **Share** on a review to make a secret link: *can comment* or *can view*, with an optional expiry.
A link opens that one review and nothing else. Guests choose a display name. They can edit and delete
only their own comments. **Revoke** cuts access within a few seconds.

- **Locally**, the browser on this computer is the owner. `npm run share` opens a temporary
  Cloudflare tunnel, and new links then use its address.
- **Deployed**, there is no "this computer". The owner clicks "Owner? Sign in" and pastes the
  owner key (`REDLINE_OWNER_KEY`).

### How comments stay attached

A thread is anchored to a JSON Pointer into the parsed spec (for example
`/components/schemas/Balance/properties/type`), not to a line number. When a new version is
uploaded:

- The thread stays on its node, wherever the node moved in the file.
- **changed since vN**: the node's content differs from when the comment was written.
- **detached**: the node no longer exists in the version you are viewing.

"Changes since vN" in the toolbar marks added and changed operations, schemas and properties, and
lists what was removed.

### Inline comments in and out

On upload, comment blocks of the form `# name: text` (a common convention in spec review drafts, for
example `# apideck: ...`) become threads by `name`, on the node below them. Continuation lines belong to
the same comment. Blocks without a name can be imported too, as "source". A re-uploaded draft that
still carries earlier comments does not create duplicates (same node, author and text).

Export writes the threads back into the spec in the same `# name: text` form, with replies as
`# re name: ...`, or as a Markdown report. Inline comments that are already threads are removed
from the source first, so each appears once. JSON specs export as YAML, because JSON has no
comments.

### Live mock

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

### Postman collection (Portman)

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

### Review icons

Hover a card on the home page to set an icon (PNG, JPEG, WebP, GIF or SVG; bitmaps are shrunk to
256 px). It shows on the card and in the review's top bar.

## Project layout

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

## License

[MIT](LICENSE) © Apideck. Contributions are welcome: open an issue or a pull request.
