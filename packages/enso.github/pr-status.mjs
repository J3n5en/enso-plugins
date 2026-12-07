/**
 * 当前分支的 PR 状态。
 * 组装与分支匹配规则移植自 bb 的 github-pr-status
 * （MIT, Copyright (c) 2026 Michael Yong）。
 * 不拉取 isInMergeQueue，因此没有 queued。
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const PROBE_MS = 5_000;
const REFRESH_MS = 15_000;
const PAGE = 20;
const BADGE_BATCH = 50;
const CONFIG_RE = '^(remote\\..*\\.(url|gh-resolved)|branch\\..*\\.(remote|merge))$';

// 徽标只放编号和图标，语气决定颜色；完整状态词写在提示里（宿主用它做 title 和 aria-label）
const STATUS = {
  conflicts: { icon: '✕', tone: 'danger' },
  checks_failed: { icon: '✕', tone: 'danger' },
  changes_requested: { icon: '✕', tone: 'danger' },
  blocked: { icon: '✕', tone: 'danger' },
  checks_pending: { icon: '…', tone: 'warning' },
  review_requested: { icon: '⚑', tone: 'warning' },
  ready_to_merge: { icon: '✓', tone: 'success' },
  merged: { icon: '⤵', tone: 'accent' },
  draft: { icon: '◐', tone: 'neutral' },
  closed: { icon: '⊘', tone: 'neutral' },
};

const upper = (value) => (typeof value === 'string' ? value.toUpperCase() : null);

function normalizeStatus(value) {
  switch (upper(value)) {
    case 'QUEUED':
    case 'REQUESTED':
    case 'WAITING':
      return 'queued';
    case 'EXPECTED':
    case 'IN_PROGRESS':
    case 'PENDING':
      return 'in_progress';
    case 'COMPLETED':
    case 'SUCCESS':
    case 'FAILURE':
    case 'ERROR':
    case 'CANCELLED':
    case 'SKIPPED':
    case 'NEUTRAL':
      return 'completed';
    default:
      return 'unknown';
  }
}

function normalizeConclusion(value) {
  switch (upper(value)) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
    case 'ERROR':
      return 'failure';
    case 'CANCELLED':
      return 'cancelled';
    case 'SKIPPED':
      return 'skipped';
    case 'NEUTRAL':
      return 'neutral';
    case 'TIMED_OUT':
      return 'timed_out';
    case 'ACTION_REQUIRED':
      return 'action_required';
    case 'STARTUP_FAILURE':
      return 'startup_failure';
    case 'STALE':
      return 'stale';
    case 'UNKNOWN':
      return 'unknown';
    default:
      return null;
  }
}

function validDate(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return null;
  return value;
}

function normalizeContext(node) {
  if (!node || typeof node !== 'object') return null;
  const explicit = typeof node.name === 'string' ? node.name.trim() : '';
  const context = typeof node.context === 'string' ? node.context.trim() : '';
  return {
    name: explicit || context || 'Unnamed check',
    status: normalizeStatus(node.status ?? node.state),
    conclusion: normalizeConclusion(node.conclusion) ?? normalizeConclusion(node.state),
    startedAt: validDate(node.startedAt) ?? validDate(node.createdAt),
  };
}

function laterCheck(candidate, current) {
  if (candidate.startedAt == null) return current.startedAt == null;
  if (current.startedAt == null) return true;
  return Date.parse(candidate.startedAt) >= Date.parse(current.startedAt);
}

function assembleChecks(raw) {
  const latest = new Map();
  for (const item of raw) {
    const check = normalizeContext(item);
    if (!check) continue;
    const current = latest.get(check.name);
    if (!current || laterCheck(check, current)) latest.set(check.name, check);
  }
  const checks = [...latest.values()];
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let unknown = 0;
  for (const check of checks) {
    if (check.status === 'queued' || check.status === 'in_progress') {
      pending += 1;
      continue;
    }
    switch (check.conclusion) {
      case 'success':
      case 'skipped':
      case 'neutral':
        passed += 1;
        break;
      case 'failure':
      case 'cancelled':
      case 'timed_out':
      case 'action_required':
      case 'startup_failure':
      case 'stale':
        failed += 1;
        break;
      default:
        unknown += 1;
    }
  }
  let state = 'passing';
  if (!checks.length) state = 'no_checks';
  else if (failed) state = 'failing';
  else if (pending) state = 'pending';
  else if (unknown) state = 'unknown';
  return { state, total: checks.length, passed, failed, pending };
}

function assembleReview(node) {
  const count = Number(node.reviewRequests?.totalCount) || 0;
  switch (upper(node.reviewDecision)) {
    case 'APPROVED':
      return { state: 'approved' };
    case 'CHANGES_REQUESTED':
      return { state: 'changes_requested' };
    case 'REVIEW_REQUIRED':
      return { state: count > 0 ? 'review_requested' : 'review_required' };
    default:
      return { state: count > 0 ? 'review_requested' : 'none' };
  }
}

function assembleMergeability(node) {
  const mergeable = upper(node.mergeable);
  const mergeStateStatus = upper(node.mergeStateStatus);
  let state = 'unknown';
  if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') state = 'conflicts';
  else if (node.state === 'OPEN' && node.isDraft === true) state = 'draft';
  else if (mergeStateStatus === 'BLOCKED' || mergeStateStatus === 'BEHIND') state = 'blocked';
  else if (mergeable === 'MERGEABLE' || mergeStateStatus === 'CLEAN' || mergeStateStatus === 'HAS_HOOKS') state = 'mergeable';
  return { state, mergeStateStatus };
}

function attentionOf(state, checks, review, mergeability) {
  if (state === 'merged') return 'merged';
  if (state === 'closed') return 'closed';
  if (mergeability.state === 'conflicts') return 'conflicts';
  if (checks.state === 'failing') return 'checks_failed';
  if (review.state === 'changes_requested') return 'changes_requested';
  if (state === 'draft') return 'draft';
  if (review.state === 'review_requested' || review.state === 'review_required') return 'review_requested';
  if (checks.state === 'pending') return 'checks_pending';
  if (mergeability.state === 'blocked') return 'blocked';
  if (mergeability.state === 'mergeable' && checks.state === 'passing') return 'ready_to_merge';
  return 'none';
}

function pullState(node) {
  if (node.state === 'MERGED') return 'merged';
  if (node.state === 'CLOSED') return 'closed';
  if (node.isDraft === true) return 'draft';
  return 'open';
}

function assemble(node) {
  if (!node || typeof node.number !== 'number' || typeof node.title !== 'string' || typeof node.url !== 'string') return null;
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes;
  const checks = assembleChecks(Array.isArray(contexts) ? contexts : []);
  const review = assembleReview(node);
  const mergeability = assembleMergeability(node);
  const state = pullState(node);
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    state,
    baseRefName: typeof node.baseRefName === 'string' ? node.baseRefName : '',
    headRefName: typeof node.headRefName === 'string' ? node.headRefName : '',
    checks,
    review,
    mergeability,
    attention: attentionOf(state, checks, review, mergeability),
  };
}

function matchNode(node, headOwner, branch, defaultBranch) {
  const cross = node.isCrossRepository === true;
  if (headOwner == null) return !cross && (node.state === 'OPEN' || branch !== defaultBranch);
  const login = node.headRepositoryOwner?.login;
  return cross && typeof login === 'string' && login.toLowerCase() === headOwner.toLowerCase();
}

function splitKey(key) {
  const first = key.indexOf('|');
  const second = key.indexOf('|', first + 1);
  const headOwner = key.slice(first + 1, second);
  return { repo: key.slice(0, first), headOwner: headOwner || null, branch: key.slice(second + 1) };
}

function pick(repo, key) {
  if (!repo) return null;
  const { headOwner, branch } = splitKey(key);
  const defaultBranch = repo.defaultBranchRef?.name ?? null;
  const nodes = Array.isArray(repo.pullRequests?.nodes) ? repo.pullRequests.nodes : [];
  const matched = nodes.filter((node) => node && typeof node === 'object' && matchNode(node, headOwner, branch, defaultBranch));
  const chosen = matched.find((node) => node.state === 'OPEN') ?? matched[0] ?? null;
  return chosen ? assemble(chosen) : null;
}

function checksLabel(checks) {
  if (!checks || checks.state === 'no_checks') return '无检查';
  if (checks.state === 'passing') return `检查通过 ${checks.passed}/${checks.total}`;
  if (checks.state === 'failing') return `${checks.failed} 项检查失败`;
  if (checks.state === 'pending') return `${checks.pending} 项检查运行中`;
  return '检查状态未知';
}

function mergeLabel(pr) {
  if (pr.mergeability?.state === 'conflicts') return '有冲突';
  if (pr.review?.state === 'changes_requested') return '要求修改';
  if (pr.mergeability?.mergeStateStatus === 'BEHIND') return `落后于 ${pr.baseRefName}`;
  if (pr.mergeability?.state === 'blocked') return '被保护规则阻止';
  if (pr.review?.state === 'review_requested' || pr.review?.state === 'review_required') return '需要审查';
  if (pr.mergeability?.state === 'unknown') return '合并状态计算中';
  if (pr.mergeability?.state === 'mergeable') return '可合并';
  if (pr.mergeability?.state === 'draft') return '草稿';
  return '合并状态计算中';
}

// 已合并、已关闭的 PR 不再有合并状态可算，用终态词代替 mergeLabel，免得写成「合并状态计算中」
function stateLabel(pr) {
  if (pr.state === 'merged') return '已合并';
  if (pr.state === 'closed') return '已关闭';
  return mergeLabel(pr);
}

function tooltipOf(pr) {
  const suffix = ` · ${checksLabel(pr.checks)} · ${stateLabel(pr)}`;
  const head = `#${pr.number}`;
  const budget = 120 - head.length - 1 - suffix.length;
  let title = String(pr.title ?? '');
  if (budget < 1) return `${head}${suffix}`.slice(0, 120);
  if (title.length > budget) title = `${title.slice(0, Math.max(0, budget - 1))}…`;
  return `${head} ${title}${suffix}`.slice(0, 120);
}

function fit(number, mark) {
  if (!mark) return number.slice(0, 16);
  const suffix = ` ${mark}`;
  if (number.length + suffix.length <= 16) return number + suffix;
  return `${number.slice(0, Math.max(0, 16 - suffix.length))}${suffix}`.slice(0, 16);
}

export function badgeOf(snapshot) {
  if (!snapshot) return null;
  const status = STATUS[snapshot.attention] ?? null;
  return {
    text: fit(`#${snapshot.number}`, status?.icon),
    tone: status?.tone ?? 'neutral',
    tooltip: tooltipOf(snapshot),
  };
}

function labelsOf(pr) {
  const state = { open: ['开放', 'success'], draft: ['草稿', ''], merged: ['已合并', 'brand'], closed: ['已关闭', ''] }[pr.state] ?? ['', ''];
  const review = {
    approved: ['已通过', 'success'],
    changes_requested: ['要求修改', 'destructive'],
    review_requested: ['需要审查', 'warning'],
    review_required: ['需要审查', 'warning'],
    none: ['无审查', ''],
  }[pr.review?.state] ?? ['无审查', ''];
  const merge = mergeLabel(pr);
  const mergeTone = merge === '可合并' ? 'success' : merge === '有冲突' || merge === '要求修改' ? 'destructive' : merge === '草稿' ? '' : 'warning';
  return {
    state: { text: state[0], tone: state[1] },
    checks: { text: checksLabel(pr.checks), tone: { passing: 'success', failing: 'destructive', pending: 'warning', unknown: 'warning' }[pr.checks?.state] ?? '' },
    review: { text: review[0], tone: review[1] },
    merge: { text: merge, tone: mergeTone },
  };
}

function cadence(entry) {
  const pr = entry?.pr;
  if (!pr) return 5 * MIN;
  if (pr.state === 'merged' || pr.state === 'closed') return HOUR;
  if ((pr.state === 'open' || pr.state === 'draft') && (pr.checks?.state === 'pending' || pr.mergeability?.state === 'unknown')) return MIN;
  return 5 * MIN;
}

function waitOf(entry) {
  return entry?.error ? 5 * MIN : cadence(entry);
}

export function createPrStatus(deps) {
  const tracked = new Map();
  const cache = new Map();
  const sent = new Map();
  const pending = new Map();
  let arm = null;
  let tail = Promise.resolve();
  let lastSaved = null;
  let ready = null;

  const now = () => deps.now();

  function persisted() {
    if (!tracked.size && !cache.size) return null;
    return {
      sessions: Object.fromEntries([...tracked].map(([id, session]) => [id, { root: session.root, seenAt: session.seenAt, key: session.key }])),
      cache: Object.fromEntries([...cache].map(([key, entry]) => [key, { pr: entry.pr, fetchedAt: entry.fetchedAt, ...(entry.error ? { error: entry.error } : {}) }])),
    };
  }

  async function persist() {
    const text = JSON.stringify(persisted());
    if (text === lastSaved) return;
    lastSaved = text;
    await deps.save(JSON.parse(text));
  }

  function remember(raw) {
    tracked.clear();
    cache.clear();
    const clock = now();
    for (const [id, row] of Object.entries(raw?.sessions ?? {})) {
      if (!row || typeof row.seenAt !== 'number' || clock - row.seenAt > WEEK) continue;
      if (row.root != null && typeof row.root !== 'string') continue;
      tracked.set(id, { id, root: row.root || null, seenAt: row.seenAt, key: typeof row.key === 'string' ? row.key : null, probedAt: 0 });
    }
    for (const [key, row] of Object.entries(raw?.cache ?? {})) {
      if (!row || typeof row.fetchedAt !== 'number' || !trackedHasKey(key)) continue;
      cache.set(key, { pr: row.pr ?? null, fetchedAt: row.fetchedAt, ...(row.error ? { error: String(row.error) } : {}) });
    }
  }

  function trackedHasKey(key) {
    for (const session of tracked.values()) if (session.key === key) return true;
    return false;
  }

  function prune() {
    const clock = now();
    for (const [id, session] of tracked) if (clock - session.seenAt > WEEK) tracked.delete(id);
    for (const key of cache.keys()) if (!trackedHasKey(key)) cache.delete(key);
  }

  function touch(id, root) {
    const nextRoot = root || null;
    let session = tracked.get(id);
    if (!session) {
      session = { id, root: nextRoot, seenAt: now(), key: null, probedAt: 0 };
      tracked.set(id, session);
    }
    if (session.root !== nextRoot) {
      session.root = nextRoot;
      session.probedAt = 0;
    }
    session.seenAt = now();
    return session;
  }

  function lookupKey(branch, configText) {
    const remotes = [];
    const branches = new Map();
    for (const line of String(configText ?? '').split(/\r?\n/)) {
      const remote = /^remote\.(.+)\.(url|gh-resolved)\s+(.*)$/.exec(line.trim());
      if (remote) {
        let row = remotes.find((item) => item.name === remote[1]);
        if (!row) remotes.push((row = { name: remote[1], url: '', resolved: '' }));
        if (remote[2] === 'url') row.url = remote[3];
        else row.resolved = remote[3];
        continue;
      }
      const spec = /^branch\.(.+)\.(remote|merge)\s+(.*)$/.exec(line.trim());
      if (!spec) continue;
      const row = branches.get(spec[1]) ?? { remote: '', merge: '' };
      row[spec[2] === 'remote' ? 'remote' : 'merge'] = spec[3];
      branches.set(spec[1], row);
    }
    const parsed = remotes.map((row) => ({ ...row, repo: deps.parseRemote(row.url) })).filter((row) => row.repo);
    const base = parsed.find((row) => row.resolved === 'base') ?? parsed.find((row) => row.name === 'upstream') ?? parsed.find((row) => row.name === 'github') ?? parsed.find((row) => row.name === 'origin') ?? parsed[0];
    if (!base) return null;
    const spec = branches.get(branch);
    let head = branch;
    if (spec?.merge?.startsWith('refs/heads/')) {
      const name = spec.merge.slice('refs/heads/'.length);
      if (name) head = name;
    }
    const headRemote = parsed.find((row) => row.name === spec?.remote);
    const ownerOf = (repo) => repo.slice(0, repo.indexOf('/'));
    const headOwner = headRemote && ownerOf(headRemote.repo).toLowerCase() !== ownerOf(base.repo).toLowerCase() ? ownerOf(headRemote.repo) : '';
    return `${base.repo}|${headOwner}|${head}`;
  }

  async function probe(session) {
    const clock = now();
    if (session.root && session.probedAt && clock - session.probedAt < PROBE_MS) return session.key;
    session.probedAt = clock;
    if (!session.root) return null;
    let branch = '';
    try {
      branch = String(await deps.git(session.root, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
    } catch {
      return null;
    }
    if (!branch) return null;
    let config = '';
    try {
      config = String(await deps.git(session.root, ['config', '--get-regexp', CONFIG_RE]));
    } catch {
      config = '';
    }
    return lookupKey(branch, config);
  }

  function snapshotOf(session) {
    if (!session?.key) return null;
    const entry = cache.get(session.key);
    if (!entry) return undefined;
    return entry.pr;
  }

  function sync(ids) {
    const run = tail.then(() => pushBadges(ids));
    tail = run.catch(() => {});
    return run;
  }

  async function pushBadges(ids) {
    let updates = [];
    for (const id of ids) {
      const snap = snapshotOf(tracked.get(id));
      if (snap === undefined) continue;
      const badge = badgeOf(snap);
      const serial = JSON.stringify(badge);
      if (sent.get(id) === serial) continue;
      updates.push({ sessionId: id, id: 'pr', badge, serial });
    }
    while (updates.length) {
      const part = updates.slice(0, BADGE_BATCH);
      try {
        await deps.setBadges(part.map(({ sessionId, id, badge }) => ({ sessionId, id, badge })));
        for (const item of part) sent.set(item.sessionId, item.serial);
        updates = updates.slice(BADGE_BATCH);
      } catch (error) {
        // 宿主整批校验：一个已删除的会话会让整批被拒，忘掉它再发剩下的
        const gone = error?.code === 'NOT_FOUND' ? part.find((item) => String(error.message).endsWith(`：${item.sessionId}`)) : null;
        if (gone) {
          tracked.delete(gone.sessionId);
          sent.delete(gone.sessionId);
          updates = updates.filter((item) => item !== gone);
          continue;
        }
        deps.log?.(error);
        updates = updates.slice(BADGE_BATCH);
      }
    }
  }

  function queryFor(keys) {
    const body = keys.map((key, index) => {
      const { repo, branch } = splitKey(key);
      const slash = repo.indexOf('/');
      const owner = JSON.stringify(repo.slice(0, slash));
      const name = JSON.stringify(repo.slice(slash + 1));
      const head = JSON.stringify(branch);
      return `k${index}: repository(owner: ${owner}, name: ${name}) { defaultBranchRef { name } pullRequests(headRefName: ${head}, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number title url state isDraft isCrossRepository headRepositoryOwner { login } baseRefName headRefName reviewDecision reviewRequests(first: 0) { totalCount } mergeable mergeStateStatus commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { name status conclusion startedAt } ... on StatusContext { context state createdAt } } } } } } } } } }`;
    });
    return `query { ${body.join(' ')} }`;
  }

  async function fetchKeys(keys) {
    let allowed = false;
    try {
      allowed = !!(await deps.credential());
    } catch {
      allowed = false;
    }
    if (!allowed) return;
    for (let i = 0; i < keys.length; i += PAGE) await fetchChunk(keys.slice(i, i + PAGE));
  }

  async function fetchChunk(keys) {
    const clock = now();
    let data;
    try {
      data = await deps.graphql(queryFor(keys));
    } catch (error) {
      for (const key of keys) {
        const prev = cache.get(key);
        cache.set(key, { pr: prev?.pr ?? null, fetchedAt: clock, error: error?.message || 'error' });
      }
      return;
    }
    keys.forEach((key, index) => {
      const repo = data && typeof data === 'object' ? data[`k${index}`] ?? null : null;
      cache.set(key, { pr: pick(repo, key), fetchedAt: clock });
    });
  }

  function enqueue(keys) {
    for (const key of keys) if (key) pending.set(key, true);
    if (!arm) arm = Promise.resolve().then(() => Promise.resolve()).then(() => flush());
    return arm;
  }

  async function flush() {
    const wave = arm;
    try {
      while (pending.size) {
        const keys = [...pending.keys()];
        pending.clear();
        await fetchKeys(keys);
        await sync([...tracked.keys()]);
      }
    } finally {
      if (arm === wave) arm = null;
    }
  }

  function wanted(key, { refresh }) {
    if (!key) return false;
    const entry = cache.get(key);
    if (!entry) return true;
    if (now() - entry.fetchedAt >= waitOf(entry)) return true;
    return refresh === true && now() - entry.fetchedAt > REFRESH_MS;
  }

  async function observe(id, root, opts) {
    await ready;
    const session = touch(id, root);
    const key = await probe(session);
    session.key = key;
    if (wanted(key, opts)) await enqueue([key]);
    await sync([id]);
    await persist();
  }

  ready = Promise.resolve()
    .then(() => deps.load())
    .then((raw) => {
      remember(raw);
      prune();
    })
    .then(() => persist())
    .catch(() => {});

  return {
    onSession(data, ctx) {
      const id = data?.sessionId || ctx?.sessionId;
      if (!id) return Promise.resolve();
      return observe(id, ctx?.projectRoot ?? null, { refresh: false });
    },
    async tick() {
      await ready;
      prune();
      const keys = [];
      for (const session of tracked.values()) {
        if (now() - session.seenAt > DAY) continue;
        session.key = await probe(session);
        if (wanted(session.key, { refresh: false })) keys.push(session.key);
      }
      if (keys.length) await enqueue(keys);
      await sync([...tracked.keys()]);
      await persist();
    },
    async state(args, ctx) {
      const id = ctx?.sessionId;
      if (!id) return null;
      await observe(id, ctx?.projectRoot ?? null, { refresh: args?.refresh === true });
      const snap = snapshotOf(tracked.get(id));
      if (!snap) return null;
      return { ...snap, labels: labelsOf(snap) };
    },
  };
}
