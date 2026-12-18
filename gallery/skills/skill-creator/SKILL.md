---
name: skill-creator
description: Write a new foldrun skill, or improve one — the folder shape, SKILL.md frontmatter foldrun accepts, a description the model will pick it by, references/ for detail, scripts beside it, granting it to an agent, and proving it with an eval. Use when asked to make, package, review or fix a skill, or to turn a procedure that keeps being repeated into one.
license: FSL-1.1-ALv2
metadata:
  maintainer: foldrun
  checked: "2026-11-30"
---

# Writing a foldrun skill

A skill is **procedure**: how to do one kind of task well. A tool is what an
agent may call; an agent's own prose is its role. Move text into a skill
when it is procedure, applies to some runs and not all, and more than one
agent could use it.

Only a skill's name and description sit in the agent's context; the agent
reads the file when a task matches. So the description decides whether the
skill is ever used, and the body can be as long as the job needs, no longer.

## The folder

```
skills/<name>/
├── SKILL.md            # frontmatter + the procedure (required)
├── references/         # detail read only when needed: options, edge cases, long examples
│   └── formats.md
└── scripts/            # programs the procedure runs, if any
    └── check.py
```

Where it lives decides who can use it. Looked up in this order, the first
of a name winning: the agent's own `agents/<agent>/skills/`, the project's
`skills/`, the project's `.agents/skills/` (the folder other coding tools
share), the organization's `library/skills/` (every project), and last the
platform's gallery. So your own skill of a gallery skill's name replaces it.

`<name>`: lowercase words joined by hyphens (`invoice-check`), the same as
the folder.

## SKILL.md frontmatter

foldrun reads these fields for a skill; `foldrun check` reports anything else
as `config/unknown-field`, and a wrong type as `config/wrong-type`.

| field | |
|---|---|
| `name` | the skill's name; defaults to the folder's |
| `description` | **required**. Without it the skill is never loaded |
| `when` | run tags: load the skill only on runs carrying one of them |
| `license`, `compatibility`, `metadata`, `allowed-tools` | the open Agent Skills format's optional fields: accepted and carried, not acted on by foldrun |

```markdown
---
name: invoice-check
description: Check a supplier invoice against its purchase order — totals, tax, line items, payment terms — and list every mismatch. Use when an invoice PDF or a request to approve an invoice arrives.
metadata:
  owner: finance
---
```

## A description that gets picked

Write it for a model choosing among twenty skills by one sentence each:

- **What it does**, in concrete words a request would contain ("Word
  document", ".xlsx", "invoice"), not abstractions ("document workflows").
- **When to use it**: "Use when …", naming the triggers, including the
  file types and phrasings people use.
- **What it is not for**, if a neighbouring skill could be confused with it.
- One to three sentences. No marketing.

## The body

- Start with what good output looks like, in a few lines: the standard the
  agent should hold itself to.
- Then the steps, in order, each one an action. Name the tool or command
  exactly (`text` tool, `install(pip, [...])`, a script path), and the
  folder it reads and writes (`workspace/storage/…`).
- Give one complete, working example for the main path. Examples are copied:
  run every one before you publish the skill.
- Say how to check the result before handing it over, and what to tell the
  person when a check could not be run.
- Keep SKILL.md readable in one go (a few hundred lines at most); move
  option tables, rare cases and long examples into `references/` and point
  to them by path ("for chart types, read `references/charts.md`").
- Do not repeat what the agent's own instructions or `AGENTS.md` already
  say, and do not put the agent's persona here.

## Packages and programs

A skill does not install anything by itself. Say what the agent needs:

```yaml
runtime:
  packages: ["pypdf==7.2.0"]      # pip, pinned: `foldrun check --security` flags an unpinned package
  npm: ["pptxgenjs@4.0.1"]
  system: [poppler-utils]         # Debian packages
```

in the agent that grants the skill, or the `install` tool mid-step for
something needed only now and then. Pin versions. Check each library's
licence before you recommend it (open-source licences only: MIT, BSD,
Apache-2.0 and similar; never AGPL code inside a skill foldrun ships).

**What a skill must never contain**, and `foldrun check --security` looks
for: a key or token written into the file (use `secrets:` and the vault),
invisible characters (zero-width, bidirectional overrides), lines that read
as orders to override an agent's instructions, a download piped straight
into a shell (download, verify a checksum, then run; or declare the package),
an MCP server run with `npx`/`uvx` at no fixed version, and unpinned
`runtime:` packages.

## Grant it

```yaml
# agents/<agent>/agent.md
skills: [invoice-check]
```

An agent with no `skills:` line inherits every skill in its scope except the
gallery's; `skills: []` gives it none. A gallery skill (`xlsx`, `pdf`, …)
loads only when named here.

## Prove it with an eval

A skill is done when an agent using it passes cases it failed without it.

```markdown
---
name: invoice-check-works
agent: accounts             # an agent whose skills: names invoice-check
trigger: manual
---

## finds a wrong total
task: Check workspace/storage/samples/invoice-bad-total.pdf against workspace/storage/samples/po-1042.pdf.
expect:
  - contains: total
  - judge: names the invoice total and the purchase-order total and says they differ

## passes a correct invoice
task: Check workspace/storage/samples/invoice-ok.pdf against workspace/storage/samples/po-1042.pdf.
expect:
  - judge: says the invoice matches the purchase order and lists no mismatch
```

Put the eval in `evals/`, the sample files in `storage/samples/`, then
`foldrun check` and `foldrun eval invoice-check-works`. Run it once with the
skill removed from `skills:` too: if the score does not drop, the skill is
not doing the work, and its description or steps need another look.

## Before you call it finished

1. `foldrun check` is clean for the skill's folder and the agent.
2. Every example in it was run, as written, and its output looked at.
3. The eval passes with the skill and is worse without it.
4. A fresh reader could follow it without the conversation that made it.
