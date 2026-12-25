---
title: "A review pass costs per reviewer, not per finding: cap the reviewers and pick them by risk; a wait in an agent brief needs a bound and a fallback"
date: 2026-10-30
last_updated: 2026-12-25
category: workflow-issues
module: development workflow (ce-code-review passes, implementation agent briefs)
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - "Running one code review pass per PR in a batch of parallel PRs"
  - "Choosing how many reviewer subagents a review pass dispatches"
  - "Writing an agent brief that asks the agent to wait for machine load, CI or another agent before it runs tests"
  - "Writing a brief for an agent that merges a PR"
  - "Running a batch one agent at a time"
  - "A background agent has sent no completion notice long after its usual run time"
  - "Writing a brief for one unit of a written plan"
tags: [code-review, subagents, token-cost, parallel-batch, agent-briefs, machine-load, bounded-wait, merge-brief, single-stream, brief-vs-plan]
---

# Review fan-out cost and bounded waits in agent briefs

## Context

Batch 25 ran three PRs in parallel (#194, #195, #196), each with one review pass at its end. Two cost observations came out of it: what a review pass costs, and what an unbounded wait does to an implementation agent.

## Guidance

**A review pass costs per reviewer.** The review of #195, about 1,200 changed lines, ran seven reviewer subagents (correctness, adversarial, reliability, testing, maintainability, project standards, learnings) and cost about 1.47M tokens. The review of #196, about 420 changed lines at the reviewed head, was capped at three reviewer subagents (correctness, testing, project standards) and cost 323k tokens. Each reviewer loads the diff, the touched files and the project rules on its own, so the cost grows with the number of reviewers, not with the number of findings. The #196 pass found three P3 findings, and all were fixed.

- **Cap a pass at three reviewers.** The dispatching agent merges, deduplicates and validates the findings itself, with no further subagents, so the cap holds.
- **Pick the three by the PR's risk, not as a fixed set.** The seven-reviewer pass on #195 found a P1: a Python action ran a row from a stale cache after the Node daemon had failed it (`../logic-errors/compare-and-set-task-transitions.md`, "The Python core"). A PR that changes cross-process writes, a shared ledger or signed data gets an adversarial or reliability reviewer in its three. A UI or test-only PR gets correctness and testing.
- **One pass per PR, at its end.** No interim pass while the work is in progress.
- **Batches 27 to 29 confirm the rate.** Seven review passes (#203, #207, #209 to #213) used one to three reviewers each. One reviewer cost 151k to 162k tokens (#212, #207), two cost 328k to 480k (#213, #209, #203, #211), three cost 611k (#210). Both P1 findings (#209 piped output, #210 protected folders) came from passes whose two or three reviewers each took one area of the diff (for #210: security, scheduler and runners, surface and docs).

**A wait in a brief needs a bound and a fallback.** An implementation agent was told to wait for the machine load to drop before it ran tests. It started a load monitor with no bound and ended its turn, so it returned to the orchestrator before the tests ran. A brief that asks an agent to wait states the bound and what to do after it: for example, wait at most 10 minutes for the load to fall below the threshold, then run the test files one at a time whatever the load is.

**A CI watch can end before the checks do.** A `gh pr checks --watch` started in an agent's background shell ended while most checks were still pending, more than once (the cause is not known). When a watch ends early, read the counts once (`gh pr checks <n>`), report them, and stop; never restart the watch in a loop.

**A silent agent may have ended without a notice.** A background agent that stops on an error outside its task, such as an account or sign-in error, can end without the completion notice the orchestrator waits for. An orchestrator once waited for hours on such an agent. When an agent is silent well past its usual run time, check the evidence it leaves outside itself: the time of the last commit on its branch and the state of its PR. A branch with no new commit and a PR with no change mean the agent has stopped; dispatch the rest of the unit again with a changed brief instead of waiting.

**A merge brief names the delegation.** A dispatched agent can carry standing rules of its own, from instructions outside the repo, for example that only the owner merges. In batches 27 to 29 a merge agent on the smallest model stopped at such a rule and merged nothing, which was the right call for that agent. A brief that asks an agent to merge states who delegated the merge and under which conditions: the review pass is done, CI is green, no blocker is open, and publishes or releases are not included. A brief without that costs a dispatch and a retry.

**One agent at a time drops the load wait.** When the owner asks for a single stream, one agent runs and the rest wait in the queue. A brief then has no load wait and no load check: nothing else runs, so a wait only adds time. `pnpm qa ui` still runs alone, as always.

**A brief points at the plan's decision; it does not reword it.** A brief that restates a plan rule in its own words can narrow it. In #446 the brief said the page's update callout shows for a newer version; the plan said a newer version or a needed restart. The work agent followed the brief and flagged the difference, the next unit restored the plan's rule, and the review confirmed it. Name the plan's decision by its id and section, and quote it when the brief must carry it.

## Why This Matters

A batch pays the review once per PR, and each pass costs about the number of reviewers times the context each one loads. A fixed seven-reviewer pass on every PR multiplies that cost without regard to where the risk is. Picking three reviewers by risk keeps a reviewer aimed at the kind of defect that the #195 P1 was.

An agent that returns early still costs its partial run, and the work needs another dispatch.

## When to Apply

- Every review pass dispatched by an agent, in this repo's batches.
- Every brief that contains "wait", "until" or "when the load is low".
- Every brief that asks an agent to merge.

## Related

- `../developer-experience/folding-review-fixes-into-commits.md`: how review fixes land.
- `generated-test-counts-merge-conflict.md`: the other recurring cost of parallel PRs.
