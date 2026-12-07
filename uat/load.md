# Load test

Seeded 400 people, 120 groups, 7703 expenses, 1217 payments in 16 s.
Heavy user: in 22 groups. Busy trip: about 1,275 expenses (split payers, refunds, deleted ones, Thai baht with card fee), 310 payments (10 deleted), 12 people, one who left, real Undo wording.
Also a trip the heavy user left.

## Opening screens (milliseconds; median / 95th percentile)

| Screen | 1 person | 10 at once | 25 at once | Errors |
|---|---|---|---|---|
| Home | 112 / 119 | 995 / 1061 | 2279 / 2324 | 0 |
| Busy trip: activity | 175 / 194 | 1766 / 1804 | 4226 / 4276 | 0 |
| Busy trip: balances | 113 / 228 | 1008 / 1030 | 2464 / 2531 | 0 |
| Busy trip (type trip): balances | 102 / 106 | 1044 / 1064 | 2538 / 2659 | 0 |
| Busy trip: charts | 183 / 205 | 1588 / 1690 | 4117 / 4154 | 0 |
| Busy trip: settle up | 53 / 61 | 439 / 460 | 1057 / 1068 | 0 |
| Settle across groups | 77 / 85 | 711 / 792 | 1708 / 1756 | 0 |
| Search “Expense 1” | 481 / 490 | 4764 / 4788 | 11721 / 12058 | 0 |
| Alerts | 69 / 84 | 652 / 734 | 1539 / 1592 | 0 |

## One person at a time (median of 5 requests, one after another)

| Screen | Total ms | DB calls | Rows read | DB ms | Other ms (JS + drawing) | KB sent | Slowest call |
|---|---|---|---|---|---|---|---|
| Home | 108 | 42 | 1790 | 493 | 0 | 140 | Payment.groupBy 45 ms (20 rows) |
| Busy trip: activity | 168 | 13 | 12595 | 122 | 46 | 343 | Group.findUnique 109 ms (12485 rows) |
| Busy trip: balances | 107 | 9 | 2107 | 211 | 0 | 193 | Group.findUnique 68 ms (1583 rows) |
| Busy trip (type trip): balances | 106 | 8 | 2085 | 204 | 0 | 190 | Group.findUnique 66 ms (1583 rows) |
| Busy trip: charts | 165 | 8 | 12295 | 114 | 51 | 193 | Group.findUnique 113 ms (12185 rows) |
| Busy trip: settle up | 48 | 13 | 711 | 128 | 0 | 88 | raw.$queryRaw 23 ms (144 rows) |
| Settle across groups | 76 | 21 | 1233 | 267 | 0 | 224 | Payment.groupBy 39 ms (20 rows) |
| Search “Expense 1” | 470 | 79 | 34193 | 11254 | 0 | 434 | Expense.findMany 311 ms (1842 rows) |
| Alerts | 65 | 17 | 208 | 28 | 37 | 547 | GroupEvent.findMany 4 ms (100 rows) |
| Busy trip: balances, with Undo bar | 112 | 11 | 2109 | 223 | 0 | 194 | Group.findUnique 73 ms (1583 rows) |
| Trip I left: balances | 35 | 18 | 624 | 35 | 0 | 72 | Group.findUnique 6 ms (77 rows) |
| Trip I left: activity | 71 | 21 | 565 | 26 | 45 | 487 | GroupEvent.findMany 8 ms (60 rows) |

Server busy-ness: the slowest second held the server's single thread up by 4357.88 ms (99th percentile within that second).

## Saving at the same time
200 expenses from 12 people at once: 200 saved OK, 200 in the database, 2008 ms in total (10 ms each on average).
Balances still add up to zero: yes ✓.