// The ball simulator. Drives the always-live "demo" match: at least one ball
// every BALL_INTERVAL_MS, with a short prediction window before each over,
// looping forever (innings 1 -> innings 2 -> result -> new session -> repeat).
//
// It is the single authority for match state: it mutates the in-memory state,
// persists each ball, broadcasts it, then fires off (non-blocking) AI
// commentary. Everything else in the app only reads.
import { db, now } from './db.js';
import { config } from './config.js';
import { setState, getState, snapshot, scoreOf } from './matchstate.js';
import {
  insertBall, updateCommentary, toBallMessage,
  overRuns, unscoredPredictions, setPredictionPoints, getLeaderboard,
} from './repo.js';
import { bucketIndex, predictionPoints, BUCKET_LABELS } from './scoring.js';
import { broadcast } from './hub.js';
import { fallbackCommentary, llmCommentary, inningsSummary } from './ai.js';

const OVERS_PER_INNINGS = 20;
const MAX_WICKETS = 10;

const TEAMS = {
  IND: { name: 'India', batters: ['Rohit', 'Gill', 'Kohli', 'Iyer', 'Pant', 'Suryakumar', 'Hardik', 'Jadeja', 'Axar', 'Bumrah', 'Siraj'], bowlers: ['Bumrah', 'Siraj', 'Arshdeep', 'Chahal', 'Axar'] },
  AUS: { name: 'Australia', batters: ['Head', 'Warner', 'Smith', 'Labuschagne', 'Maxwell', 'Marsh', 'Stoinis', 'Carey', 'Cummins', 'Starc', 'Zampa'], bowlers: ['Starc', 'Cummins', 'Hazlewood', 'Zampa', 'Maxwell'] },
};

const upsertMatch = db.prepare(`
  INSERT INTO matches (id, name, team_a, team_b, status, session, created_at)
  VALUES (@id, @name, @team_a, @team_b, @status, @session, @created_at)
  ON CONFLICT(id) DO UPDATE SET session = @session, status = @status
`);
const qMatchRow = db.prepare(`SELECT * FROM matches WHERE id = ?`);

const timers = new Set();
function later(fn, ms) {
  const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
  timers.add(t);
  return t;
}
export function stopSimulator() {
  for (const t of timers) clearTimeout(t);
  timers.clear();
}

// Weighted random outcome for one delivery.
function rollOutcome() {
  const r = Math.random();
  let acc = 0;
  const table = [
    ['wicket', 0.05], ['wide', 0.03], ['noball', 0.02],
    ['0', 0.30], ['1', 0.30], ['2', 0.10], ['3', 0.02], ['4', 0.12], ['6', 0.06],
  ];
  for (const [kind, p] of table) { acc += p; if (r < acc) return kind; }
  return '1';
}

export function startSimulator(matchId = 'demo') {
  const existing = qMatchRow.get(matchId);
  const session = existing ? existing.session + 1 : 1; // fresh session each boot/loop
  const teamA = TEAMS.IND, teamB = TEAMS.AUS;

  upsertMatch.run({
    id: matchId, name: `${teamA.name} vs ${teamB.name}`,
    team_a: teamA.name, team_b: teamB.name,
    status: 'live', session, created_at: now(),
  });

  // seq keeps climbing across sessions so replay/since semantics never reset.
  const prevMax = db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM balls WHERE match_id=?').get(matchId).s;

  const state = {
    matchId, name: `${teamA.name} vs ${teamB.name}`,
    teamA: teamA.name, teamB: teamB.name,
    status: 'live', session, seq: prevMax,
    innings: 0, battingTeam: null, bowlingTeam: null,
    runs: 0, wickets: 0, legalBalls: 0, over: 0, ballInOver: 0,
    striker: null, nonStriker: null, bowler: null,
    nextBatterIdx: 0, bowlerIdx: 0,
    target: null, firstInnings: null,
    latestSeq: prevMax, openPrediction: null,
    _teams: { teamA, teamB },
  };
  setState(matchId, state);

  startInnings(state, 1);
  return state;
}

function startInnings(state, innings) {
  const { teamA, teamB } = state._teams;
  const bat = innings === 1 ? teamA : teamB;
  const bowl = innings === 1 ? teamB : teamA;
  state.innings = innings;
  state.battingTeam = bat.name;
  state.bowlingTeam = bowl.name;
  state.runs = 0; state.wickets = 0; state.legalBalls = 0;
  state.over = 0; state.ballInOver = 0;
  state.striker = bat.batters[0];
  state.nonStriker = bat.batters[1];
  state.nextBatterIdx = 2;
  state.bowlerIdx = 0;
  state.bowler = bowl.bowlers[0];
  if (innings === 2) state.target = (state.firstInnings?.runs ?? 0) + 1;

  broadcast(state.matchId, { type: 'innings', event: 'start', innings, battingTeam: bat.name });
  openOver(state);
}

// Opens the prediction window for the next over, waits, then bowls it.
function openOver(state) {
  const { teamB, teamA } = state._teams;
  const bowlTeam = state.innings === 1 ? teamB : teamA;
  state.over += 1;
  state.ballInOver = 0;
  state.bowler = bowlTeam.bowlers[state.bowlerIdx % bowlTeam.bowlers.length];
  state.bowlerIdx += 1;
  state.openPrediction = { innings: state.innings, over: state.over };

  broadcast(state.matchId, {
    type: 'over', event: 'open',
    innings: state.innings, over: state.over,
    windowMs: config.sim.predictionWindowMs,
    bowler: state.bowler,
  });

  later(() => lockAndBowl(state), config.sim.predictionWindowMs);
}

function lockAndBowl(state) {
  state.openPrediction = null;
  broadcast(state.matchId, { type: 'over', event: 'lock', innings: state.innings, over: state.over });
  later(() => bowlBall(state), config.sim.ballIntervalMs);
}

function bowlBall(state) {
  const kind = rollOutcome();
  const batTeam = state.innings === 1 ? state._teams.teamA : state._teams.teamB;

  let legal = 1, batRuns = 0, extras = 0, extrasType = null, isWicket = 0, wicketType = null, totalRuns = 0;

  if (kind === 'wide') { legal = 0; extras = 1; extrasType = 'wide'; totalRuns = 1; }
  else if (kind === 'noball') { legal = 0; extras = 1; extrasType = 'noball'; totalRuns = 1; }
  else if (kind === 'wicket') { isWicket = 1; wicketType = ['bowled', 'caught', 'lbw', 'run out'][Math.floor(Math.random() * 4)]; }
  else { batRuns = Number(kind); totalRuns = batRuns; }

  // Apply to the innings total.
  state.runs += totalRuns;
  if (legal) { state.legalBalls += 1; state.ballInOver += 1; }

  const overNo = state.over;
  const ballInOverLabel = legal ? state.ballInOver : 0;
  const strikerAtBall = state.striker;

  if (isWicket) {
    state.wickets += 1;
    // next batter replaces the (struck-out) striker
    const next = batTeam.batters[state.nextBatterIdx];
    state.nextBatterIdx += 1;
    state.striker = next || state.striker;
  } else if (batRuns % 2 === 1) {
    [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  }

  state.seq += 1;
  state.latestSeq = state.seq;

  const row = {
    match_id: state.matchId, seq: state.seq, session: state.session,
    innings: state.innings, over: overNo, ball_in_over: ballInOverLabel,
    legal, batter: strikerAtBall, bowler: state.bowler,
    total_runs: totalRuns, bat_runs: batRuns, extras, extras_type: extrasType,
    is_wicket: isWicket, wicket_type: wicketType,
    commentary: '', cum_runs: state.runs, cum_wickets: state.wickets, cum_legal: state.legalBalls,
    created_at: now(),
  };
  row.commentary = fallbackCommentary(row); // instant, never blocks
  insertBall.run(row);

  // Broadcast the ball immediately (contract: type:"ball", increasing seq).
  broadcast(state.matchId, toBallMessage(row));

  // Upgrade commentary asynchronously; the feed does not wait on this.
  llmCommentary(row).then((line) => {
    if (line && line !== row.commentary) {
      updateCommentary.run(line, state.matchId, row.seq);
      broadcast(state.matchId, { type: 'commentary', seq: row.seq, commentary: line });
    }
  }).catch(() => {});

  // Decide what happens next.
  const inningsOver = state.wickets >= MAX_WICKETS;
  const overOver = state.ballInOver >= 6;
  const chaseDone = state.innings === 2 && state.target != null && state.runs >= state.target;

  if (chaseDone) { scoreOver(state, overNo); return finishInnings(state); }
  if (inningsOver) { scoreOver(state, overNo); return finishInnings(state); }
  if (overOver) {
    scoreOver(state, overNo);
    if (overNo >= OVERS_PER_INNINGS) return finishInnings(state);
    return openOver(state);
  }
  later(() => bowlBall(state), config.sim.ballIntervalMs);
}

// Scores every still-unscored prediction for a completed over and pushes the
// leaderboard. Idempotent: only rows with points IS NULL are touched.
function scoreOver(state, over) {
  const runs = overRuns(state.matchId, state.session, state.innings, over);
  const actual = bucketIndex(runs);
  const rows = unscoredPredictions(state.matchId, state.session, state.innings, over);
  for (const p of rows) setPredictionPoints(p.id, predictionPoints(actual, p.bucket));

  broadcast(state.matchId, {
    type: 'over', event: 'result',
    innings: state.innings, over, runs, bucket: actual, bucketLabel: BUCKET_LABELS[actual],
    scored: rows.length,
  });
  if (rows.length) broadcast(state.matchId, { type: 'leaderboard', entries: getLeaderboard(state.matchId) });
}

function finishInnings(state) {
  state.openPrediction = null;
  const line = scoreOf(state);
  broadcast(state.matchId, { type: 'innings', event: 'end', innings: state.innings, score: line });

  // G2: AI innings summary (non-blocking).
  import('./stats.js').then(({ matchFacts }) => {
    const facts = matchFacts(state.matchId);
    inningsSummary(facts, state.innings).then((highlights) => {
      if (highlights) broadcast(state.matchId, { type: 'summary', innings: state.innings, highlights });
    }).catch(() => {});
  });

  if (state.innings === 1) {
    state.firstInnings = { runs: state.runs, wickets: state.wickets, overs: line.overs };
    later(() => startInnings(state, 2), 3000);
  } else {
    finishMatch(state);
  }
}

function finishMatch(state) {
  const first = state.firstInnings?.runs ?? 0;
  const second = state.runs;
  let result;
  if (second >= (state.target ?? first + 1)) result = `${state.teamB} won`;
  else if (second === first) result = 'Match tied';
  else result = `${state.teamA} won by ${first - second} runs`;

  state.status = 'completed';
  broadcast(state.matchId, { type: 'match', event: 'end', result, firstInnings: state.firstInnings, secondInnings: scoreOf(state) });

  // Loop forever: start a brand-new session after a short break.
  later(() => startSimulator(state.matchId), 4000);
}
