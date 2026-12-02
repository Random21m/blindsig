## Summary
- What changed and why:

## Security & Audit Triage
- [ ] Diff-scoped review done (focus on High/Critical risks: fund loss, key leak, auth bypass, broken flows; avoid unrelated low-severity churn)
- [ ] If touching security boundaries (PIN/crypto, SSRF/URL parsing, proofs/recovery, Nostr/NIP-60/NWC), added or updated a regression test

## Verification
- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] `npm run build` run and `docs/` updated (if `src/` or `public/` changed)
