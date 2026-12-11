import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    /**
     * ══════════════════════════════════════════════════════════════════════════════════
     * 30s, RAISED FROM THE 5000ms DEFAULT ON 2026-11-17, AND NOT AS A WAY TO HIDE SLOW
     * ══════════════════════════════════════════════════════════════════════════════════
     *
     * Many of this repo's strongest gates are WHOLE-MODULE SCANS: they walk every file
     * under `components/govern` (~120 files and growing), read each one, strip comments
     * and run several regexes. That is seconds of genuine work, by design -- the
     * alternative is a hand-kept list of files, which this repo has repeatedly shown to be
     * no gate at all (one covered 31 of 103 mounted files).
     *
     * Those scans began crossing 5000ms under full-suite worker contention while passing
     * in isolation. Measured across four full runs on 2026-11-16/17, the set that tripped
     * was DIFFERENT EACH TIME -- eight distinct `it()`s across six files, including one
     * that still timed out after being raised to 15s individually.
     *
     * THAT VARIABILITY IS THE ARGUMENT FOR A GLOBAL. Patching each `it()` as it surfaces is
     * whack-a-mole against load, and it had already produced five per-test overrides that
     * documented nothing except which test happened to lose the race that day.
     *
     * ── WHY THIS IS NOT "MAKE THE RED GO AWAY" ────────────────────────────────────────
     *
     * A timeout is not a property of the code under test. When one of these fires, the
     * assertion never ran -- so the result is NO INFORMATION, which is strictly worse than
     * either a pass or a fail: it looks like a regression, costs an investigation, and
     * teaches people to re-run until green. That habit is how a real failure gets waved
     * through. Every one of the eight was confirmed to pass in isolation before this
     * changed.
     *
     * The honest cost of this line is that a test which hangs forever now takes 30s to
     * say so instead of 5s. That is the whole downside, and it is worth it.
     *
     * If a single test genuinely needs longer than 30s, give THAT test an override and say
     * why at the call site. Do not raise this number again without measuring first.
     */
    testTimeout: 30_000,
  },
})
