# Rating jobs

Rate **every** terminal job you read, as soon as you have judged its report.
No human does it, and ratings feed `model_pick`.

```
delegation_rate({ delegation_id, score, tags?, note? })
```

`score` is an integer 1–5 (5 = best). `tags` (max 5): `missed_bug`,
`false_positive`, `scope_creep`, `too_slow`, `great`, `caught_bug`. `note` is an
optional line of at most 500 characters.

- A review whose FAIL was real (FAIL → fix → PASS): score **5** with
  `caught_bug`, never `missed_bug`.
- A report you reject (conflict, empty or thinking-dump body, discarded): rate it
  down and tag why.
- Otherwise rate by usefulness, including a job that failed on infra and forced a
  re-route.

The server enforces (`contradictory_rating` and others; do not work around):

- `missed_bug`, `false_positive`, `scope_creep`, `too_slow` only at 1–3; `great`
  only at 4–5.
- Terminal jobs only (`CONFLICT` otherwise), parent only (`OUT_OF_SCOPE`), and
  never a job on your own base model (`self_model_rating_denied`).
- One rating per job and rater: an identical replay succeeds, a changed one is
  `CONFLICT`. There is no edit.
