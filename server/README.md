# Server-side sync

Runs the addon's Flex Query import on a server, without a browser. It reuses the
addon's own fetch, parsing, ticker resolution, conversion, FX splitting and
deduplication, and writes to Wealthfolio through its `/mcp` endpoint.

Each run:

1. Downloads the Activity Flex Query statement.
2. Finds the `<group> - <CURRENCY>` account for every currency in the Cash Report
   and creates any that are missing (e.g. `IBKR - JPY` after a first yen trade).
3. Skips activities already in Wealthfolio (the addon's fingerprints, plus
   Wealthfolio's own duplicate check).
4. Validates with `prepare_activity_import`; stops without importing if any row is invalid.
5. Imports with `commit_activity_import` (only with `--commit`).
6. Links the two legs of each FX conversion imported in this run.

Validation and import results are saved as JSON in `SYNC_LOG_DIR` for every run.

## Requirements

- Node 20+ and the repo's dependencies (`pnpm install`)
- Wealthfolio with MCP enabled and an access token
- The same Flex Query the addon uses (see the main README for the required sections)

## Setup

```bash
cd ~/wealthfolio_ibkr_sync/wealthfolio-ibkr-addon
git fetch && git checkout server-sync && pnpm install

cp server/sync.env.example /etc/wealthfolio-ibkr-sync.env
chmod 600 /etc/wealthfolio-ibkr-sync.env
nano /etc/wealthfolio-ibkr-sync.env     # fill in tokens and query id
```

First run by hand, as a dry run (changes nothing):

```bash
set -a; source /etc/wealthfolio-ibkr-sync.env; set +a
pnpm sync
```

Check the listed activities, then import for real:

```bash
pnpm sync --commit
```

## Daily timer

```bash
cp server/wealthfolio-ibkr-sync.service server/wealthfolio-ibkr-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now wealthfolio-ibkr-sync.timer

systemctl list-timers wealthfolio-ibkr-sync.timer   # next run
journalctl -u wealthfolio-ibkr-sync -n 100          # last run's output
systemctl start wealthfolio-ibkr-sync               # run now
```

Adjust `WorkingDirectory` and the nvm path in the service file if your setup differs.
Flex statements only include completed days, so a trade appears the morning after.
