# The specification, line by line

What the Software Requirements Specification (version 1.0, December 2026) asks for, where it is, and what proves it.

- **Done**: built, and covered by a test or a check described here.
- **Partly**: built, but something from outside is missing. The text says what.
- **Company**: can't be settled by software alone.

Tests are named by file: `orders` means `test/orders.test.ts`. "Browser" means the page was driven in Microsoft Edge.

## Functional requirements

| | Requirement | Status | How |
| --- | --- | --- | --- |
| FR-01, 04 | Register and verify by email or mobile | Partly | Six-digit codes; `accounts`. Mail works with any SMTP server. SMS needs a contract with a provider and, in India, DLT registration |
| FR-02, 10 | Sign in and out, sessions | Done | Random token, stored only as a hash, `HttpOnly` cookie; 14 days, staff 12 hours; `accounts` |
| FR-03 | Password reset | Done | Signs out everywhere; `accounts` |
| FR-05, 06 | Profile and addresses | Done | A new email or mobile must be confirmed; `accounts` |
| FR-07 | Roles | Done | Customers and five staff roles, with 13 permissions, which a super administrator can change; `accounts` tries every staff address with wrong roles |
| FR-08 | Account deletion | Done | Personal data goes, invoices stay; refused while an order is open; `accounts` |
| FR-09 | Sign-in log | Done | Visible to the customer and to staff |
| FR-11–19 | Products, categories, variants, photos, details, prices, availability | Done | `shop`. Products are hidden rather than deleted, because old orders refer to them |
| FR-20 | Import and export | Done | CSV, all or nothing, up to 5,000 lines; `shop` |
| FR-21–27 | Browse, search, filter, sort, details, stock, prices | Done | `shop`, browser |
| FR-28–32, 34 | Bag with taxes and shipping, kept with the account | Done | The bag of a visitor joins the account at sign-in; `shop`, `pricing` |
| FR-33 | Coupons | Done | `orders`, `shop` |
| FR-35 | Wishlist | Done | `shop` |
| FR-36 | Stock check before checkout | Done | Again inside the order's transaction; `orders` |
| FR-37–41 | Orders, numbers, details, history, status | Done | `orders`, browser |
| FR-42, 43 | Staff manage orders | Done | Only sensible steps are possible, such as packed after paid; `orders`, browser |
| FR-44 | Cancellation | Done | Until packing or sending, as set under Rules; `orders` |
| FR-45 | Invoices | Done | GST invoice without gaps in the numbers, printable or as PDF from the browser. Credit notes for refunds are **not** made |
| FR-46 | Messages about orders | Done | On the page and by mail or SMS; same limits as FR-01 |
| FR-47, 48 | Payment gateway with UPI, cards, net banking | Partly | Razorpay's API and checkout page. Tested only against a simulator that follows Razorpay's documentation; needs your keys and a test payment |
| FR-49–52 | Verified, recorded, failed, pending, repeated payments | Done | `orders`; see the table in the README |
| FR-53 | Refunds | Done | Whole or part, never more than was paid; `orders` |
| FR-54 | Receipts | Done | One for each payment |
| FR-55 | Reconciliation | Done | Every minute for unclear orders, and a page that compares payments and orders; `orders` |
| FR-56–60, 62 | Stock, reservations, corrections, history | Done | The database itself refuses to sell more than there is; `orders`, `shop` |
| FR-61 | Low-stock alerts | Done | A limit for each variant; message to staff and a list; `shop` |
| FR-63, 64 | Shipping costs and addresses | Done | `pricing` |
| FR-65, 66 | Courier and tracking number | Partly | A place to connect a courier, and a simulated one in the demo. Without a courier, staff type in the courier's name and number |
| FR-67, 68, 70 | Shipment status, tracking, history | Done | `orders` |
| FR-69 | Returns | Done | Request, approve, receive, refund. One return for each order |
| FR-71, 72, 75 | Questions, tickets, answers | Done | Also for visitors without an account; `shop` |
| FR-73, 74 | Reviews and moderation | Done | Only after delivery; `shop` |
| FR-76–81 | Company details, announcements, news, legal pages, FAQ | Done | `shop`. The texts in the demo are examples and not legal advice |
| FR-82–88 | Dashboard and reports | Done | Sales, orders, categories, products, stock, customers, payments, refunds; by date and as CSV; `shop` checks them against the orders |

## Quality requirements

| | Requirement | Status | How |
| --- | --- | --- | --- |
| NFR-01–03 | Speed | Done | Measured with `npm run load`, see the README. Repeat it on your own server |
| NFR-04, 05 | Queries and caching | Done | Summaries for lists are kept by the database; lists and categories are cached in Redis |
| NFR-06, 28 | Work in the background | Done | Messages, refunds and gateway notifications go through a queue in PostgreSQL |
| NFR-07 | HTTPS | Done | Caddy gets the certificate; secure cookies and HSTS |
| NFR-08 | Argon2id | Done | `pricing` |
| NFR-09 | Roles | Done | See FR-07 |
| NFR-10 | SQL injection, XSS, CSRF | Done | Values never become part of SQL; pages add text as text; strict content policy; `SameSite` cookies and a required header; `accounts`, browser |
| NFR-11, 14 | Sessions, rate limits | Done | Shared by all servers through Redis; `accounts` |
| NFR-12 | Encryption | Done | Two-step keys and backups. Addresses and names are not encrypted separately: use an encrypted disk |
| NFR-13 | Two-step sign-in | Done | Required for staff; authenticator app; `accounts` |
| NFR-15 | Security and staff log | Done | The database refuses to change or delete entries |
| NFR-16 | No card data | Done | Cards are typed only into Razorpay's page |
| NFR-17 | 99.9% availability | Company | Needs more than one server and a hosting contract. The program supports it: several copies, checks, and restarts one at a time |
| NFR-18, 23 | Failures outside | Done | Stopping Redis, PostgreSQL and the gateway was tried; `orders` for the gateway |
| NFR-19, 20 | No double orders, consistent data | Done | `orders` ends by checking that everything adds up |
| NFR-21, 22, 45–47 | Backups | Done | Hourly, encrypted, restored daily as a test. Copying them to another place is up to you |
| NFR-24–26 | Growth | Done | Any number of web programs and workers. PostgreSQL is one server, which can grow for a long time |
| NFR-27 | CDN | Partly | Photos have permanent names and may be kept by a CDN. Setting one up is left to you |
| NFR-29–35 | Maintainable code | Done | Strict TypeScript, one module for each subject, tests, OpenAPI at `/api/v1/openapi.json`, a security check of the dependencies on every change, and monthly updates as in operations.md |
| NFR-36, 37, 39, 40 | Devices, messages, short checkout | Done | 34 pages at three widths from 360 px, checked for overflow; one checkout page |
| NFR-38 | WCAG 2.2 AA | Partly | Labels, contrast, keyboard focus and reduced motion are built in; labels and contrast were checked by script. Nobody has tested it with a screen reader yet |
| NFR-41 | Browsers | Partly | Tested in Edge. Uses only features that Chrome, Firefox and Safari also have, but wasn't tried there |
| NFR-42–44 | Hosting, HTTP and JSON, databases | Done | Docker; tested with PostgreSQL 17 |
| NFR-48, 49 | RTO 4 h, RPO 1 h | Company | The backups allow 1 hour. Measure a restore with your amount of data |

## Business rules

| | Rule | Where it is enforced |
| --- | --- | --- |
| BR-01, 05 | Nothing unavailable is sold, stock is never negative | In the database (`CHECK`) and in the order's transaction |
| BR-02, 07 | Prices | Always calculated by the server. Changing them needs its own permission |
| BR-03, 11 | Discounts | A limit for all coupons under Rules; dates and number of uses |
| BR-04 | Paid only after confirmation | Only the gateway's answer or signed message counts; the database refuses paid states without a payment date |
| BR-06, 08 | Refunds and cancellation | Days for returns, and whether packed orders can be cancelled, are set under Rules |
| BR-09 | Order numbers | Unique in the database |
| BR-10 | Taxes | CGST and SGST, or IGST, by the place of delivery. **The rates and HSN codes in the demo are examples; have them checked** |
| BR-12 | Delivery areas | PIN codes or their first digits |
| BR-13 | Reviews | Only by someone who received the product |
| BR-14 | Stock corrections | Reason and person, can't be changed later |
| BR-15 | Refunds | Never more than is left of the payment |

## The other chapters

- **Architecture, database, API (5–7):** one program made of modules, all 26 entities, every address in the document, versions under
  `/api/v1`, and one format for errors. `/api` without a version means the newest.
- **Transactions (8):** the README lists each failure and its test.
- **Testing (10):** unit, integration, system, security and load tests, and restoring backups. Security tests by an outside
  company and acceptance by the people who will run the shop are still to be done.
- **DevOps (11):** checks on every change, an image for each version tag, staging as a second copy, monitoring, central logs, alerts.
  Updating the server is one command and not automatic. Errors go to the central log rather than to Sentry.
- **Maintenance (12):** [operations.md](operations.md).
- **Law (13):** the pages that Indian law asks for exist, such as grievance officer, returns and privacy, and data can be deleted. Whether that is enough is a
  question for a lawyer and a tax adviser.
- **Acceptance (14):** open are 10 (outside security test), 14 (acceptance by the business), and 6 with real payments.
- **Future ideas (15):** not built.
