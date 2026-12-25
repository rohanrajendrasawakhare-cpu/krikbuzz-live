// In-memory "live" state for each match, maintained authoritatively by the
// simulator and read by routes (snapshot, prediction validation) and the AI
// grounding layer. Persisted-derived stats are computed from the balls table
// in stats.js so a server restart can rebuild everything.
import { oversText, runRate } from './scoring.js';

const states = new Map();

export function setState(matchId, state) {
  states.set(matchId, state);
}

export function getState(matchId) {
  return states.get(matchId) || null;
}

// A serialisable snapshot sent to clients on connect / GET /api/matches/:id.
// Carrying the full scoreboard means a fresh client needs no ball history, and
// a reconnecting client's last applied ball already contains the same shape.
export function snapshot(matchId) {
  const s = getState(matchId);
  if (!s) return null;
  return {
    matchId,
    name: s.name,
    teamA: s.teamA,
    teamB: s.teamB,
    status: s.status,
    session: s.session,
    innings: s.innings,
    battingTeam: s.battingTeam,
    bowlingTeam: s.bowlingTeam,
    score: scoreOf(s),
    target: s.target,          // runs to win in the 2nd innings, else null
    firstInnings: s.firstInnings,
    latestSeq: s.latestSeq,
    // The over currently open for predictions (null when locked / mid-over).
    openPrediction: s.openPrediction,
    striker: s.striker,
    nonStriker: s.nonStriker,
    bowler: s.bowler,
  };
}

// The scoreboard block embedded in every ball message and the snapshot.
export function scoreOf(s) {
  return {
    innings: s.innings,
    runs: s.runs,
    wickets: s.wickets,
    legalBalls: s.legalBalls,
    overs: oversText(s.legalBalls),
    runRate: runRate(s.runs, s.legalBalls),
  };
}
