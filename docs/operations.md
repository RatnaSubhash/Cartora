# Running the shop

For the person who looks after the server. Commands are run in the folder of `compose.yaml`.

## Start

1. Point the shop's domain at the server and open ports 80 and 443.
2. `cp .env.example .env` and fill it in. Keep a copy of `BACKUP_KEY` somewhere else: without it no backup can be read.
3. `docker compose up -d --build`. The certificate, the database and its tables are made automatically.
4. Create your account in the shop, then make it the first super administrator:
   `docker compose exec web node server/admin.ts you@example.org`
5. Sign in again and turn on two-step sign-in in your account. Staff pages stay closed until you do.
6. Under **Company** enter the legal name, address, GSTIN and grievance officer. Under **Rules** set shipping, returns and delivery areas. Under **Pages** replace the example legal texts.
7. In Razorpay's test mode, place an order, pay, and refund it. Only then use the live keys.

A trial copy (staging) with its own data and test keys:
`docker compose -p staging --env-file .env.staging up -d`, with other `HTTP_PORT`, `HTTPS_PORT`, `GRAFANA_PORT` and `BACKUP_DIR`.

## Update

```sh
docker compose exec backup sh /backup.sh now
git pull
docker compose up -d --build
```

Database changes are applied when the shop starts; one program does it while the others wait. They only go forward. To go back to
an older version after one, restore the backup.

## Backups and recovery

Every hour the database and new photos are encrypted into `backups/`. Everything is kept for two days, then one a day for 35 days.
Once a day the newest backup is restored into a spare database and checked. **Copy the folder to another place**, for example with
`rclone` every hour: a backup on the same server doesn't survive the loss of that server.

Target: lose at most 1 hour of data (RPO), be back within 4 hours (RTO). Ask your business whether that is enough; for less than an
hour, use a managed PostgreSQL with point-in-time recovery.

To restore:

```sh
docker compose stop web worker
ls backups
docker compose exec backup sh /backup.sh restore /backups/cartora-20270102T100000.dump.enc cartora_restored
docker compose exec db psql -U postgres -c 'ALTER DATABASE cartora RENAME TO cartora_broken' -c 'ALTER DATABASE cartora_restored RENAME TO cartora'
docker compose start web worker
```

Payments made after that backup are found again only if their order is in it. Compare the last hours in Razorpay's dashboard with
**Refunds → Do payments and orders match?**, and refund what has no order.

## When something is wrong

Grafana runs on `localhost:3001` of the server (user `admin`). Prometheus holds the alert rules from `ops/alerts.yml`. To be told by
mail or phone, connect an Alertmanager in `ops/prometheus.yml`, and let an outside service call `https://your-shop/readyz`, because a
dead server can't report itself.

| Alert | Look at |
| --- | --- |
| ShopDown | `docker compose ps`, `docker compose logs --tail 100 web` |
| WorkerStopped | `docker compose logs --tail 100 worker`, then `docker compose restart worker`. Nothing is lost; the work waits in the database. |
| ManyErrors, Slow | Errors in Grafana. All lines of one request share the number that the answer carried as `X-Request-Id`. |
| PaymentsFailing | Razorpay's status page. Unpaid orders give their stock back by themselves. |
| JobsGivenUp | `SELECT * FROM jobs WHERE failed_at IS NOT NULL`. After fixing the cause: `UPDATE jobs SET failed_at = NULL, attempts = 0, run_at = now() WHERE id = …` |
| JobsWaiting | `docker compose up -d --scale worker=2` |
| BackupOld | `docker compose logs backup`, free disk space |

## Regular work

| When | What |
| --- | --- |
| Daily | Alerts; orders waiting for payment; failed refunds; errors in the log |
| Weekly | Stock list and low stock; open questions and returns; the log; slow requests |
| Monthly | `npm outdated`, `npm update`, `npm test`; `docker compose pull` and update; pay and refund a small test order; look through reports; `SELECT file, checked_at FROM backups ORDER BY id DESC LIMIT 40` |
| Every few months | Restore a backup on another machine and measure how long it takes; who has which role; a security check by someone outside; rerun the load test with your number of products |

## Secrets

They live only in `.env` on the server. After someone leaves or something leaks:

- `RAZORPAY_*`, `SMTP_URL`, `SMS_TOKEN`, `S3_*`: make new ones at the service, change `.env`, `docker compose up -d`.
- `DB_PASSWORD`: `ALTER USER postgres PASSWORD '…'` first, then the same.
- `APP_SECRET`: encrypts the two-step keys. After changing it, staff must set up two-step sign-in again: `UPDATE users SET totp_enabled = false, totp_secret = NULL`.
- `BACKUP_KEY`: older backups still need the old key.

## How long data is kept

Sessions end after they expire. Sign-in codes are deleted after a day; sign-in history, messages and handled payment notifications
after a year. A deleted account loses its name, contact details and addresses at once, but orders and invoices stay, because tax law
requires them. Ask your adviser how long that is, and what else applies to you.
