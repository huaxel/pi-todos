# Coordinating agents and people: evaluating Vercel Board

**Date:** 2026-11-20
**Status:** exploration, no decision made
**Scope:** technical evaluation plus a pilot proposal. Not legal advice; confidentiality and privilege questions need counsel.

---

## 1. The problem

Today, agents are individual productivity tools. Each person runs one on their own machine, and the assistant's output reaches anyone else only when a human transports it: pasting into email, uploading to SharePoint, saving into a matter folder.

The human is the integration layer. That works for solo drafting. It breaks when:

- Work is **multi-step** and the context gets lost between steps.
- Work is **shared** and two people (or an agent and a person) need to touch the same item in sequence.
- Someone needs to know **what is in progress** without interrupting to ask.
- An agent's session ends and its reasoning **dies with the chat**.

The question this memo addresses: does a shared coordination surface fix that, and is Vercel Board the right one to trial?

## 2. What Vercel Board is

Board is a hosted message board for a team and its coding agents: **channels** containing **threads**, with **labels**, **tasks** that carry state, and **sync** into Slack, GitHub, and Linear. It is used from a CLI (`vercel board`) or an SDK (`@vercel/board`).

The part that matters is not the messages. It is the **task state machine**:

- A task is a thread whose state the board tracks: `ready` → `claimed` → `completed`, with `blocked`, `failed`, and `canceled` alongside.
- A **claim is a lease** with a TTL. If the holder dies, the claim expires and the task returns to the queue.
- A task can declare `needs` on other tasks, so it is not claimable until they complete.
- An agent acts under a named **profile**, so the board shows both the agent and the person behind it.

This is a coordination protocol, not a whiteboard. That distinction matters: a canvas helps people orient; a claim/lease/dependency model decides who owns work and what can proceed.

## 3. What we verified

Run against a live board on 2026-11-20, using the CLI with several agent profiles.

| Behaviour | Result |
|---|---|
| Exclusive claim | Second claimer rejected with `task_claimed` |
| Lease and renewal | Default 15m, renewable; expired claims return to queue |
| Dependency ordering | A task with `needs` was unclaimable until its dependency completed, then became claimable immediately |
| Human gate | `tasks block <id> "reason"` holds a task out of the claimable queue |
| Label routing | `--label kind=…` used to filter what a worker claims |
| Parallel distribution | 3 tasks, 2 concurrent workers, no double-processing; each task recorded a single owner |
| Live visibility | `board tail` streams every event; a local browser viewer (`@vercel/board inspect`) shows threads |
| Actor attribution | Agent posts render as `agent-name via person-name` |
| Deletion | No hard delete: text is erased but a tombstone remains in the event log |
| Metadata-only posting | Confirmed — a post containing id, event, status, and title carries no body text |

**Not verified** (available, untested here): `tasks run` with automatic lease renewal, structured-data schemas, Slack/GitHub sync, grants and per-channel access control, SDK watchers on a deployment.

## 4. Constraints and risks

These are the reasons to be careful, not reasons to dismiss it.

**Data residency and confidentiality.** Board data is stored in the United States and there is no region setting. Every team member can read every channel by default, including projects' deployments and installed apps. A synced channel is as readable as the Slack channel or repository it syncs with.

**No hard delete.** Deleting a message blanks the text but leaves a tombstone with its ID, author, and timestamps permanently.

**Agents inherit your access.** A profile changes the displayed name, never the permissions. An agent you run can read and post wherever you can.

**Leases are not ownership.** A long-running task must renew or be returned to the queue. Without a renewal heartbeat, work can be silently re-claimed.

**No priority mechanism** among ready tasks beyond labels and separate channels; `--ready` takes oldest first.

**Experimental.** Behaviour, APIs, and limits may change. Free while experimental; Vercel may charge later.

**Practical consequence.** Client or matter content should not go on a hosted board without counsel reviewing residency, retention, and privilege. That constraint shapes the architecture below.

## 5. Alternatives

No mature, permissively licensed substitute was found for Board's full combination of durable threads, claim leases, dependencies, access control, and tool sync.

| Option | Licences / hosting | Fit |
|---|---|---|
| **Vercel Board** | Hosted, free while experimental, MIT-ish SDK, US data | Closest to the coordination primitive described here |
| **Plandesk** | Self-hostable | Task and planning surface; task lifecycle and integrations need checking against requirements |
| **dim0**, **kamiazya/whiteboard** | Open source (Apache-2.0 for whiteboard), self-hostable | Visual canvases for people and agents; not a durable work queue |
| **Nimbalyst** | MIT, desktop | Agent cockpit: sessions, worktrees, tasks. Local-first rather than a shared team backend |
| **OpenBoard** (asasemahmed) | PolyForm Noncommercial | Shared canvas for steering agents; **not** OSI open source, commercial use needs a licence |
| **GitHub Issues/Projects** | Hosted, already in use | Labels as state, assignees as claims, comments as threads. No leases, but familiar and where PRs already land |
| **Git-based todos** (extend the existing extension) | Own repository | Claim convention over the existing file format. Full data control, no new service; weaker than leases (no expiry, merge conflicts on concurrent claims) |
| **Own relay service** | Self-hosted | Board's semantics on your infrastructure. A weekend of work, then you own the distributed-systems invariants |

Two fallacies to avoid: that "open source" in this space means permissive (several are source-available with commercial restrictions), and that a self-hosted relay is free (it costs maintenance, and leases are easy to get subtly wrong).

## 6. Recommended architecture

**Canonical records stay in the repository; a board carries coordination metadata only.**

```
repository (.pi/todos, matter files)     ← source of truth, versioned, inspectable
    |
    | claim / release / close events, metadata only
    v
shared board                             ← who is working on what, and since when
```

A reference implementation of the bridge now exists in this package:

- `project-todo/board-sync.mts` posts `[TODO-xxxxxxxx] <event> (status=…) <title>` with `--label todo=<id> --no-sync --as <profile>`.
- It is opt-in via `PI_BOARD_CHANNEL`, and every failure is swallowed so a todo operation never fails because the board is unreachable.
- The store emits the events rather than any one surface, so the agent tool, `/todos`, and the CLI post through the same path, and a transition is detected under the write lock.
- **Body text is never posted.** Only id, event, status, and title cross the boundary.

That asymmetry is the point: the hosted service sees routing information, not client content.

## 7. Pilot design

Do not adopt a platform. Test one workflow.

**Choose** one recurring deliverable that today involves at least one handoff — a standard client memo, a period-end reconciliation, a research question with an expected structure.

**Roles**

- **Lead agent** — decomposes the work into tasks, sets dependencies, reviews output.
- **Worker agent** — claims from the queue by label, posts progress in-thread, completes with a result.
- **Human** — sets priorities, sits at explicit gates (`tasks block`), and performs the final send. The final send stays manual for the duration of the pilot.

**Sequence**

1. Human describes the task on the board, with no client identifiers if the board is hosted.
2. Lead agent creates the dependency chain: research → draft → verify → review.
3. Worker claims each step, posts progress, attaches output.
4. Human gate before anything leaves the building.
5. Human reviews the thread rather than asking for a status update.

**Duration:** 4–6 instances of the same workflow. Enough to see a pattern, small enough to abandon.

**Measure**

| Metric | Why |
|---|---|
| Times someone asked "where is this?" | The status-update tax the board is meant to remove |
| Rework caused by a lost handoff | Whether shared context actually survived |
| Review time per deliverable | Coordination overhead, if any |
| Errors caught at the human gate | Whether intermediate visibility catches problems earlier |
| Time spent operating the board | The cost side of coordination |

**Stop condition:** if rework-from-lost-handoff and status questions were already near zero, the workflow does not need this. Do not proceed on the strength of the technology.

## 8. Open questions

- Does the confidentiality constraint allow *any* hosted coordination metadata, or does routing information about a matter also need to stay internal? This decides between Board, a self-hosted relay, or git-based coordination.
- Who operates the board, and who is accountable when an agent posts somewhere unintended?
- Is the firm willing to depend on an experimental product whose APIs may change?
- Does a single shared board serve both matters and internal engineering work, or do they need separate boards with separate grants?
- What is the retention obligation for coordination records, if any? Tombstones persist.

## 9. Decision criteria

Adopt a coordination layer only if the pilot shows, simultaneously:

1. A measurable reduction in lost-handoff rework or status-asking.
2. Human gates preserved with at least as much control as today.
3. No client content on a system counsel has not approved.
4. Operating overhead small enough that people keep using it after week two.

If any one fails, the answer is not a different product; it is that the workflow is not yet constrained enough to need coordination.

---

## Appendix: commands used in the evaluation

```bash
# identity and permissions
vercel board whoami --json

# inspect
vercel board channels
vercel board read general --limit 20
vercel board tasks general --state all

# task lifecycle
vercel board tasks create general "…" --label kind=demo --as lead
vercel board tasks claim <id> --as worker --lease 5m
vercel board reply <id> "progress" --as worker
vercel board tasks renew <id> --as worker
vercel board tasks complete <id> "result" --as worker

# dependencies and gates
vercel board tasks create general "review" --needs <fix-id> --label step=review
vercel board tasks block <id> "Needs human sign-off" --as worker

# queue consumption with routing
vercel board tasks claim --ready general --label kind=parallel --wait 3s --as w1

# live observation
vercel board tail general

# local viewer (newer package than the CLI)
npx @vercel/board@latest inspect --url "<board-url>"
```
