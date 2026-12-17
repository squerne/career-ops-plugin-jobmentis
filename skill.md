---
name: career-ops-plugin-jobmentis
description: How to connect career-ops to the person's JobMentis account, send their tracker to the JobMentis tracker after they approve a preview, and bring their JobMentis job matches into the pipeline.
license: MIT
---

# jobmentis

JobMentis is a career workspace with its own application tracker and, on some plans, job
matches read from employers' own job boards. This plugin connects career-ops to the person's
own JobMentis account. It has two hooks:

- `export`: sends the career-ops tracker to the JobMentis tracker. It previews first and sends
  only when the person confirms that exact preview.
- `ingest`: reads the person's stored JobMentis job matches and returns them to career-ops,
  which adds the new ones to the pipeline.

Stay within these two hooks. This plugin never applies to a job and never sends a CV, a report,
a score or a note.

## Signing in (once)

1. Run `node plugins.mjs run jobmentis ingest`. When the person is not signed in, it prints a
   link and writes nothing to the pipeline.
2. Show the person the link exactly as printed. They open it, sign in to JobMentis if asked, and
   approve "career-ops". Leave "Let it make changes" on if they want the export to send.
3. Their browser then goes to an address that starts with `http://127.0.0.1:<port>/callback?code=`
   and shows an error page. That is expected. Ask them to copy the whole address from the address
   bar and give it to you.
4. Within 5 minutes, run the same command with that address, in single quotes:
   `JOBMENTIS_SIGNIN='<the address>' node plugins.mjs run jobmentis ingest`

The address holds a code that works once, for 5 minutes, and only with a secret kept on this
computer. Do not save it anywhere else, and do not put JOBMENTIS_SIGNIN in `.env`.

The sign-in is kept in `data/jobmentis-auth.json` (readable by the person only). It lasts while
the plugin is used at least once every 90 days.

## Sending the tracker (export)

1. Run `node plugins.mjs run jobmentis export`. It sends nothing: it prints a preview of each job
   to add and each status to move, what is sent for each, the rows that are not sent and why, and
   a confirmation code.
2. Show the person the preview, in full or summarised with the counts and any row they should
   look at. Ask whether to send it.
3. Only when they say yes, run the command the preview printed:
   `JOBMENTIS_CONFIRM=<code> node plugins.mjs run jobmentis export`
   The code covers that preview only. If the tracker or JobMentis changed since, the run prints a
   new preview and sends nothing; show it and ask again.
4. Tell them the result line (added, moved, already tracked), and pass on any stop reason as it
   is written. JobMentis has a daily limit on changes; when it is reached, the run says how many
   went through. Run the export again the next day for the rest.

Never set JOBMENTIS_CONFIRM without the person having seen and approved that preview, and never
put it in `.env`.

What the export does with statuses: it adds jobs JobMentis does not track (in their current
status, with the date applied), moves a tracked job forward or closes it, and never moves a job
back or reopens one JobMentis has closed. SKIP rows are never sent; Discarded rows only archive
a job JobMentis already tracks. The README has the full table.

## Job matches (ingest)

`node plugins.mjs run jobmentis ingest` returns `Job[]` items `{ title, url, company, location }`
from the person's stored JobMentis matches (best fit first, up to 100). career-ops drops the
ones already in the tracker, the pipeline or the scan history and applies the usual filters.
Add `--dry-run` to see them without writing the pipeline.

Job matches are not turned on for every JobMentis account. When the account cannot use them, the
run returns no jobs and prints the reason JobMentis gave. Pass that on; do not retry.

## Signing out

`JOBMENTIS_SIGNOUT=1 node plugins.mjs run jobmentis ingest` ends the connection in JobMentis and
deletes the local sign-in file. The person can also end it in JobMentis: Account > Connected AI
apps > Disconnect.

## Settings

Optional, in `config/plugins.yml` under `plugins.jobmentis`:

- `statuses`: the career-ops statuses whose rows may be ADDED as new JobMentis jobs. Default:
  Evaluated, Speculative, Applied, Responded, Assessment, Interview, Offer, Hired, Rejected.
- `newOnly`: `true` to read only the matches the person has not looked at in JobMentis yet.
- `maxPages`: pages of 20 matches to read, 1 to 5 (default 5).
