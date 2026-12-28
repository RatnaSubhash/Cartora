# Cartora

[![CI](https://github.com/RatnaSubhash/Cartora/actions/workflows/ci.yml/badge.svg)](https://github.com/RatnaSubhash/Cartora/actions/workflows/ci.yml)

An online shop and company website for an Indian retailer: catalogue, bag, checkout with UPI, cards and net banking, GST invoices,
stock, delivery, returns, support, and a back office with roles and reports. It was built from a written specification of 137
functional and quality requirements and 15 business rules; [docs/requirements.md](docs/requirements.md) goes through all of them and says what is still open.

![The home page](docs/images/home.jpg)

## Try it

You need [Node.js](https://nodejs.org) 24.7 or newer, and nothing else.

```sh
git clone https://github.com/RatnaSubhash/Cartora.git
cd Cartora
npm install
npm run demo
```

Open http://127.0.0.1:3000. The bar at the top turns you into a customer, the owner, or one of the staff. The demo has its own
temporary database, and a stand-in for the payment service lets you choose what the bank does: accept, decline, or take its time.
Try the coupon `WELCOME10`.

![The dashboard](docs/images/dashboard.jpg)

## What happens to the money

Most of the work went into orders and payments, where mistakes are expensive.

| What could go wrong | What happens here | Tested in `orders.test.ts` |
| --- | --- | --- |
| Many people buy the last pieces at once | Reserving the stock and saving the order are one transaction, and the database refuses to go below zero | the last pieces go to exactly as many buyers |
| A double click, or a retry after a lost connection | Each checkout has its own number; a repeat gets the same order back | a double click or a retry places one order |
| A price changes during checkout | Nothing is ordered, and the customer sees the new total | nothing is ordered if a price changed… |
| The browser claims that it has paid | Only the payment service is believed, and the amount must match | the browser can't confirm a payment by itself |
| The payment service's message is forged, repeated, or late | Signatures are checked, repeats do nothing, and late ones still count | notifications: forged, repeated, late… |
| That message never arrives | The shop asks by itself every minute | a lost notification is found by asking the gateway |
| Someone pays twice, or after the order ran out | The extra money is sent back | paying twice… / an unpaid order runs out… |
| The payment service is down | The shop goes on. Orders and refunds wait and are tried again | while the gateway is down… |
| A refund is sent but the answer gets lost | The shop looks for it before sending another | a refund whose answer got lost is not sent twice |

The last test in that file adds up all stock, payments, refunds and invoices of the others and checks that they agree.

![An order in the back office](docs/images/order.jpg)

## How it is built

```
browser ── web/              plain JavaScript modules, no build step
   │
server/app.ts                sign-in, permissions, limits, errors
   ├─ modules/               one file for each subject: orders, payments, inventory, …
   ├─ integrations/          Razorpay, mail, SMS, courier, and the stand-ins for the demo
   └─ core/                  database, jobs, cache, files, logging
   │
PostgreSQL                   data, rules that must never break, and the queue for background work
Redis, S3, Loki              optional: shared cache, photos, central logs
```

- **One program that can be split.** `--web` answers requests and `--worker` does the background work. Any number of each can run.
- **The queue is in the database.** A message or refund is saved together with the change that causes it, so neither can get lost alone.
- **The API describes itself.** Input rules, permissions and the OpenAPI document (`/api/v1/openapi.json`, readable at `/api-docs`) come from the same definition.
- **Seven dependencies**, among them Express, zod and `pg`.

## Speed

`npm run load` fills a new database with 10,000 products, 30,000 variants and 50,000 orders, and lets visitors browse, search, fill
bags, and place and cancel orders. Measured on one laptop with 16 cores that ran the visitors, one web program and PostgreSQL 17:

| Visitors at once | Requests a second | Half within | 95% within | 99% within | Failed |
| --- | --- | --- | --- | --- | --- |
| 100 | 105 | 30 ms | 81 ms | 114 ms | 0 |
| 400 | 413 | 37 ms | 140 ms | 441 ms | 0 |

The first measurement missed the target of 500 ms by far (3.4 s): each list worked out prices and stars for the whole catalogue. Now
the database keeps those summaries up to date with triggers. The time that Razorpay needs is not included.

## Tests

```sh
npm run typecheck
npm test                                                             # built-in database
TEST_DATABASE_URL=postgres://user:password@localhost/postgres npm test    # a real server
```

The pages were also driven in Edge, from the bag to the refund, and 34 pages checked at three widths. Photo storage was tried with a
real S3 server and mail with a real mail server.

## Put it online

`compose.yaml` starts everything on one server: HTTPS, two parts of the shop, PostgreSQL, Redis, encrypted hourly backups that are
restored daily as a test, Prometheus with alerts, Loki and Grafana. [docs/operations.md](docs/operations.md) explains the setup, updates, recovery and regular
work, and `.env.example` lists the settings.

Before real customers use it, you need:

- a Razorpay account, and a few payments in its test mode. The code follows Razorpay's documentation but has never met the real service.
- a mail service, and an SMS provider if customers may register by mobile number;
- a courier's API, or staff who type in tracking numbers;
- advice on GST rates, HSN codes and the legal pages. Those in the demo are examples;
- a security test by someone else.

## Not included

Pay on delivery, credit notes, more than one return for an order, several warehouses, other currencies and languages.

## Licence

[MIT](LICENSE). The products are invented and not for sale. Photos are from [Unsplash](https://unsplash.com/license), and brands visible in
them have no connection to this project. The fonts, Playfair Display and Jost, are under the [SIL Open Font License](web/fonts).
