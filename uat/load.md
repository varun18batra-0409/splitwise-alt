# Load test

Seeded 400 people, 120 groups, 7632 expenses, 1197 payments in 11 s.
Heavy user: in 22 groups. Busy trip: about 1,275 expenses (split payers, refunds, deleted ones, Thai baht with card fee), 310 payments (10 deleted), 12 people, one who left, real Undo wording.
Also a trip the heavy user left.

## Opening screens (milliseconds; median / 95th percentile)

| Screen | 1 person | 10 at once | 25 at once | Errors |
|---|---|---|---|---|
| Home | 86 / 93 | 823 / 859 | 1839 / 1878 | 0 |
| Busy trip: activity | 135 / 136 | 1223 / 1269 | 3116 / 3255 | 0 |
| Busy trip: balances | 81 / 84 | 733 / 774 | 1846 / 1932 | 0 |
| Busy trip (type trip): balances | 83 / 87 | 761 / 777 | 1821 / 1856 | 0 |
| Busy trip: charts | 128 / 132 | 1156 / 1266 | 2969 / 2987 | 0 |
| Busy trip: settle up | 37 / 44 | 325 / 348 | 821 / 828 | 0 |
| Settle across groups | 73 / 117 | 517 / 617 | 1226 / 1259 | 0 |
| Search “Expense 1” | 357 / 378 | 3383 / 3434 | 8499 / 8622 | 0 |
| Alerts | 54 / 61 | 449 / 563 | 1103 / 1124 | 0 |

## One person at a time (median of 5 requests, one after another)

| Screen | Total ms | DB calls | Rows read | DB ms | Other ms (JS + drawing) | KB sent | Slowest call |
|---|---|---|---|---|---|---|---|
| Home | 83 | 42 | 2741 | 364 | 0 | 133 | Payment.groupBy 31 ms (21 rows) |
| Busy trip: activity | 123 | 13 | 12511 | 86 | 37 | 386 | Group.findUnique 77 ms (12401 rows) |
| Busy trip: balances | 77 | 9 | 2134 | 147 | 0 | 193 | Group.findUnique 48 ms (1583 rows) |
| Busy trip (type trip): balances | 79 | 8 | 2102 | 148 | 0 | 191 | Group.findUnique 47 ms (1583 rows) |
| Busy trip: charts | 117 | 8 | 12211 | 80 | 37 | 193 | Group.findUnique 74 ms (12101 rows) |
| Busy trip: settle up | 37 | 13 | 751 | 92 | 0 | 90 | raw.$queryRaw 17 ms (196 rows) |
| Settle across groups | 53 | 21 | 1095 | 176 | 0 | 204 | Payment.groupBy 26 ms (21 rows) |
| Search “Expense 1” | 335 | 79 | 31823 | 7834 | 0 | 432 | Expense.findMany 211 ms (1881 rows) |
| Alerts | 46 | 17 | 201 | 19 | 27 | 547 | GroupEvent.findMany 3 ms (100 rows) |
| Busy trip: balances, with Undo bar | 79 | 11 | 2136 | 152 | 0 | 194 | Group.findUnique 47 ms (1583 rows) |
| Trip I left: balances | 25 | 18 | 605 | 25 | 0 | 73 | Group.findUnique 5 ms (77 rows) |
| Trip I left: activity | 46 | 21 | 544 | 18 | 28 | 455 | Group.findUnique 7 ms (374 rows) |

Server busy-ness: the slowest second held the server's single thread up by 7436.5 ms (99th percentile within that second).

## Saving at the same time
200 expenses from 12 people at once: 200 saved OK, 200 in the database, 1473 ms in total (7 ms each on average).
Balances still add up to zero: yes ✓.