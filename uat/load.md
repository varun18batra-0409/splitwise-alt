# Load test

Seeded 400 people, 120 groups, 7124 expenses, 1173 payments in 14 s.
Heavy user: in 22 groups. Busy trip: about 1,275 expenses (split payers, refunds, deleted ones, Thai baht with card fee), 310 payments (10 deleted), 12 people, one who left, real Undo wording.
Also a trip the heavy user left.

## Opening screens (milliseconds; median / 95th percentile)

| Screen | 1 person | 10 at once | 25 at once | Errors |
|---|---|---|---|---|
| Home | 110 / 112 | 1016 / 1097 | 2286 / 2522 | 0 |
| Busy trip: activity | 158 / 168 | 1553 / 1668 | 3770 / 3825 | 0 |
| Busy trip: balances | 88 / 92 | 848 / 852 | 2094 / 2203 | 0 |
| Busy trip (type trip): balances | 92 / 95 | 873 / 878 | 2064 / 2081 | 0 |
| Busy trip: charts | 159 / 170 | 1349 / 1456 | 3501 / 3520 | 0 |
| Busy trip: settle up | 40 / 62 | 359 / 404 | 901 / 929 | 0 |
| Settle across groups | 63 / 65 | 610 / 725 | 1479 / 1502 | 0 |
| Search “Expense 1” | 403 / 455 | 4010 / 4040 | 9833 / 10192 | 0 |
| Alerts | 54 / 58 | 581 / 589 | 1394 / 1938 | 0 |

## One person at a time (median of 5 requests, one after another)

| Screen | Total ms | DB calls | Rows read | DB ms | Other ms (JS + drawing) | KB sent | Slowest call |
|---|---|---|---|---|---|---|---|
| Home | 101 | 42 | 3166 | 435 | 0 | 133 | Payment.groupBy 32 ms (21 rows) |
| Busy trip: activity | 142 | 13 | 12472 | 102 | 40 | 389 | Group.findUnique 90 ms (12362 rows) |
| Busy trip: balances | 85 | 9 | 2094 | 157 | 0 | 193 | Group.findUnique 52 ms (1583 rows) |
| Busy trip (type trip): balances | 88 | 8 | 2116 | 159 | 0 | 191 | Group.findUnique 52 ms (1583 rows) |
| Busy trip: charts | 136 | 8 | 12172 | 92 | 44 | 193 | Group.findUnique 85 ms (12062 rows) |
| Busy trip: settle up | 37 | 13 | 696 | 100 | 0 | 89 | raw.$queryRaw 19 ms (172 rows) |
| Settle across groups | 60 | 21 | 1133 | 208 | 0 | 265 | Payment.groupBy 30 ms (21 rows) |
| Search “Expense 1” | 395 | 79 | 31926 | 9155 | 0 | 433 | Expense.findMany 271 ms (1349 rows) |
| Alerts | 52 | 17 | 210 | 23 | 29 | 547 | GroupEvent.findMany 4 ms (100 rows) |
| Busy trip: balances, with Undo bar | 91 | 11 | 2096 | 167 | 0 | 194 | Group.findUnique 51 ms (1583 rows) |
| Trip I left: balances | 29 | 18 | 609 | 29 | 0 | 72 | Group.findUnique 5 ms (77 rows) |
| Trip I left: activity | 54 | 21 | 550 | 21 | 33 | 460 | Group.findUnique 6 ms (380 rows) |

Server busy-ness: the slowest second held the server's single thread up by 9462.35 ms (99th percentile within that second).

## Saving at the same time
200 expenses from 12 people at once: 200 saved OK, 200 in the database, 1893 ms in total (9 ms each on average).
Balances still add up to zero: yes ✓.