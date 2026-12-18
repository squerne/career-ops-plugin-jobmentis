# career-ops-plugin-jobmentis

A community plugin for [career-ops](https://github.com/career-ops-hq/career-ops) that connects a
career-ops install to your own [JobMentis](https://www.jobmentis.com) account.

## What it does

- **export**: sends your career-ops tracker (`data/applications.md`) to your JobMentis tracker.
  Jobs JobMentis does not track yet are added in their current status, with the date you applied.
  Jobs it already tracks have their status moved forward when career-ops is further along. The
  first run is always a preview; nothing is sent until you confirm that exact preview.
- **ingest**: reads the job matches JobMentis keeps for you (matched nightly from employers' own
  job boards) and returns them to career-ops, which adds the new ones to `data/pipeline.md` after
  its usual checks (already tracked, already in the pipeline, already scanned, blacklist, title
  and location filters).

It never applies to a job, and it never writes your career-ops files: career-ops writes the
pipeline itself, and the export only reads a snapshot of your tracker.

## What is sent, and what is not

For a job to **add** (`add_jobs_to_tracker`, up to 25 a call):

| Field | From the tracker row |
|---|---|
| `title` | Role |
| `company` | Company |
| `url` | the posting link, when the row has one |
| `location` | Location, when the tracker has that column |
| `status` | the status, mapped as below |
| `date_applied` | when the row was first set to Applied (from `data/status-log.tsv`), else the row's date; only for statuses that mean you applied, and never a date in the future |

For a job to **move** (`update_job_applications`, up to 100 a call): the JobMentis job id, the
new status, and the date applied when the job moves past Applied for the first time.

**Never sent**: notes, scores, evaluation reports, CVs, cover letters, PDFs, the `via` and
follow-up columns, or anything else from your career-ops folder.

**Read from JobMentis**: your tracked jobs, closed ones included, 50 a page until the whole
tracker is read (`my_job_applications`: title, employer, status, posting link), to avoid
duplicates; your job matches (`my_job_matches`: title, employer, place,
posting link) for the ingest. Only title, link, employer and place reach career-ops.

## Privacy

- The plugin talks only to `www.jobmentis.com` and `jobmentis.com`, through career-ops' guarded
  fetch (HTTPS, those hosts only).
- Your sign-in is kept in `<data root>/data/jobmentis-auth.json`, readable by you only (mode
  600). career-ops keeps `data/` out of git. The file holds the app id JobMentis gave
  career-ops, a refresh token (90 days, replaced on every use) and the current access token
  (1 hour). It never holds your password.
- In JobMentis, the connection appears under Account > Connected AI apps as "career-ops", marked
  as an app on this computer. Disconnect it there at any time, or sign out from career-ops (below).
- Like any connected app, JobMentis records which of its functions the connection used and
  when, and keeps the jobs you send in your tracker.

## Install

Once the plugin is in the career-ops registry:

```bash
node plugins.mjs add jobmentis
```

Before that, install it from this repository at a pinned commit:

```bash
node plugins.mjs add squerne/career-ops-plugin-jobmentis --sha <40-hex-commit>
```

Then turn it on. career-ops shows what the plugin may do (its hooks and hosts) and records your
consent:

```bash
node plugins.mjs enable jobmentis            # shows the capability card
node plugins.mjs enable jobmentis --confirm  # grants it
```

No API key is needed: you sign in with your JobMentis account.

## Sign in (once)

```bash
node plugins.mjs run jobmentis ingest
```

The first run registers career-ops with JobMentis and prints a sign-in link.

1. Open the link, sign in to JobMentis if asked, and approve "career-ops". Leave "Let it make
   changes" on if you want the export to send; without it the connection is read only.
2. Your browser then goes to an address that starts with `http://127.0.0.1:<port>/callback?code=`.
   **That page does not load, and that is expected.** Copy the whole address from the address bar.
3. Within 5 minutes, run the same command with that address:

```bash
JOBMENTIS_SIGNIN='http://127.0.0.1:53124/callback?code=...&state=...' node plugins.mjs run jobmentis ingest
```

(PowerShell: `$env:JOBMENTIS_SIGNIN='...'; node plugins.mjs run jobmentis ingest`.)

Why the copy and paste: career-ops plugins may not open a network listener or start another
program, so the plugin cannot catch the browser's return itself or open the browser for you. The
code in that address works once, for 5 minutes, and only together with a secret that never left
your computer (PKCE), so the address is of no use to anyone else.

After that, the plugin renews its access by itself. If the connection ends (you disconnected it
in JobMentis, or did not use it for 90 days), the next run prints a new sign-in link.

## Send your tracker (export)

```bash
node plugins.mjs run jobmentis export
```

This prints a preview and sends nothing: each job to add, each status to move, the rows that
are not sent and why, and a code. To send exactly that preview:

```bash
JOBMENTIS_CONFIRM=1a2b3c4d node plugins.mjs run jobmentis export
```

The code stands for that preview only. If your tracker or JobMentis changed in between, the run
shows a new preview and sends nothing. `--dry-run` never sends, code or not. This follows
career-ops' own `import-tracker` convention (preview by default, explicit confirmation to
write); a plugin cannot add its own `--confirm` flag to `plugins.mjs run`, so the confirmation
is an environment variable bound to the preview.

Running the export again later is safe: jobs already in step are left alone.

**Duplicates.** A row matches a JobMentis job when the posting links are the same posting
(career-ops' own link key, which also reads LinkedIn and Indeed job ids), or else when the
employer and title are the same (case, accents, punctuation and legal forms like "Inc." or
"GmbH" ignored; an agency name JobMentis holds also counts). The same job twice in your
tracker is sent once, from its last row. JobMentis also refuses to add a job it already tracks.
If JobMentis reports that an "added" job was already tracked (a tracker too long to list in full),
its status is not changed: the export lists the move it would have made and leaves it for you.
The preview lists every job to add and every status to move.

**Daily limit.** JobMentis counts every 10 jobs or changes as one daily action. When the limit
is reached, the export sends what still fits, says how many went through and why it stopped,
and leaves the rest for the next run.

## Status mapping

| career-ops | JobMentis | Added as a new job by default |
|---|---|---|
| Evaluated | Bookmarked | yes |
| Speculative | Applied | yes |
| Applied | Applied | yes |
| Responded | Applied (a reply is not yet an interview) | yes |
| Assessment | Interviewing | yes |
| Interview | Interviewing | yes |
| Offer | Offer_Received | yes |
| Hired | Offer_Accepted | yes |
| Rejected | Rejected | yes (kept as a record; JobMentis reads no fit for closed jobs) |
| Discarded | Archived | no: only archives a job JobMentis already tracks |
| SKIP | not sent | never |

Localized and legacy cells (`Aplicado`, `Mülakat`, `**Interview** 2026-02-10`) are read as
their canonical state, using the aliases of career-ops' `templates/states.yml`. A status that
is not a career-ops state is reported and not sent.

For a job JobMentis already tracks, the export only moves it **forward** (Bookmarked, then
Preparing, Applied, Interviewing, Negotiating or Offer_Received, Offer_Accepted) or **closes**
an open job (Rejected, Archived). It never moves a job back and never reopens a job JobMentis
has closed (one exception: No_Answer becomes Rejected). JobMentis's own record wins in every
other case, and the preview says so.

## Job matches (ingest)

```bash
node plugins.mjs run jobmentis ingest            # add new matches to the pipeline
node plugins.mjs run jobmentis ingest --dry-run  # only list them
```

Returns up to 100 matches, best fit first, as `{ title, url, company, location }`. Matches
without a posting link are skipped. Job matches are not turned on for every JobMentis account:
without them the ingest returns nothing and prints the reason JobMentis gives.

## Sign out

```bash
JOBMENTIS_SIGNOUT=1 node plugins.mjs run jobmentis ingest
```

Ends the connection in JobMentis (token revocation, RFC 7009) and deletes the local sign-in file.

## Settings

Optional, non-secret, in `config/plugins.yml`:

```yaml
plugins:
  jobmentis:
    enabled: true
    statuses: [Applied, Responded, Assessment, Interview, Offer, Hired, Rejected]  # rows to ADD
    newOnly: false   # true: only matches you have not looked at in JobMentis
    maxPages: 5      # pages of 20 matches, 1 to 5
```

`statuses` decides which rows may be added as new JobMentis jobs. Status moves on jobs JobMentis
already tracks happen for every mapped status.

## Environment variables

All optional, all read through career-ops' scoped `ctx.env`:

| Variable | Use |
|---|---|
| `JOBMENTIS_SIGNIN` | the address your browser went to after approving (one run, then remove it) |
| `JOBMENTIS_CONFIRM` | the code of the export preview to send |
| `JOBMENTIS_SIGNOUT` | `1` to end the connection |
| `JOBMENTIS_URL` | another JobMentis origin, such as `http://localhost:3000` for a local server |

`JOBMENTIS_URL` only works for a host in `allowedHosts`: career-ops' fetch refuses any other. For
a local JobMentis, edit your installed copy's `manifest.json` to add `"localhost"` to
`allowedHosts` and `"allowsLocalhost": true` (career-ops then asks you to re-trust the plugin).
Each origin keeps its own sign-in file.

## How it talks to JobMentis

- **Sign-in**: OAuth 2.1 authorization code with PKCE (S256), as a public client. The endpoints
  come from `/.well-known/oauth-authorization-server`. career-ops is registered once by Dynamic
  Client Registration (RFC 7591) with the client name `career-ops` and the redirect
  `http://127.0.0.1/callback`; each sign-in uses a random port, which JobMentis accepts for a
  loopback redirect (RFC 8252, 7.3). Scopes `jobmentis.read jobmentis.write`, resource
  `https://www.jobmentis.com/api/mcp`.
- **Calls**: JSON-RPC 2.0 over HTTPS POST to `https://www.jobmentis.com/api/mcp`, the MCP
  2025-era shape: `initialize` once per run (protocol `2025-11-25`), `notifications/initialized`,
  then `tools/call` with the `mcp-protocol-version` header. A 401 renews the access token once
  and retries. Each answer's data is read from its `structuredContent` (`{ ok, message, data }`,
  or `{ ok: false, error: { code, ... } }` for a refusal such as a daily cap), with the text
  answer as the fallback.
- **Tools used**: `my_job_applications`, `add_jobs_to_tracker`, `update_job_applications`,
  `my_job_matches`. No other.

## Develop

```bash
node --test
```

The tests use `node:assert` and a small runner in `test/_harness.mjs`, with a fake JobMentis in
`test/_fake.mjs`. They do not use `node:test`: career-ops' plugin audit reads every file in the
plugin's folder, tests included, and allows only some `node:` modules. `node --test` still runs
each file and reports it. No dependencies; Node 20 or later. The tests run offline: no request
leaves the machine.

`node plugin-audit.mjs <this folder>`, run from a career-ops checkout, is clean.

## License

MIT, see [LICENSE](LICENSE).
