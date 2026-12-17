// Single source of truth for the archive flag thresholds (Bug 2 of the
// 2026-12-17 report): the digest's flag threshold and archivecontext's
// allFlagged floor MUST be the same number — the documented "one
// archivecontext(allFlagged:true) call when flagged" recipe could never
// satisfy a digest flag while they disagreed (500 vs 5,000).
//
// HIGH  — ≥ 5,000 tok: archive promptly (also the policy auto-archive floor).
// MEDIUM — ≥ 500 tok: archive when convenient; ALSO the allFlagged floor so
//          every digest-flagged id is picked up by the bulk call.
export const HIGH_PRIORITY_TOKENS = 5_000;
export const MEDIUM_PRIORITY_TOKENS = 500;

// Bug 7: consecutive digest flag-nudges allowed without a successful archive
// in between before the flag lines go quiet (the dashboard stays). Any
// successful archive resets the counter; a later nudge gets one more budget
// after NUDGE_MAX_CONSECUTIVE suppressions.
export const NUDGE_MAX_CONSECUTIVE = 3;
