# Altare AFK

Keeps an authenticated [Altare AFK](https://console.altare.gg/billing/rewards/afk) page open until the daily Bolt cap (`30 / 30`, or `0 bolts left to earn today`).

GitHub Actions stops a job at 6 hours, and the cap takes about 8 hours 20 minutes. The workflow therefore runs twice per UTC day, for 260 minutes each (`timeout-minutes: 270`):

| Run | Cron (UTC) | Role |
| --- | --- | --- |
| 1 | `05 00 * * *` (00:05) | Starts just after the daily reset |
| 2 | `00 12 * * *` (12:00) | Finishes the remaining quota |

`workflow_dispatch` can start a run at any time. Set **Minutes to keep the AFK page open** below `260` for a short smoke test. Scheduled runs always use 260 minutes. Overlapping runs queue instead of sharing a browser.

## Setup

1. **Install**

   ```bash
   npm install
   npx playwright install chromium
   ```

2. **Save a session.** `npm run login` opens Chromium. Sign in if asked. When the AFK page shows `Earning now` (up to 3 minutes), it writes `auth.json` and `.env`, and prints `ALTARE_AUTH_STATE_B64`.

3. **Add the GitHub secret.** In the repository: Settings → Secrets and variables → Actions → New repository secret. Name it `ALTARE_AUTH_STATE_B64` and paste the single line between the markers. Do not commit `auth.json` or `.env`.

4. **Push and test.** Push the repository, then run the **Altare AFK** workflow with **Run workflow**. A successful auth check logs a timestamp, elapsed minutes, and `Earned today` progress such as `14.2 / 30`. When the daily cap is already reached, the job exits successfully on the first check.

Re-run step 2 and update the secret when a job fails with `Session expired or invalid`.

These two jobs use about 520 minutes per day. Private repositories include 2,000 free GitHub Actions minutes per month, so a private repo will outrun that allowance. Public repositories do not charge the included-minute quota. The session stays in the Actions secret either way; nothing in git should contain it.
