// Scheduled function (see ../../netlify.toml) — runs every minute but gates
// itself (see scheduleNext) to ~45s while matches are live / about to start and
// ~15 min otherwise. Pulls live/finished match data straight from
// football-data.org for the active gameweek. Does three things:
//   1. Writes aggregate yellow/red/penalty counts into RTR Match Stats — the
//      same table matches.html already overlays onto match cards, so
//      cards/pens show up there with no admin action needed.
//   2. Creates a real voteable RTR Incidents row for each card/penalty that
//      doesn't already have one — same shape as an admin manually clicking
//      "+ Add Decision", just automatic. Re-runs are safe: a DB-level unique
//      constraint on (match_id, type, minute, description) — see
//      supabase/dedupe-incidents-setup.sql — makes a repeat insert a no-op,
//      so nothing gets duplicated even across overlapping/retried runs.
//   3. Flips RTR Fixtures.status to 'complete' (with the final score) the
//      moment football-data.org reports FINISHED. Referee rankings
//      (referees.html, admin.html) only count matches with
//      status === 'complete' on RTR Fixtures — without this step that flip
//      only ever happened via admin manually clicking "Sync Active
//      Matchweek", so finished matches sat stuck as "upcoming" forever and
//      never contributed to a referee's stats.
//
// DB IO is kept minimal: one read per table per run, then only the rows that
// actually differ are written — one bulk request each for Match Stats and
// Incidents, and a PATCH only for fixtures whose status/score changed.
//
// Once a match's RTR Fixtures row is already 'complete' it's skipped
// entirely on later runs — no more football-data calls for it. Combined
// with only detail-fetching live/freshly-finished matches (capped per run),
// this stays well inside football-data.org's free-tier rate limit (10
// calls/min): 1 call for the fixture list + 1 per match that needs work.
//
// Requires SUPABASE_SERVICE_ROLE_KEY (Netlify env var, server-side only —
// bypasses RLS, since this runs unattended with no admin session to log
// in as). Get it from Supabase Dashboard → Settings → API → service_role.

const SUPABASE_URL = 'https://sxufittkehlktlfvicom.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const FD_API_KEY = process.env.FD_API_KEY;
const FD_BASE = 'https://api.football-data.org/v4';
const CARD_MAP = { YELLOW: 'YELLOW_CARD', YELLOW_RED: 'YELLOW_RED_CARD', RED: 'RED_CARD' };

// football-data.org status -> RTR Fixtures/Match Stats status, matching
// FD_STATUS in shared.js/admin.html/matches.html — keep in sync with those.
const FD_STATUS = {
  FINISHED: 'complete', IN_PLAY: 'live', PAUSED: 'live', HALF_TIME: 'live',
  TIMED: 'upcoming', SCHEDULED: 'upcoming', SUSPENDED: 'upcoming',
  POSTPONED: 'upcoming', CANCELLED: 'upcoming',
};

// type -> weight, matching INCIDENT_TYPES in shared.js
const INCIDENT_WEIGHTS = { 'Yellow Card': 2.0, 'Red Card': 3.0, 'Penalty Given': 2.5 };

async function fdFetch(path) {
  const res = await fetch(`${FD_BASE}${path}`, { headers: { 'X-Auth-Token': FD_API_KEY } });
  if (!res.ok) throw new Error(`football-data.org ${path} -> ${res.status}`);
  return res.json();
}

// ---- IO-reduction plumbing ---------------------------------------------
// Netlify scheduled functions are stateless between cold starts, but a warm
// container keeps module-level state, so `state` is a best-effort cache: it
// lets a warm run exit with zero requests when nothing is live. On a cold
// start it is empty and the run simply does the (read-only, cheap) full
// check. Correctness never depends on it — every write is diffed against what
// is actually in the DB, and incidents are protected by the unique constraint.
const LIVE_POLL_MS = 45 * 1000;       // cron fires every minute; 45s absorbs jitter
const IDLE_POLL_MS = 15 * 60 * 1000;  // nothing live / about to start
const KICKOFF_LEAD_MS = 10 * 60 * 1000;
const RUN_BUDGET_MS = 24 * 1000;      // Netlify scheduled functions cap at 30s
const MAX_DETAIL_PER_RUN = 8;         // list call + 8 details stays under FD's 10 calls/min
const CFG_TTL_MS = 5 * 60 * 1000;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 522, 524]);

const state = {
  running: false,
  nextRunAt: 0,
  cfg: null, cfgAt: 0,
  completed: new Set(),   // match ids already confirmed 'complete' in RTR Fixtures
  detailAt: new Map(),    // match id -> last time its detail was fetched
  deadline: 0,
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Retries timeouts / network errors / 408 / 429 / 5xx with exponential backoff
// + jitter, bounded by the per-run deadline. Other statuses return as-is.
async function supabaseFetch(path, options = {}, attempts = 4) {
  let delay = 500;
  for (let i = 1; ; i++) {
    let res, err;
    try {
      res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
        ...options,
        signal: AbortSignal.timeout(8000),
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
      });
      if (!RETRYABLE.has(res.status)) return res;
    } catch (e) { err = e; }
    const wait = delay + Math.random() * 250;
    if (i >= attempts || Date.now() + wait > state.deadline) {
      if (err) throw err;
      return res;
    }
    await sleep(wait);
    delay *= 2;
  }
}

async function readRows(path) {
  const res = await supabaseFetch(path);
  if (!res.ok) throw new Error(`read ${path.split('?')[0]} -> ${res.status}`);
  return res.json();
}

const incidentKey = (matchId, type, minute, description) => `${matchId}|${type}|${minute}|${description}`;

// Does this football-data match need attention this run? Live, finished and
// not yet confirmed complete, or kicking off within 10 minutes.
function isActive(m, now) {
  if (state.completed.has(m.id)) return false;
  const s = FD_STATUS[m.status] || 'upcoming';
  if (s === 'live' || s === 'complete') return true;
  const ko = Date.parse(m.utcDate);
  return Number.isFinite(ko) && ko - now <= KICKOFF_LEAD_MS && now - ko < 3 * 60 * 60 * 1000;
}

function scheduleNext(matches, anyActive, now) {
  if (anyActive) { state.nextRunAt = now + LIVE_POLL_MS; return; }
  // Idle: sleep long, but never past 10 minutes before the next kickoff.
  const upcoming = matches
    .filter(m => !state.completed.has(m.id))
    .map(m => Date.parse(m.utcDate))
    .filter(t => Number.isFinite(t) && t > now);
  const wake = upcoming.length
    ? Math.min(now + IDLE_POLL_MS, Math.min(...upcoming) - KICKOFF_LEAD_MS)
    : now + IDLE_POLL_MS;
  state.nextRunAt = Math.max(wake, now + LIVE_POLL_MS);
}

async function run() {
  const now = Date.now();

  if (!state.cfg || now - state.cfgAt > CFG_TTL_MS) {
    const [cfg] = await readRows('/RTR%20Config?select=gw,comp,season&id=eq.1');
    state.cfg = cfg || null;
    state.cfgAt = now;
  }
  const cfg = state.cfg;
  if (!cfg?.gw) return { statusCode: 200, body: 'No active GW config' };

  const comp = cfg.comp || 'PL';
  const season = String(cfg.season || '');
  const list = await fdFetch(`/competitions/${comp}/matches?matchday=${cfg.gw}&season=${cfg.season}`);
  const allMatches = list.matches || [];
  if (!allMatches.length) return { statusCode: 200, body: `No matches in GW${cfg.gw}` };

  const active = allMatches.filter(m => isActive(m, now));
  scheduleNext(allMatches, active.length > 0, now);
  if (!active.length) return { statusCode: 200, body: `GW${cfg.gw}: nothing live or imminent, no DB work` };

  // One read per table for the whole active set, instead of per-row lookups.
  const ids = active.map(m => m.id).join(',');
  const [fixtureRows, statRows, incidentRows] = await Promise.all([
    readRows(`/RTR%20Fixtures?select=id,status,score&id=in.(${ids})`),
    readRows(`/RTR%20Match%20Stats?select=match_id,status,yellow_cards,red_cards,penalties_given&match_id=in.(${ids})`),
    readRows(`/RTR%20Incidents?select=match_id,type,minute,description&match_id=in.(${ids})`),
  ]);
  const fixtures = new Map(fixtureRows.map(f => [f.id, f]));
  const stats = new Map(statRows.map(s => [s.match_id, s]));
  const knownIncidents = new Set(incidentRows.map(i => incidentKey(i.match_id, i.type, i.minute, i.description)));

  const errors = [];
  const statsToWrite = [];
  const incidentsToWrite = new Map();
  const detailOk = new Set();

  // Matches the DB already has as complete need nothing more.
  const todo = [];
  for (const m of active) {
    // Some older rows were stored as 'completed' rather than 'complete'; treat both as done.
    const st = fixtures.get(m.id)?.status;
    if (st === 'complete' || st === 'completed') { state.completed.add(m.id); continue; }
    todo.push(m);
  }

  // Detail fetches: only live / freshly finished, least-recently-fetched first,
  // capped so one run can't blow football-data's 10 calls/min limit.
  const needDetail = todo
    .filter(m => ['live', 'complete'].includes(FD_STATUS[m.status] || 'upcoming'))
    .sort((a, b) => (state.detailAt.get(a.id) || 0) - (state.detailAt.get(b.id) || 0))
    .slice(0, MAX_DETAIL_PER_RUN);

  for (const m of needDetail) {
    const mappedStatus = FD_STATUS[m.status] || 'upcoming';
    try {
      const detail = await fdFetch(`/matches/${m.id}`);
      state.detailAt.set(m.id, Date.now());
      const bookings = (detail.bookings || []).map(b => ({ ...b, card: CARD_MAP[b.card] || b.card }));
      const goals = detail.goals || [];
      const yellow_cards = bookings.filter(b => b.card === 'YELLOW_CARD').length;
      const red_cards = bookings.filter(b => b.card === 'RED_CARD' || b.card === 'YELLOW_RED_CARD').length;
      const penalties_given = goals.filter(g => g.type === 'PENALTY').length;

      const prev = stats.get(m.id);
      if (!prev || prev.status !== mappedStatus || prev.yellow_cards !== yellow_cards ||
          prev.red_cards !== red_cards || prev.penalties_given !== penalties_given) {
        statsToWrite.push({ match_id: m.id, comp, status: mappedStatus, yellow_cards, red_cards, penalties_given });
      }

      const events = [
        ...bookings.map(b => ({
          type: b.card === 'YELLOW_CARD' ? 'Yellow Card' : 'Red Card',
          minute: b.minute,
          description: `${b.player?.name || 'Unknown player'} (${b.team?.name || 'Unknown team'})`,
        })),
        ...goals.filter(g => g.type === 'PENALTY').map(g => ({
          type: 'Penalty Given',
          minute: g.minute,
          description: `${g.scorer?.name || 'Unknown player'} (${g.team?.name || 'Unknown team'}) penalty`,
        })),
      ];
      for (const e of events) {
        const key = incidentKey(m.id, e.type, e.minute, e.description);
        if (knownIncidents.has(key) || incidentsToWrite.has(key)) continue;
        incidentsToWrite.set(key, {
          match_id: m.id, type: e.type, minute: e.minute, description: e.description,
          weight: INCIDENT_WEIGHTS[e.type] ?? 1.5, season,
        });
      }
      detailOk.add(m.id);
    } catch (e) {
      errors.push(`match ${m.id}: ${e.message}`);
    }
  }

  // One bulk request per table. ignore-duplicates on the unique constraint
  // makes an overlapping/retried run a structural no-op.
  let writeFailed = false;
  if (statsToWrite.length) {
    const res = await supabaseFetch('/RTR%20Match%20Stats?on_conflict=match_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(statsToWrite),
    });
    if (!res.ok) { writeFailed = true; errors.push(`match stats bulk upsert: ${res.status}`); }
  }
  if (incidentsToWrite.size) {
    const res = await supabaseFetch('/RTR%20Incidents?on_conflict=match_id,type,minute,description', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify([...incidentsToWrite.values()]),
    });
    if (!res.ok) { writeFailed = true; errors.push(`incidents bulk insert: ${res.status}`); }
  }

  // Fixtures: PATCH only rows whose status/score actually differ. A match is
  // only flipped to 'complete' once its stats + incidents were written,
  // because 'complete' makes every later run skip it for good.
  let fixturesUpdated = 0;
  for (const m of todo) {
    const row = fixtures.get(m.id);
    const mappedStatus = FD_STATUS[m.status] || 'upcoming';
    if (!row) {
      // Not pre-seeded by admin's fixture sync; a PATCH would match 0 rows. Once a
      // finished match's stats/incidents are safely written, stop revisiting it
      // (in this container) so it can't trigger football-data calls every run.
      if (mappedStatus === 'complete' && !writeFailed && detailOk.has(m.id)) state.completed.add(m.id);
      continue;
    }
    if (mappedStatus === 'complete' && (writeFailed || !detailOk.has(m.id))) continue;
    const ft = m.score?.fullTime;
    const score = ft?.home != null && ft?.away != null ? `${ft.home} - ${ft.away}` : '0-0';
    if (row.status === mappedStatus && row.score === score) continue;

    // PATCH, not upsert-via-POST: RTR Fixtures has NOT NULL columns (home,
    // away, matchweek, comp, season) that Postgres still validates on the
    // INSERT side of an ON CONFLICT upsert even when the row already exists.
    // These rows are always pre-seeded by admin's fixture sync, so a plain
    // update is correct — and differing per-row values can't be one request.
    const res = await supabaseFetch(`/RTR%20Fixtures?id=eq.${m.id}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: mappedStatus, score, updated_at: new Date().toISOString() }),
    });
    if (res.ok) {
      fixturesUpdated++;
      if (mappedStatus === 'complete') state.completed.add(m.id);
    } else errors.push(`match ${m.id} fixture: ${res.status}`);
  }

  const summary = `GW${cfg.gw}: ${fixturesUpdated} fixtures updated, ${statsToWrite.length} match stats written, ${incidentsToWrite.size} new incidents${errors.length ? ' — errors: ' + errors.join('; ') : ''}`;
  console.log('[sync-live-incidents]', summary);
  return { statusCode: 200, body: summary };
}

exports.handler = async () => {
  if (!SERVICE_KEY) {
    return { statusCode: 500, body: 'SUPABASE_SERVICE_ROLE_KEY not configured' };
  }
  if (!FD_API_KEY) {
    return { statusCode: 500, body: 'FD_API_KEY not configured' };
  }
  // Overlap guard (same container) + adaptive-interval gate (see scheduleNext).
  if (state.running) return { statusCode: 200, body: 'previous run still in progress, skipped' };
  if (Date.now() < state.nextRunAt) return { statusCode: 200, body: 'not due yet, skipped' };

  state.running = true;
  state.deadline = Date.now() + RUN_BUDGET_MS;
  try {
    return await run();
  } catch (err) {
    // Back off before the next attempt instead of retrying on the very next tick.
    state.nextRunAt = Date.now() + 2 * LIVE_POLL_MS;
    console.error('[sync-live-incidents] fatal:', err.message);
    return { statusCode: 502, body: `sync-live-incidents error: ${err.message}` };
  } finally {
    state.running = false;
  }
};
