# Strategy notes

- Dev window (kit grade-local, two executions byte-identical): net PnL
  about +$1,103 on $10,000, max drawdown about 0.64%, 30 trades,
  0 rejected; buy-and-hold baseline about -$869 on the same window.
- Cold-start 72-bar slices of the dev window (the final window shape):
  mean about +$233, worst about -$22, beating buy-and-hold on 15 of 17
  slices; mirrored rising-regime slices average near flat, which is the
  known weak side of a washout book.
- Parameters were chosen on a jitter plateau: the seat weight was set
  below the objective peak because +/-10% parameter jitter scored
  better there than at the peak.
- Trend-seat and momentum-entry variants were tested and rejected:
  both lowered dev, cold-slice, and mirrored scores.
