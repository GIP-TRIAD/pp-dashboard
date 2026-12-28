// scripts/fetch-commits.js
// Fetches commit data for each student repo explicitly listed in config.json,
// and writes data.json for the dashboard.
// Requires: GH_TOKEN env var (read access to org repos).

const https = require('https');
const fs    = require('fs');

const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const token  = process.env.GH_TOKEN;
const ORG    = config.org;         // "GIP-TRIAD"
const PREFIX = config.repo_prefix; // "professional-project-"

if (!token) {
  console.error('GH_TOKEN is not set.');
  process.exit(1);
}

// ── GitHub API helper ────────────────────────────────────────────────────────

function githubGet(path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path,
      headers: {
        'Authorization': `Bearer ${token}`,
        'User-Agent':    'writing-dashboard',
        'Accept':        'application/vnd.github+json'
      }
    };
    let body = '';
    const req = https.get(options, res => {
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve({ data: JSON.parse(body), headers: res.headers, status: res.statusCode }); }
        catch (e) { reject(new Error(`JSON parse error on ${path}: ${body.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
  });
}

/** Fetch all pages of a list endpoint. */
async function githubGetAll(path) {
  let results = [];
  let page = 1;
  while (true) {
    const sep = path.includes('?') ? '&' : '?';
    const { data } = await githubGet(`${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(data) || data.length === 0) break;
    results = results.concat(data);
    if (data.length < 100) break;
    page++;
  }
  return results;
}

// ── Repo discovery ────────────────────────────────────────────────────────────
// Only fetches repos explicitly listed in config.json's "students" array —
// does NOT scan the org or match repos on prefix alone.

async function discoverStudentRepos() {
  const students = config.students || [];
  if (students.length === 0) {
    console.error('No students defined in config.json under "students".');
    return [];
  }

  console.log(`Resolving ${students.length} repo(s) from config.json…`);
  const repos = [];
  for (const s of students) {
    if (!s.slug) {
      console.error(`Skipping student entry with no "slug": ${JSON.stringify(s)}`);
      continue;
    }
    const fullName = `${ORG}/${PREFIX}${s.slug}`;
    const { data, status } = await githubGet(`/repos/${fullName}`);
    if (status === 200) {
      repos.push({ fullName, createdAt: data.created_at });
    } else {
      console.error(`Skipping ${fullName}: ${data?.message || `HTTP ${status}`}`);
    }
  }
  return repos;
}

// ── Commit helpers ────────────────────────────────────────────────────────────

// Scoring period: from each student's first commit through PERIOD_END (inclusive).
// Days and hours are read in config.timezone (an IANA name such as
// "Europe/Paris"); UTC if unset. An invalid name stops the build.
const PERIOD_END = config.period_end || '2026-12-23';
const TIMEZONE   = config.timezone || 'UTC';

const zoneFormatter = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23', timeZone: TIMEZONE
});

// { date: "YYYY-MM-DD", hour: 0–23 } of a timestamp in TIMEZONE.
function zoned(time) {
  const p = {};
  for (const { type, value } of zoneFormatter.formatToParts(new Date(time))) p[type] = value;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// "Today" for every calculation: the build date, frozen at PERIOD_END.
// Returned as UTC midnight of that day, for day arithmetic only.
function refDate() {
  const today = zoned(Date.now()).date;
  return new Date(`${today < PERIOD_END ? today : PERIOD_END}T00:00:00Z`);
}

function inPeriod(commit) {
  const time = commit.commit?.author?.date;
  return Boolean(time) && zoned(time).date <= PERIOD_END;
}

// Fetch the full commit history for the repo (all time)
async function fetchAllCommits(repo) {
  return await githubGetAll(`/repos/${repo}/commits`);
}

// Neither commit message text nor "oldest commit in the list" reliably
// identifies the repo-creation commit: if the template's own history was
// carried over, that history predates the student's repo entirely, so the
// true oldest commit (or an old commit that happens to share the message
// "Initial commit") is template history, not this repo's creation commit —
// and it won't even appear in the 90-day recent-commits window, so nothing
// gets filtered.
//
// What's actually reliable: the repo's own creation timestamp (from
// GET /repos/{repo}), which we already fetch in discoverStudentRepos. Any
// commit authored at-or-before that moment is scaffolding (the template
// generation itself, plus any carried-over template history) — no student
// can have committed real work before their repo existed. A small grace
// window absorbs clock skew between the commit timestamp and the repo
// creation timestamp.
const SCAFFOLD_GRACE_MS = 5 * 60 * 1000; // 5 minutes

function isScaffoldCommit(commit, repoCreatedAt) {
  if (!repoCreatedAt) return false;
  const commitDate = new Date(commit.commit?.author?.date || commit.commit?.committer?.date || 0);
  const createdDate = new Date(repoCreatedAt);
  return commitDate.getTime() <= createdDate.getTime() + SCAFFOLD_GRACE_MS;
}

function toDailyMap(commits) {
  const map = {};
  for (const c of commits) {
    const time = c.commit?.author?.date;
    if (!time) continue;
    const { date } = zoned(time);
    map[date] = (map[date] || 0) + 1;
  }
  return map;
}

function activeDays(dailyMap) {
  return Object.keys(dailyMap).sort();
}

// Time-of-day histogram: 24 counts, index = hour 0–23 in TIMEZONE.
function toHourHistogram(commits) {
  const hours = Array(24).fill(0);
  for (const c of commits) {
    const time = c.commit?.author?.date;
    if (time) hours[zoned(time).hour]++;
  }
  return hours;
}

function calcGaps(days) {
  const gaps = [];
  for (let i = 1; i < days.length; i++) {
    const diff = (new Date(days[i]) - new Date(days[i - 1])) / 86400000;
    gaps.push(Math.round(diff));
  }
  return gaps;
}

// Average gap between commits, from the first commit through to the last
// commit — or through to *today*, if the last commit wasn't made today.
//
// calcGaps() (used for scoring) only measures gaps between recorded commit
// days, so a student who commits twice in a row and then goes silent for a
// week has that silence invisible to the average: there's no "next commit"
// to measure a gap against. That let inactive students hold the "best avg
// gap" record. Here we append today's date as an extra boundary point
// whenever the student's last commit wasn't today, so an ongoing gap counts
// against the average just like any other gap would once it's closed.
function calcAvgGap(days) {
  if (!days || days.length === 0) return 0;

  const todayStr = refDate().toISOString().slice(0, 10);
  const points = days[days.length - 1] === todayStr ? days : [...days, todayStr];

  if (points.length < 2) return 0; // single commit, made today: no gap yet

  let totalSpan = 0;
  for (let i = 1; i < points.length; i++) {
    totalSpan += (new Date(points[i]) - new Date(points[i - 1])) / 86400000;
  }
  return Math.round((totalSpan / (points.length - 1)) * 10) / 10;
}

function calcStreak(dailyMap) {
  const today = refDate();
  let streak = 0;
  let d = new Date(today);
  while (true) {
    const key = d.toISOString().slice(0, 10);
    if (dailyMap[key]) { streak++; d.setDate(d.getDate() - 1); }
    else break;
  }
  return streak;
}

function calcCommits30(dailyMap) {
  const today = refDate();
  let total = 0;
  for (let i = 0; i < 30; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    total += dailyMap[d.toISOString().slice(0, 10)] || 0;
  }
  return total;
}

function calcLast30(dailyMap) {
  const result = [];
  const today = refDate();
  for (let i = 29; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    result.push({ date: key, count: dailyMap[key] || 0 });
  }
  return result;
}

// ── Display name resolution ───────────────────────────────────────────────────

function buildSlugMap() {
  const map = {};
  for (const s of config.students || []) {
    map[s.slug] = s.name;
  }
  return map;
}

function displayName(repoFullName, slugMap) {
  const slug = repoFullName.split('/')[1].replace(PREFIX, '');
  if (slugMap[slug]) return slugMap[slug];
  return slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const repos   = await discoverStudentRepos();
  const slugMap = buildSlugMap();
  console.log(`Found ${repos.length} student repo(s).`);

  const output = {
    generated_at: new Date().toISOString(),
    title:    config.title,
    semester: config.semester,
    period_end: PERIOD_END,
    timezone: TIMEZONE,
    students: []
  };

  for (const { fullName: repo, createdAt } of repos) {
    const name = displayName(repo, slugMap);
    console.log(`Fetching: ${repo}`);
    try {
      const allCommits = await fetchAllCommits(repo);

      // Scaffold-free commits up to PERIOD_END. The first one starts the
      // student's scoring period. Scores and charts use this same set.
      const realCommits = allCommits.filter(c => !isScaffoldCommit(c, createdAt) && inPeriod(c));

      // Source timestamps (UTC, as returned by GitHub), including any after
      // PERIOD_END. The dashboard converts and filters them itself.
      const commitTimes = allCommits
        .filter(c => !isScaffoldCommit(c, createdAt))
        .map(c => c.commit?.author?.date)
        .filter(Boolean)
        .sort();

      const dailyMap    = toDailyMap(realCommits);
      const days        = activeDays(dailyMap);
      const gaps        = calcGaps(days);
      const last30      = calcLast30(dailyMap);
      const lastCommit  = days.slice(-1)[0] || null;
      const daysSinceLast = lastCommit
        ? Math.round((refDate() - new Date(lastCommit)) / 86400000)
        : 999;

      // avatar_url lives on c.author (GitHub user object), not c.commit.author (git metadata)
      const avatarCounts = {};
      for (const c of realCommits) {
        const url = c.author?.avatar_url;
        if (url) avatarCounts[url] = (avatarCounts[url] || 0) + 1;
      }
      const avatarUrl = Object.entries(avatarCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

      output.students.push({
        name,
        repo_url:        `https://github.com/${repo}`,
        avatar_url:      avatarUrl,
        active_days:     days,
        gaps,
        avg_gap:         calcAvgGap(days),
        current_streak:  calcStreak(dailyMap),
        commits_30:      calcCommits30(dailyMap),
        total_commits:   realCommits.length,
        last30,
        last_commit:     lastCommit,
        days_since_last: daysSinceLast,
        commit_times:    commitTimes,
        daily_commits:   dailyMap,
        commit_hours:    toHourHistogram(realCommits)
      });

    } catch (err) {
      console.error(`Error fetching ${repo}: ${err.message}`);
      output.students.push({
        name,
        repo_url:        `https://github.com/${repo}`,
        error:           err.message,
        active_days:     [],
        gaps:            [],
        avg_gap:         0,
        current_streak:  0,
        commits_30:      0,
        total_commits:   0,
        last30:          [],
        last_commit:     null,
        days_since_last: 999,
        daily_commits:   {},
        commit_hours:    Array(24).fill(0)
      });
    }
  }

  fs.writeFileSync('data.json', JSON.stringify(output, null, 2));
  console.log(`data.json written with ${output.students.length} students.`);
}

main().catch(e => { console.error(e); process.exit(1); });
