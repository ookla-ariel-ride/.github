# ookla-ariel-ride/.github

Account-wide GitHub community health files, universal issue label taxonomy, and reusable issue triage workflow.

## What's Included

- **`.github/ISSUE_TEMPLATE/` & `.github/pull_request_template.md`** — Inherited automatically by any public repo under `ookla-ariel-ride` that does not define its own templates.
- **`.github/workflows/triage-reusable.yml`** — Reusable workflow that keeps `triage: needed` on any open issue missing a `priority: *` or `effort: *` label and removes it once both are set.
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
