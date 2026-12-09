#!/usr/bin/env node
/**
 * Layer 1: Zero-cost deterministic GitHub Actions issue hygiene & path redaction.
 *
 * Runs on `issues: [opened, edited]` and `issue_comment: [created, edited]`:
 * 1. Redacts personal OS home-directory usernames (Windows `C:\Users\<name>` / `C:/Users/<name>`,
 *    WSL `/mnt/<drive>/Users/<name>`, macOS `/Users/<name>`, Linux `/home/<name>`) in
 *    OWNER-authored issue bodies & comments without corrupting URLs, Markdown backticks,
 *    or shared system directories, and re-fetches latest revision before PATCHing.
 * 2. Parses structured diagnostic metadata (`darwin`, `win32`, `WSL`, command context)
 *    and applies matching existing `area:*` labels (plus `type: bug` & native `Bug` type
 *    on auto-submitted `Bug:` / `Bug report (` stubs).
 * 3. Checks recent open issues for likely duplicates and posts at most one concise,
 *    clearly attributed GitHub Actions hygiene note (referencing `#<number>` only — never
 *    republishing untrusted issue titles).
 *
 * Zero external dependencies, zero API keys, zero shell interpolation.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GITHUB_API_BASE = 'https://api.github.com';
export const HYGIENE_MARKER = '<!-- hm-gh-actions-hygiene -->';

const IGNORED_WIN_USERS = new Set(['public', 'default', 'default user', 'all users', '<user>', 'user', '~']);
const IGNORED_POSIX_USERS = new Set(['shared', '<user>', 'user', '~']);

/**
 * Find HTTP(S) URL spans while preserving IPv6 bracketed hosts (e.g. `http://[::1]/...`)
 * and balanced parentheses inside URLs (e.g. Wikipedia links).
 * @param {string} text
 * @returns {Array<{ start: number, end: number }>}
 */
function findUrlSpans(text) {
  const spans = [];
  const startRe = /https?:\/\//gi;
  let match;
  while ((match = startRe.exec(text)) !== null) {
    const start = match.index;
    const wrappedInSingleQuote = start > 0 && text[start - 1] === "'";
    let i = start + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (/[\s"`<>]/.test(ch) || (ch === "'" && wrappedInSingleQuote)) break;
      if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']') {
        if (bracketDepth > 0) {
          bracketDepth -= 1;
        } else {
          break;
        }
      } else if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth > 0) {
          parenDepth -= 1;
        } else {
          break;
        }
      }
      i += 1;
    }
    if (i > start + match[0].length) {
      spans.push({ start, end: i });
      startRe.lastIndex = i;
    }
  }
  return spans;
}

function redactWindowsOrWslPrefix(segment, isWsl, placeholder) {
  const re = isWsl
    ? /(^|[\s"'`([{:;,=*_]|file:\/\/)(\/mnt\/[a-z]\/Users\/)/gi
    : /(^|[\s"'`([{:;,=*_]|file:\/\/\/?|\\\\\?\\)([A-Za-z]:[\\/]+Users[\\/]+)/gi;

  let out = '';
  let lastIdx = 0;
  let match;

  while ((match = re.exec(segment)) !== null) {
    const lead = match[1];
    const prefix = match[2];
    const userStart = match.index + lead.length + prefix.length;
    const rest = segment.slice(userStart);

    let userToken = '';
    // Only single/double quotes delimit spaced paths; Markdown backticks delimit inline commands/code spans.
    const openingQuote = lead === '"' || lead === "'" ? lead : '';
    const usesBackslash = !isWsl && prefix.includes('\\');

    if (openingQuote) {
      // Quoted path: if a path separator follows before the closing quote (e.g. `"C:\Users\Alex & Sam\logs"`),
      // redact the entire profile component up to that separator (preserving valid `&` in Windows names).
      // If NO separator follows before the closing quote, allow at most 2 words if the quote closes
      // right after a short profile name (e.g. `"C:/Users/Jane Smith"`), otherwise fall back to single token
      // so quoted error sentences like `"C:/Users/alice does not exist"` preserve trailing diagnostic text!
      const closeIdx = rest.search(new RegExp(`[\r\n${openingQuote}]`));
      const insideQuote = closeIdx === -1 ? rest : rest.slice(0, closeIdx);
      const sepIdx = insideQuote.search(/[\\/]/);
      if (sepIdx !== -1) {
        userToken = insideQuote.slice(0, sepIdx);
      } else {
        const shortName = /^([\p{L}\p{N}._'~+-]+(?: [\p{L}\p{N}._'~+-]+)?)$/u.exec(insideQuote);
        if (shortName && !/\s+(?:is|was|does|did|not|no|cannot|failed|missing|error|exists?)\b/i.test(insideQuote)) {
          userToken = shortName[1];
        } else {
          const single = /^([^\s\\/\r\n"'`<>,;:\])&|$*]+)/.exec(insideQuote);
          userToken = single ? single[1] : '';
        }
      }
    } else if (usesBackslash) {
      // Unquoted backslash Windows path: allow spaced profile ONLY when immediately followed by `\`
      // (backslashes do not appear in normal prose), stopping before shell operators
      const sepMatch = /^([\p{L}\p{N}._'~+-]+(?: [\p{L}\p{N}._'~+-]+){0,3})(?=\\)/u.exec(rest);
      if (sepMatch) {
        userToken = sepMatch[1];
      } else {
        const single = /^([^\s\\/\r\n"'`<>,;:\])&|$*]+)/.exec(rest);
        userToken = single ? single[1] : '';
      }
    } else {
      // Unquoted forward-slash Windows/WSL path: exempt exact `All Users`/`Default User` only at
      // separator/end boundary (not `Default User Smith`), otherwise match single token conservatively
      // so prose like `Expected C:/Users/amy but src/file failed.` is never eaten.
      const exemptExact = /^(All Users|Default User)(?=\/|["'`),;:\]*_]|$)/i.exec(rest);
      if (exemptExact) {
        userToken = exemptExact[1];
      } else {
        const single = /^([^\s\\/\r\n"`<>,;:\])&|$*]+)/.exec(rest);
        userToken = single ? single[1] : '';
      }
    }

    if (!userToken) continue;

    const userEnd = userStart + userToken.length;
    out += segment.slice(lastIdx, userStart);
    if (IGNORED_WIN_USERS.has(userToken.trim().toLowerCase())) {
      out += userToken;
    } else {
      out += placeholder;
    }
    lastIdx = userEnd;
    re.lastIndex = userEnd;
  }

  out += segment.slice(lastIdx);
  return out;
}

function redactPosixPrefix(segment, rootDir, placeholder) {
  const re =
    rootDir === 'Users'
      ? /(^|[\s"'`([{:;,=*_]|file:\/\/)(?<![A-Za-z]:)(\/Users\/)/g
      : /(^|[\s"'`([{:;,=*_]|file:\/\/)(\/home\/)/g;

  let out = '';
  let lastIdx = 0;
  let match;

  while ((match = re.exec(segment)) !== null) {
    const lead = match[1];
    const prefix = match[2];
    const userStart = match.index + lead.length + prefix.length;
    const rest = segment.slice(userStart);
    const openingQuote = lead === '"' || lead === "'" ? lead : '';

    let userToken = '';
    if (openingQuote) {
      const closeIdx = rest.search(new RegExp(`[\r\n${openingQuote}]`));
      const insideQuote = closeIdx === -1 ? rest : rest.slice(0, closeIdx);
      const sepIdx = insideQuote.search(/[\\/]/);
      if (sepIdx !== -1) {
        userToken = insideQuote.slice(0, sepIdx);
      } else {
        // Quoted path with no trailing separator: preserve trailing sentence text like
        // `Error: "/home/alice does not exist"` by matching only the first token.
        const single = /^([^\s\\/\r\n"'`<>,;:\])&|$*]+)/.exec(insideQuote);
        userToken = single ? single[1] : '';
      }
    } else {
      // Allow apostrophes inside POSIX usernames like `/home/o'brien/app` when unquoted,
      // and stop before Markdown `*` emphasis delimiters (e.g. `**/Users/alice/app**`).
      const single = /^([^\s\\/\r\n"`<>,;:\])&|$*]+)/.exec(rest);
      userToken = single ? single[1] : '';
    }

    if (!userToken) continue;

    const userEnd = userStart + userToken.length;
    out += segment.slice(lastIdx, userStart);
    if (IGNORED_POSIX_USERS.has(userToken.trim().toLowerCase())) {
      out += userToken;
    } else {
      out += placeholder;
    }
    lastIdx = userEnd;
    re.lastIndex = userEnd;
  }

  out += segment.slice(lastIdx);
  return out;
}

function redactNonUrlSegment(segment, placeholder) {
  let out = segment;

  // 1. Windows `C:\Users\...` & `C:/Users/...` (single-pass so exempt dirs are never re-matched)
  out = redactWindowsOrWslPrefix(out, false, placeholder);

  // 2. WSL Windows mount `/mnt/<drive>/Users/...` (BEFORE macOS `/Users/`)
  out = redactWindowsOrWslPrefix(out, true, placeholder);

  // 3. macOS: `/Users/<username>` at filesystem path boundary or `file://` URL (never inside `C:/Users/...`)
  out = redactPosixPrefix(out, 'Users', placeholder);

  // 4. Linux / WSL: `/home/<username>` at filesystem path boundary or `file://` URL
  out = redactPosixPrefix(out, 'home', placeholder);

  return out;
}

/**
 * Redact personal OS home-directory usernames while preserving URLs,
 * Markdown backticks, placeholders, and well-known shared directories.
 * @param {string} text
 * @param {{ placeholder?: string }} [options]
 * @returns {{ text: string, changed: boolean }}
 */
export function redactPersonalPaths(text, options = {}) {
  if (typeof text !== 'string' || !text) return { text: text || '', changed: false };
  const placeholder = typeof options.placeholder === 'string' && options.placeholder ? options.placeholder : '<user>';
  // Split around HTTP(S) URLs so `/home/...` or `/Users/...` inside URLs are never altered
  let out = '';
  let lastIdx = 0;
  for (const span of findUrlSpans(text)) {
    if (span.start > lastIdx) {
      out += redactNonUrlSegment(text.slice(lastIdx, span.start), placeholder);
    }
    out += text.slice(span.start, span.end);
    lastIdx = span.end;
  }
  if (lastIdx < text.length) {
    out += redactNonUrlSegment(text.slice(lastIdx), placeholder);
  }
  return { text: out, changed: out !== text };
}

/**
 * Detect whether an issue looks like an auto-submitted diagnostic bug report stub.
 */
export function isAutoSubmittedBugReport(title, body) {
  const t = String(title || '').trim();
  const b = String(body || '');
  if (/^Bug report\s*\(/i.test(t)) return true;
  if (/^Bug:\s+.+\((?:succeeded|failed|cancelled)/i.test(t)) return true;
  if (/###\s*Diagnostic Snapshot\b/i.test(b) && /\*\*Environment GUID:\*\*/i.test(b)) return true;
  return false;
}

/**
 * Deterministically infer existing repo `area:*` labels from structured diagnostic metadata
 * and high-confidence error signals.
 * @param {{ title?: string, body?: string, commentsText?: string, repoLabels?: string[] }} params
 * @returns {string[]}
 */
export function inferAreaLabelsFromDiagnostics({ title = '', body = '', commentsText = '', repoLabels = [] }) {
  const available = new Set(repoLabels || []);
  const combined = `${title}\n${body}\n${commentsText}`;
  const out = [];
  const addIfPresent = (lbl) => {
    if (available.has(lbl) && !out.includes(lbl)) out.push(lbl);
  };

  if (/\*\*OS \/ Platform:\*\*\s*darwin\b|\bmacOS\b/i.test(combined)) addIfPresent('area: macos');
  if (/\*\*OS \/ Platform:\*\*\s*win32\b|\bWindows\s+\d/i.test(combined)) addIfPresent('area: windows');
  if (/Running inside WSL|\bWSL2?\b.*\bUbuntu\b/i.test(combined)) addIfPresent('area: wsl');

  if (
    /\b(?:npm install-scripts|allowScripts|EEXIST|winget|brew install|install\.sh|install\.ps1|hm install|hm self-update)\b/i.test(
      combined
    )
  ) {
    addIfPresent('area: installer');
  }
  if (
    /\b(?:hm remote|hm doctor|hm discover|hm bug-report)\b|(?:^|[\s`'"])(?:--json|--ascii|--no-input)(?=$|[\s`'",.;:)\]])/i.test(
      combined
    )
  ) {
    addIfPresent('area: cli');
  }
  if (/\b(?:TUI|Bug Report Preview|Update Log|Inspector|Preferences modal|Command Palette)\b/i.test(combined)) {
    addIfPresent('area: tui');
  }
  if (/\b(?:MCP|LSP|SKILL\.md|AGENTS\.md|CLAUDE\.md|hooks)\b/.test(combined)) {
    addIfPresent('area: ecosystem');
  }
  return out;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'into', 'your', 'not',
  'are', 'was', 'have', 'has', 'been', 'bug', 'fix', 'feat', 'chore', 'issue', 'report',
  'error', 'failed', 'succeeded', 'exit', 'code', 'running', 'using', 'under', 'only',
]);

function extractKeywords(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(' ')
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  return new Set(words);
}

/**
 * Find high-overlap open issues that may be duplicates (deterministic token overlap).
 */
export function findLikelyDuplicateIssues({ issueNumber, title, body, openIssues = [] }) {
  const srcTokens = extractKeywords(`${title}\n${String(body || '').slice(0, 1200)}`);
  if (srcTokens.size === 0) return [];
  const matches = [];
  for (const cand of openIssues || []) {
    if (!cand || cand.pull_request || Number(cand.number) === Number(issueNumber)) continue;
    const candTokens = extractKeywords(cand.title);
    if (candTokens.size === 0) continue;
    let shared = 0;
    for (const tok of candTokens) {
      if (srcTokens.has(tok)) shared++;
    }
    const overlap = shared / Math.max(1, candTokens.size);
    if (shared >= 3 && overlap >= 0.5) {
      matches.push({ number: cand.number, score: overlap });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 3);
}

/**
 * Parse and validate an optional `COMMENT_ID` env var strictly.
 * Returns `null` when omitted/empty; throws when malformed/non-positive.
 */
export function parseOptionalCommentId(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (!/^[1-9]\d{0,15}$/.test(trimmed)) {
    throw new Error(`Invalid COMMENT_ID: "${trimmed}"`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid COMMENT_ID: "${trimmed}"`);
  }
  return n;
}

/**
 * Returns true only when a comment was authored by `github-actions[bot]` and begins with `HYGIENE_MARKER`.
 */
export function isAuthenticBotHygieneComment(comment) {
  if (!comment || typeof comment !== 'object') return false;
  const login = String(comment.user?.login || '').toLowerCase();
  if (login !== 'github-actions[bot]') return false;
  return String(comment.body || '').trimStart().startsWith(HYGIENE_MARKER);
}

async function ghFetchWithHeaders(token, apiPathOrUrl, opts = {}) {
  const url = apiPathOrUrl.startsWith('https://') ? apiPathOrUrl : `${GITHUB_API_BASE}${apiPathOrUrl}`;
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`GitHub API ${opts.method || 'GET'} ${url} failed (${res.status}): ${errText.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return { data: null, nextUrl: null };
  const link = res.headers.get('link') || '';
  const nextMatch = /<([^>]+)>;\s*rel="next"/.exec(link);
  const nextUrl = nextMatch && nextMatch[1].startsWith(`${GITHUB_API_BASE}/`) ? nextMatch[1] : null;
  return { data: await res.json(), nextUrl };
}

async function ghFetch(token, apiPath, opts = {}) {
  const { data } = await ghFetchWithHeaders(token, apiPath, opts);
  return data;
}

async function ghFetchPaginated(token, apiPath, maxPages = 50) {
  const items = [];
  let next = apiPath;
  for (let page = 0; page < maxPages && next; page++) {
    const { data, nextUrl } = await ghFetchWithHeaders(token, next);
    if (Array.isArray(data)) items.push(...data);
    next = nextUrl;
  }
  return { items, truncated: Boolean(next) };
}

/**
 * Redact an OWNER-authored resource only if it actually contains personal paths and its body
 * has not changed since our initial read (comparing body text rather than issue-wide `updated_at`
 * so metadata-only label updates never falsely defer redaction). Note: GitHub's issue/comment
 * PATCH API does not offer conditional ETag writes; this re-check minimizes race windows and
 * defers to the newer `edited` webhook run whenever a body edit lands mid-run.
 */
const GITHUB_MAX_BODY_CHARS = 65536;

async function redactResourceIfNeeded(token, apiPath, initialBody) {
  const precheck = redactPersonalPaths(String(initialBody || ''));
  if (!precheck.changed) {
    return { changed: false, body: String(initialBody || ''), deferred: false, deleted: false };
  }
  let currentExpected = String(initialBody || '');
  for (let attempt = 0; attempt < 2; attempt++) {
    let fresh;
    try {
      fresh = await ghFetch(token, apiPath);
    } catch (err) {
      if (err?.status === 404) {
        console.log(`[issue-hygiene] Resource ${apiPath} was deleted (404) during reconciliation; skipping.`);
        return { changed: false, body: '', deferred: false, deleted: true };
      }
      throw err;
    }
    if (!fresh || fresh.author_association !== 'OWNER') {
      return { changed: false, body: String(fresh?.body || ''), deferred: false, deleted: false };
    }
    const latestBody = String(fresh.body || '');
    if (latestBody !== currentExpected) {
      if (attempt === 0) {
        // Bounded single retry against fresh revision (also handles GITHUB_TOKEN edits that do not trigger a new webhook)
        currentExpected = latestBody;
        continue;
      }
      console.log(`[issue-hygiene] Resource ${apiPath} body changed twice mid-run; deferring redaction.`);
      return { changed: false, body: latestBody, deferred: true, deleted: false };
    }
    let red = redactPersonalPaths(latestBody);
    if (!red.changed) {
      return { changed: false, body: latestBody, deferred: false, deleted: false };
    }
    // If `<user>` expansion would push a near-limit body past GitHub's 65,536-char limit,
    // fall back to idempotent 1-char placeholder `~` (in IGNORED_* sets, never expands length).
    if (red.text.length > GITHUB_MAX_BODY_CHARS) {
      red = redactPersonalPaths(latestBody, { placeholder: '~' });
    }
    if (!red.changed || red.text === latestBody) {
      return { changed: false, body: latestBody, deferred: false, deleted: false };
    }
    try {
      await ghFetch(token, apiPath, { method: 'PATCH', body: { body: red.text } });
    } catch (err) {
      if (err?.status === 404) {
        console.log(`[issue-hygiene] Resource ${apiPath} was deleted (404) before PATCH; skipping.`);
        return { changed: false, body: '', deferred: false, deleted: true };
      }
      throw err;
    }
    return { changed: true, body: red.text, deferred: false, deleted: false };
  }
  return { changed: false, body: currentExpected, deferred: true, deleted: false };
}

export async function runCli() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const repo = process.env.REPO || process.env.GITHUB_REPOSITORY || '';
  const issueNumber = Number(process.env.ISSUE_NUMBER || '0');
  const commentId = parseOptionalCommentId(process.env.COMMENT_ID);

  if (!token || !repo || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new Error('Missing required env vars: GITHUB_TOKEN, REPO, ISSUE_NUMBER');
  }

  const [owner] = repo.split('/');
  const issuePath = `/repos/${repo}/issues/${issueNumber}`;
  const issue = await ghFetch(token, issuePath);
  if (issue.pull_request) {
    console.log(`[issue-hygiene] Skipping PR #${issueNumber}.`);
    return;
  }

  // 1. Deterministic home-path redaction on OWNER-authored issue body & comments (runs even on closed issues!)
  let redactedAny = false;
  let body = String(issue.body || '');
  if (issue.author_association === 'OWNER') {
    const redBody = await redactResourceIfNeeded(token, issuePath, body);
    body = redBody.body;
    if (redBody.changed) {
      redactedAny = true;
      console.log(`[issue-hygiene] Redacted personal home paths in #${issueNumber} body.`);
    }
  }

  const ownerCommentsText = [];
  let validatedTriggerCommentId = null;
  if (commentId !== null) {
    const commentPath = `/repos/${repo}/issues/comments/${commentId}`;
    let cObj = null;
    try {
      cObj = await ghFetch(token, commentPath);
    } catch (err) {
      if (err?.status === 404) {
        console.log(`[issue-hygiene] Trigger comment ${commentId} was deleted (404); continuing reconciliation.`);
      } else {
        throw err;
      }
    }
    if (cObj) {
      if (cObj.issue_url !== issue.url) {
        throw new Error(`Comment ${commentId} does not belong to issue #${issueNumber} (${issue.url})`);
      }
      validatedTriggerCommentId = commentId;
      if (cObj.author_association === 'OWNER') {
        const redC = await redactResourceIfNeeded(token, commentPath, cObj.body);
        ownerCommentsText.push(redC.body);
        if (redC.changed) {
          redactedAny = true;
          console.log(`[issue-hygiene] Redacted personal home paths in comment ${commentId}.`);
        }
      }
    }
  }

  // Reconcile all issue comments: locally screen bodies first (0 extra GETs for clean comments)
  // so comments whose pending runs were superseded by concurrency are still redacted.
  const { items: allComments, truncated: commentsTruncated } = await ghFetchPaginated(
    token,
    `/repos/${repo}/issues/${issueNumber}/comments?per_page=100`
  );
  let alreadyCommentedHygiene = false;
  for (const c of allComments) {
    if (isAuthenticBotHygieneComment(c)) {
      alreadyCommentedHygiene = true;
    }
    if (c.author_association === 'OWNER' && (validatedTriggerCommentId === null || Number(c.id) !== validatedTriggerCommentId)) {
      const cBody = String(c.body || '');
      if (redactPersonalPaths(cBody).changed) {
        const redC = await redactResourceIfNeeded(token, `/repos/${repo}/issues/comments/${c.id}`, cBody);
        ownerCommentsText.push(redC.body);
        if (redC.changed) {
          redactedAny = true;
          console.log(`[issue-hygiene] Redacted personal home paths in comment ${c.id}.`);
        }
      } else {
        ownerCommentsText.push(cBody);
      }
    }
  }

  // Re-fetch current issue snapshot after comment reconciliation so closed-issue & metadata checks are fresh
  const currentIssue = await ghFetch(token, issuePath);
  body = String(currentIssue.body ?? '');

  // Skip triage mutations (labels/assignees/dupes/notes) on closed or non-owner issues
  if (currentIssue.state !== 'open') {
    console.log(`[issue-hygiene] Issue #${issueNumber} is ${currentIssue.state}; completed redaction only.`);
    return;
  }
  if (currentIssue.author_association !== 'OWNER') {
    console.log(`[issue-hygiene] Non-owner issue #${issueNumber}; skipped automatic label/body edits.`);
    return;
  }

async function fetchRecentOpenNonPrIssues(token, repo, targetCount = 50, maxPages = 5) {
  const issues = [];
  let next = `/repos/${repo}/issues?state=open&per_page=100`;
  for (let page = 0; page < maxPages && next && issues.length < targetCount; page++) {
    const { data, nextUrl } = await ghFetchWithHeaders(token, next);
    if (Array.isArray(data)) {
      for (const item of data) {
        if (!item?.pull_request) {
          issues.push(item);
          if (issues.length >= targetCount) break;
        }
      }
    }
    next = nextUrl;
  }
  return issues;
}

  const [{ items: labelsRaw }, openIssuesRaw] = await Promise.all([
    ghFetchPaginated(token, `/repos/${repo}/labels?per_page=100`),
    fetchRecentOpenNonPrIssues(token, repo, 50),
  ]);
  const repoLabels = labelsRaw.map((l) => l.name);
  const existingLabels = (currentIssue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));

  const inferredAreas = inferAreaLabelsFromDiagnostics({
    title: currentIssue.title,
    body,
    commentsText: ownerCommentsText.join('\n'),
    repoLabels,
  });
  const isBugStub = isAutoSubmittedBugReport(currentIssue.title, body);
  const hasTypeLabel = existingLabels.some((l) => l.startsWith('type: '));

  const labelsToAdd = [
    ...new Set([
      ...inferredAreas.filter((l) => !existingLabels.includes(l)),
      ...(isBugStub && !hasTypeLabel && repoLabels.includes('type: bug') && !existingLabels.includes('type: bug')
        ? ['type: bug']
        : []),
    ]),
  ];

  // Additive label POST avoids clobbering concurrent label additions
  if (labelsToAdd.length > 0) {
    await ghFetch(token, `${issuePath}/labels`, {
      method: 'POST',
      body: { labels: labelsToAdd },
    });
  }

  // Additive assignee POST only if still unassigned in the fresh snapshot
  if (Array.isArray(currentIssue.assignees) && currentIssue.assignees.length === 0) {
    await ghFetch(token, `${issuePath}/assignees`, {
      method: 'POST',
      body: { assignees: [owner] },
    });
  }

  if (isBugStub && !hasTypeLabel && !currentIssue.type) {
    try {
      await ghFetch(token, issuePath, {
        method: 'PATCH',
        body: { type: 'Bug' },
      });
    } catch (err) {
      // 422/404 means the repository/org does not have native GitHub issue types enabled
      if (err?.status === 422 || err?.status === 404) {
        console.log(`[issue-hygiene] Native issue type unsupported on ${repo} (${err.status}); skipped.`);
      } else {
        throw err;
      }
    }
  }

  const dupes = findLikelyDuplicateIssues({
    issueNumber,
    title: currentIssue.title,
    body,
    openIssues: openIssuesRaw || [],
  });

  if (commentsTruncated) {
    console.log(`[issue-hygiene] Comment pagination reached limit on #${issueNumber}; skipping hygiene note to avoid duplicates.`);
  } else if (!alreadyCommentedHygiene && (redactedAny || dupes.length > 0)) {
    const notes = [];
    if (redactedAny) {
      notes.push('- Automatically redacted personal home-directory username path(s) to `<user>`.');
    }
    if (inferredAreas.length > 0) {
      notes.push(`- Auto-detected area label(s): ${inferredAreas.map((l) => `\`${l}\``).join(', ')}.`);
    }
    if (dupes.length > 0) {
      // Security: emit only `#<number>` references — never republish untrusted issue titles
      notes.push(`- Possible related open issue(s): ${dupes.map((d) => `#${d.number}`).join(', ')}.`);
    }
    const noteBody = [
      HYGIENE_MARKER,
      '**Automated Issue Hygiene (GitHub Actions · `issue-hygiene-reusable.yml`):**',
      ...notes,
    ].join('\n');
    await ghFetch(token, `/repos/${repo}/issues/${issueNumber}/comments`, {
      method: 'POST',
      body: { body: noteBody },
    });
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runCli().catch((err) => {
    console.error(`[issue-hygiene] Error: ${err?.stack || err?.message || err}`);
    process.exit(1);
  });
}
