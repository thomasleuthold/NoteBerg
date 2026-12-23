# Mutation check

Optional and slow. It answers one question: *if this fix were removed, would a test notice?*

    just test-mutation                     # everything
    just test-mutation token-inflight-guard
    just test-mutation --area sync-providers
    just test-mutation --list
    just test-mutation --restore           # undo an interrupted run

For each entry in `mutants/*.mjs` the runner replaces the fix (`from`) with the code
without it (`to`) in the real source file, runs the vitest filters in `tests`, and puts
the file back. Result per mutant: KILLED (a test failed or hung, good), SURVIVED
(nothing noticed: write a test), EQUIVALENT (survived, reason in the manifest),
STALE (`from` no longer matches the code: update the entry), BASELINE (those tests
already fail). It exits non-zero on SURVIVED, STALE or BASELINE.

It edits files in place. An interrupted run is undone at the next start. Do not edit the
files under test meanwhile.

## Adding to it

1. Add an entry to `mutants/<area>.mjs` (a new area is a new file, picked up
   automatically): `id`, `file`, `from` (exact text of the fix), `to`, `tests`.
2. Run it by id. If it SURVIVES, write the test that fails without the fix.
3. Keep `from` short and tied to the fix itself, so a refactor that moves the fix still
   matches or turns STALE (a prompt to re-check), never silently stops testing.

Good mutants are the lines of a fix: a guard, an ordering, a cleanup, a forwarded field.
Mark a mutant `equivalent` only with a reason why no test could tell.

Run it after a change to the areas listed, and before a release.
