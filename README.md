# ookla-ariel-ride/.github

Account-wide GitHub community health files, universal issue label taxonomy, and reusable issue triage workflow.

## What's Included

- **`.github/ISSUE_TEMPLATE/` & `.github/pull_request_template.md`** — Inherited automatically by any public repo under `ookla-ariel-ride` that does not define its own templates.
- **`.github/workflows/triage-reusable.yml`** — Reusable workflow that keeps `triage: needed` on any open issue missing a `priority: *` or `effort: *` label and removes it once both are set.
- **`.github/workflows/issue-hygiene-reusable.yml` & `scripts/issue-hygiene.mjs`** — Layer 1 zero-cost deterministic GitHub Action: performs best-effort current-body cleanup of personal home-directory usernames (`/Users/<user>`, `/home/<user>`, `C:\Users\<user>`) on OWNER-authored issues/comments, auto-moderates high-confidence malware/ClickFix spam comments from untrusted accounts (deleting comments, falling back to GraphQL `minimizeComment(classifier: SPAM)` on 403/422, and auto-locking repeated spam raids with a redacted audit note), infers existing `area:*` labels from diagnostic blocks, and flags likely duplicate open issues. Note: editing a live issue/comment cleans the current rendered text only (GitHub's edit history retains prior revisions unless deleted manually); redact diagnostics client-side before posting whenever disclosure must be prevented. Pass the immutable 40-char commit SHA as `helper_ref`.
- **`.github/workflows/ai-triage-reusable.yml` & `scripts/ai-triage.mjs`** — Layer 2 zero-secret automated AI triage via **GitHub Models** (`models: read` + `${{ github.token }}`): inspects compact repo context read-only, redacts personal paths before inference and before posting, scores ICE deterministically, applies validated `type:*`, `area:*`, `priority:*`, `effort:*` labels, milestone, and owner/maintainer assignee, removes `triage: needed` once satisfied, and upserts an attributed `<!-- hm-gh-models-triage -->` comment (supports `/triage` re-runs; callers using `trigger_mode: command` must gate on maintainer `author_association` and pass `comment_id` so the script also verifies commenter authorization). Pass the immutable 40-char commit SHA as `helper_ref`.
- **`.github/workflows/triage-agentic-template.md`** — Layer 2 deep AI triage template for **GitHub Agentic Workflows (`github/gh-aw` + GitHub Copilot)**: inspects repo code read-only, scores ICE, rewrites auto-submitted bug stubs (preserving redacted originals in `<details>`), and explicitly attributes every automated triage comment to GitHub Actions / Copilot.
- **`labels.json`** — Universal label taxonomy (`type:`, `priority: P0..P3`, `effort: S..XL`, `status:`, `triage: needed`, `owner request`, `outcome:`).
- **`scripts/bootstrap-repo.ps1` / `scripts/bootstrap-repo.sh`** — One-command repo setup to sync universal labels, optional per-repo `area:*` labels, and the caller `.github/workflows/triage.yml`.

## Wire a Repository

PowerShell:

```powershell
pwsh -NoProfile -File .\scripts\bootstrap-repo.ps1 `
  -Repo ookla-ariel-ride/<repo> `
  -AreaLabels "cli,tui,core" `
  -WriteWorkflowTo ..\path\to\repo\.github\workflows\triage.yml
```

Bash:

```bash
bash ./scripts/bootstrap-repo.sh ookla-ariel-ride/<repo> \
  --write-workflow ../path/to/repo/.github/workflows/triage.yml \
  cli tui core
```
