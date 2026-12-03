# buno — project notes for agents

## Where the plan lives

The buno project plan (referred to as "PLAN.md" throughout the agenda notes) is
**not a file in this repo**. It is the note on **Agenda item 46** in the `buno`
workspace ("buno — Feasibility Analysis & Implementation Plan (Full PLAN.md)").

- Read it: `agenda --workspace buno item note 46 --raw --no-pager`
- Work items (phases, tasks) are other items in the same workspace:
  `agenda --workspace buno item list --status all --raw --no-pager`
- When a task says "record X in PLAN.md", update item 46's note instead. Notes are
  replaced, not appended: read the full note, merge the change, and write it back
  with `agenda --workspace buno item note 46 --file -` (stdin), then re-read to verify.
- Do not create a PLAN.md file in the repo.

## Bun assumption spike

`scripts/bun-spike/` holds one probe per §8.2 assumption (B1–B15). Run them with
`bun run spike` (or `bun scripts/bun-spike/run-all.ts --only b04`). Results land in
`scripts/bun-spike/results/<platform>-<arch>-bun<version>.json` and are summarized
in item 46 §8.2.
