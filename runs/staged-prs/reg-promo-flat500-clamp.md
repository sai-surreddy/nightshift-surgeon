# [NightShift] FLAT500 promo discount exceeds small order subtotal

## NightShift Surgeon Autonomous Fix
- **Task ID:** `reg-promo-flat500-clamp`
- **Type:** `regression`
- **Culprit Commit (`git bisect`):** `d46a6c5` — perf: simplify flat promo discount branch
- **Verification:** Unit tests passed, live HTTP/static probe passed, blast-radius check passed.

> Staged automatically on branch `nightshift/reg-promo-flat500-clamp` while keeping `main` untouched.
