# ChronoLedger

> [!WARNING]
> **Disclaimer — 100% Vibe-Coded Software**
>
> This entire project was **completely vibe-coded** with AI. It was built for personal use, has not been formally audited, and is provided strictly **"as is"** without warranty of any kind. **I take zero responsibility** for any bugs, broken math, security issues, data loss, or anything else that may happen if you run, deploy, or rely on this code. Use entirely at your own risk.

---

**ChronoLedger** is a lightweight, self-hosted personal time tracker built around **weekly project time goals with infinite carryover**.

Instead of resetting your progress to zero every Sunday, ChronoLedger acts like a running ledger for your time:
- Log **less** than a project's weekly goal $\rightarrow$ the unlogged difference carries forward into next week as **debt**.
- Log **more** than a project's weekly goal $\rightarrow$ the extra time carries forward into next week as **surplus**, reducing next week's effective target.

## Features

- **Weekly Dashboard (`/`):** Color-coded progress bars per active project showing logged time, base weekly goal, carried debt/surplus, and effective weekly target across Sunday-start weeks.
- **5-Minute Granularity Logging:** Custom calendar + 5-minute time picker (`Start Time` and optional `End Time`, defaulting to *now* rounded to the nearest 5 minutes). Entries crossing midnight or week boundaries are handled cleanly using naive local timestamps (no timezone-shift surprises).
- **Monthly View (`/month`):** Calendar/daily breakdown and per-project totals for any month.
- **Settings & Raw Entry Editor (`/settings`):** Create, recolor, pause/archive, or adjust weekly goals for projects (preserving historical weekly snapshots in `weekly_goals`), plus inline editing and deletion of logged time entries.
- **Tiny Footprint:** Single Node.js process (`Express` + `better-sqlite3` in WAL mode) written end-to-end in TypeScript, serving static HTML/CSS and compiled browser ES modules with zero frontend bundler.
- **Optional Cloudflare Access JWT Auth:** Built-in, zero-dependency RS256 verification of `Cf-Access-Jwt-Assertion` headers when deployed behind Cloudflare Zero Trust (automatically disabled in local dev).
