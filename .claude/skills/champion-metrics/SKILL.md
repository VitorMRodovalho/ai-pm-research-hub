---
name: champion-metrics
description: Selects the "Champion of the night" for a recorded meeting from measured participation instead of recall or call order, and makes it a MANDATORY step of every meeting close (Reunião Geral and Liderança). Parses the timestamped transcript, applies an eliminatory gate plus a three-axis score, and reports whether the winning set survives a change of weights. Use at the close of every Geral or Liderança (the package to the orchestrator is incomplete without it), at each cycle cut, and whenever champions are about to be awarded, before calling champion_award.
---

# Champion selection from measured participation

## Why this exists

Champions were once awarded in the order the assistant happened to call the tool.
Measured afterwards, that order handed a slot to the candidate ranked **last of five**
on every axis and locked out the one ranked first, because the platform caps awards
per event. Recall is not a ranking. Measure first, award second.

## Mandatory close step (owner's request, 2026-12-01)

**Measured gap:** in cycle 4 only 4 of 24 Gerais and Lideranças got a champion. The skill
existed, but it fired only "when champions are about to be awarded", and nothing in the
close of a meeting made that moment happen. Three failure shapes, all silent:

- the close package said "champion is the GP's decision" with no proposal and no date, and
  the item sat in a "waiting for the GP" list until the cycle ended;
- `suggested_champion_ids` was recorded at close and nobody came back to award (two
  meetings, 30/07 and Liderança #13);
- a Liderança with no tribe blocks was closed "without champion" because the gate below
  found nobody, although three of the four criteria need no block.

The rule:

1. **Every close package carries a "Champion da noite" section.** Either 1 to 3
   proposals (member id, criteria slugs from `champion_criteria_catalog`, evidence with a
   timestamp or a quoted line of the minutes, a justification draft of 50+ characters), or
   "no champion" with the reason **the GP gave**. "Champion is the GP's decision" alone is
   not a section: it is the failure.
2. **Who decides:** the GP, per meeting. **Who writes:** the orchestrator, with
   `champion_award`, after that OK. A lane never awards, and suggesting is not awarding.
3. **When:** the proposal goes with the minutes, within 72 h of the meeting. An open
   decision is brought back at the next meeting of the same type, and **all** open ones
   before the cycle's ranking cut (the top 3 of the cycle reads these points).
4. **Cycle-cut audit:** before the cut, list every Geral and Liderança of the cycle with
   its count of active awards. Zero is a finding, not a state.

```sql
select e.date, e.type, e.id,
  (select count(*) from champions_awarded c
    where c.context_id = e.id and c.status = 'active') as champions,
  e.suggested_champion_ids
from events e
where e.type in ('geral','lideranca') and e.date between :cycle_start and :cycle_cut
order by e.date;
```

## Platform constraints (verify, do not recite)

The caps live in the body of `award_champion`. Re-read them before using this skill,
because a migration can move them:

```sql
SELECT prosrc FROM pg_proc WHERE proname = 'award_champion';
```

At the time this skill was written the RPC enforced a per-event cap by surface
(`general` / `tribe` / `deliverable`) plus a separate per-grantor cap per event, both
labelled anti-inflation. Two consequences:

- **A cap of N means the selection is a ranking problem, not a list problem.** Anyone
  beyond N is excluded, so who is in the last slot has to be defensible.
- `champions_awarded` has **no comments column**. The columns are `criteria_met`,
  `justification`, `points_awarded`, `status` and the revocation fields. The metric
  annotation therefore goes inside `justification`, as a bracketed block.

Suggestion is not award: `events.suggested_champion_ids` has **no cap**, so everyone who
presented can be confirmed there even when only N can be awarded.

## The gate

**Eliminatory: the candidate occupied an agenda slot with their own deliverable.**
The gate applies to `apresentou_resultados`. The other three criteria (`conduziu_pauta`,
`destravou_bloqueio`, `mediou_decisao`) need no slot: their evidence is a timestamped
moment where the person did it. A meeting without blocks is still evaluated on them.
Someone who only debated does not qualify, however much they spoke. This keeps the
recognition attached to work delivered, consistent with merit immutability.

## The three axes

All measured from the transcript, normalized 0-100 against the highest in the candidate
group, then weighted:

| axis | what it measures | default weight |
|---|---|---|
| **A** words spoken inside their own block | substance of the delivery | 40% |
| **B** distinct other people who spoke during their block | whether it moved the room | 35% |
| **C** words spoken outside their own block | help given to other tribes | 25% |

## What is deliberately NOT an axis

**Span (minutes between first and last utterance).** Whoever presents last in the agenda
has a structurally short span, so the axis would measure **agenda position**, not
contribution. Including it silently penalizes the closing presenter. If you add an axis,
ask first whether it measures the person or the schedule.

## Robustness is part of the output

A ranking that only holds at one weighting is an artifact of the weighting. The script
re-scores across every weight combination and reports how many produce the same top-N
**set**. Report that number alongside the ranking. If the set is unstable, say so and
bring the tie to the PM rather than resolving it silently.

## Procedure

1. Locate the timestamped transcript. For Google Meet it is the `Notes by Gemini` doc in
   the recording folder. Native Google docs read as **0 bytes through the rclone mount**;
   pull them with `rclone cat`.
2. Run `scripts/metrica_participacao.py <transcript.md>` to produce per-speaker counts.
   It parses `**Name:** text` turns under `### **HH:MM:SS**` headers.
3. Define the agenda-block windows from the agenda announced in the meeting (usually
   posted in the chat log), not from your reading of who seemed important.
4. Run `scripts/score_champions.py` for the ranking plus the robustness sweep.
5. Put the top-N, with the bracketed metric block in each `justification`, into the close
   package for the GP. The orchestrator awards them via `champion_award` after the GP's OK
   (only the orchestrator writes to the database, #2477). Put **everyone who passed the
   gate** into `suggested_champion_ids`, knowing that a suggestion awards nothing.
6. If a previous award has to be undone, use `champion_award action='revoke'` with the
   metric in the reason. Revocation works only inside the grantor window.

## Reporting rule

Name the axes and the weights whenever the ranking is shown. A score with no visible
formula is indistinguishable from an opinion, which is the failure this skill exists to
prevent.
