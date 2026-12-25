# Load test

Seeded 400 people, 120 groups, 7591 expenses, 1162 payments in 11 s.
Heavy user: in 22 groups. Busy trip: about 1,275 expenses (split payers, refunds, deleted ones, Thai baht with card fee), 310 payments (10 deleted), 12 people, one who left, real Undo wording.
Also a trip the heavy user left.

## Opening screens (milliseconds; median / 95th percentile)

| Screen | 1 person | 10 at once | 25 at once | Errors |
|---|---|---|---|---|
| Home | 87 / 95 | 792 / 826 | 1825 / 1860 | 0 |
| Busy trip: activity | 127 / 128 | 1155 / 1203 | 3020 / 3072 | 0 |
| Busy trip: balances | 79 / 83 | 730 / 756 | 1801 / 1855 | 0 |
| Busy trip (type trip): balances | 85 / 86 | 753 / 798 | 1793 / 1856 | 0 |
| Busy trip: charts | 132 / 146 | 1198 / 1204 | 2997 / 3055 | 0 |
| Busy trip: settle up | 40 / 41 | 315 / 329 | 790 / 806 | 0 |
| Settle across groups | 53 / 56 | 497 / 507 | 1194 / 1207 | 0 |
| Search “Expense 1” | 332 / 335 | 3196 / 3287 | 7949 / 8048 | 0 |
| Alerts | 48 / 67 | 432 / 441 | 1118 / 1148 | 0 |

## One person at a time (median of 5 requests, one after another)

| Screen | Total ms | DB calls | Rows read | DB ms | Other ms (JS + drawing) | KB sent | Slowest call |
|---|---|---|---|---|---|---|---|
| Home | 84 | 42 | 2900 | 379 | 0 | 133 | Payment.groupBy 30 ms (21 rows) |
| Busy trip: activity | 123 | 13 | 12563 | 87 | 36 | 344 | Group.findUnique 80 ms (12453 rows) |
| Busy trip: balances | 81 | 9 | 2136 | 152 | 0 | 193 | Group.findUnique 48 ms (1583 rows) |
| Busy trip (type trip): balances | 80 | 8 | 2084 | 149 | 0 | 191 | Group.findUnique 47 ms (1583 rows) |
| Busy trip: charts | 119 | 8 | 12263 | 81 | 38 | 193 | Group.findUnique 73 ms (12153 rows) |
| Busy trip: settle up | 36 | 13 | 715 | 92 | 0 | 91 | raw.$queryRaw 17 ms (179 rows) |
| Settle across groups | 53 | 21 | 1187 | 180 | 0 | 222 | Payment.groupBy 29 ms (21 rows) |
| Search “Expense 1” | 333 | 79 | 31812 | 7550 | 0 | 435 | Expense.findMany 222 ms (1888 rows) |
| Alerts | 47 | 17 | 205 | 20 | 27 | 547 | CollectionEntry.findMany 5 ms (0 rows) |
| Busy trip: balances, with Undo bar | 79 | 11 | 2138 | 151 | 0 | 194 | Group.findUnique 48 ms (1583 rows) |
| Trip I left: balances | 23 | 18 | 607 | 24 | 0 | 72 | Group.findUnique 4 ms (77 rows) |
| Trip I left: activity | 47 | 21 | 552 | 18 | 29 | 487 | Group.findUnique 5 ms (382 rows) |

Server busy-ness: the slowest second held the server's single thread up by 2852.13 ms (99th percentile within that second).

## Saving at the same time
200 expenses from 12 people at once: 200 saved OK, 200 in the database, 1437 ms in total (7 ms each on average).
Balances still add up to zero: yes ✓.