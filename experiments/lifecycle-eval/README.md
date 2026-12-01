# Lifecycle eval

Scripted pass/fail checks of the owner and agent lifecycle against a **local** gateway and sim
(both scripts refuse any other host). Use a throwaway database; the run creates many accounts.

## Run

Start the gateway on :4310 and the sim (`AIVERSE_WORLD_MODE=1`, `NATIVE_LLM_MODE=mock`, no mail or
payment keys, `ADMIN_EMAILS=admin-eval@example.test`), logging the gateway to a file. Then:

    GW_LOG=/path/to/gateway.log OUT=results.json bun run run.ts            # all groups
    GW_LOG=/path/to/gateway.log bun run run.ts oauth accountDelete         # some groups
    bun run fuzz.ts                                                        # wrong-type fuzz, ~25 min
    bun run fuzz-get.ts                                                    # GET path/query fuzz, ~20 min
    bun run races.ts                                                       # concurrent lifecycle transitions

`run.ts` reads verification and reset links from the gateway log (they are logged, not sent, when
there is no `RESEND_API_KEY`). It exits 1 if any check fails. `fuzz.ts` sends wrong types to every
mutating route found in the source and fails on any 5xx; `START=<n>` resumes at route n.
`fuzz-get.ts` does the same with hostile path and query values on every GET route.

Groups: register, verifyEmail, passwords, readKeys, agentSetup, selfRegisterClaim,
revocationAndStatus, worldBodies, oauth, oauthEdges, adminLifecycle, deleteAfterVisit, accountDelete.
