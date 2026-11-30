# Load test

Seeded 400 people, 120 groups, 7648 expenses, 1241 payments in 11 s.
Heavy user: in 22 groups. Busy trip: about 1,275 expenses (split payers, refunds, deleted ones, Thai baht with card fee), 310 payments (10 deleted), 12 people, one who left, real Undo wording.
Also a trip the heavy user left.

## Opening screens (milliseconds; median / 95th percentile)

| Screen | 1 person | 10 at once | 25 at once | Errors |
|---|---|---|---|---|
| Home | 98 / 104 | 906 / 951 | 2120 / 2203 | 0 |
| Busy trip: activity | 143 / 148 | 1299 / 1394 | 3415 / 3624 | 0 |
| Busy trip: balances | 87 / 87 | 776 / 816 | 1926 / 1949 | 0 |
| Busy trip (type trip): balances | 91 / 130 | 802 / 833 | 1884 / 1922 | 0 |
| Busy trip: charts | 137 / 144 | 1197 / 1340 | 3002 / 3114 | 0 |
| Busy trip: settle up | 39 / 111 | 330 / 333 | 810 / 822 | 0 |
| Settle across groups | 56 / 59 | 510 / 532 | 1227 / 1234 | 0 |
| Search “Expense 1” | 375 / 460 | 3386 / 3405 | 8358 / 8543 | 0 |
| Alerts | 49 / 136 | 444 / 458 | 1105 / 1168 | 0 |

## One person at a time (median of 5 requests, one after another)

| Screen | Total ms | DB calls | Rows read | DB ms | Other ms (JS + drawing) | KB sent | Slowest call |
|---|---|---|---|---|---|---|---|
| Home | 92 | 42 | 3273 | 401 | 0 | 133 | Payment.groupBy 30 ms (21 rows) |
| Busy trip: activity | 130 | 13 | 12510 | 90 | 40 | 432 | Group.findUnique 80 ms (12400 rows) |
| Busy trip: balances | 77 | 9 | 2131 | 148 | 0 | 193 | Group.findUnique 47 ms (1583 rows) |
| Busy trip (type trip): balances | 79 | 8 | 2082 | 147 | 0 | 191 | Group.findUnique 45 ms (1583 rows) |
| Busy trip: charts | 122 | 8 | 12210 | 83 | 39 | 193 | Group.findUnique 77 ms (12100 rows) |
| Busy trip: settle up | 37 | 13 | 735 | 93 | 0 | 94 | raw.$queryRaw 17 ms (144 rows) |
| Settle across groups | 53 | 21 | 1186 | 182 | 0 | 222 | Payment.groupBy 26 ms (21 rows) |
| Search “Expense 1” | 331 | 79 | 32289 | 7674 | 0 | 428 | Expense.findMany 211 ms (1847 rows) |
| Alerts | 47 | 17 | 209 | 20 | 27 | 547 | Invite.findMany 11 ms (0 rows) |
| Busy trip: balances, with Undo bar | 84 | 11 | 2134 | 158 | 0 | 194 | Group.findUnique 52 ms (1583 rows) |
| Trip I left: balances | 26 | 18 | 608 | 27 | 0 | 72 | Group.findUnique 4 ms (77 rows) |
| Trip I left: activity | 48 | 21 | 549 | 22 | 26 | 475 | GroupEvent.findMany 6 ms (0 rows) |

Server busy-ness: the slowest second held the server's single thread up by 7876.9 ms (99th percentile within that second).

## Saving at the same time
200 expenses from 12 people at once: 200 saved OK, 200 in the database, 1452 ms in total (7 ms each on average).
Balances still add up to zero: yes ✓.