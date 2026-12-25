// Read-only statistics computed straight from stored balls. These numbers are
// the ONLY source of truth handed to the AI for "Ask the match", which is how
// we guarantee the model can never invent a figure — it only ever phrases
// numbers we computed here. If a question needs a stat not in this object, the
// AI is instructed to refuse.
import { db } from './db.js';
import { oversText, runRate } from './scoring.js';
import { getState } from './matchstate.js';

const qInningsLine = db.prepare(`
  SELECT
    COALESCE(SUM(total_runs), 0) AS runs,
    COALESCE(SUM(is_wicket), 0)  AS wickets,
    COALESCE(SUM(legal), 0)      AS legal_balls,
    COALESCE(SUM(CASE WHEN bat_runs = 4 THEN 1 ELSE 0 END), 0) AS fours,
    COALESCE(SUM(CASE WHEN bat_runs = 6 THEN 1 ELSE 0 END), 0) AS sixes
  FROM balls WHERE match_id = ? AND session = ? AND innings = ?
`);

const qTopScorers = db.prepare(`
  SELECT batter AS name,
         SUM(bat_runs) AS runs,
         SUM(legal)    AS balls
  FROM balls
  WHERE match_id = ? AND session = ? AND innings = ?
  GROUP BY batter
  ORDER BY runs DESC, balls ASC
  LIMIT 5
`);

const qTopBowlers = db.prepare(`
  SELECT bowler AS name,
         SUM(is_wicket) AS wickets,
         SUM(total_runs) AS runs,
         SUM(legal) AS balls
  FROM balls
  WHERE match_id = ? AND session = ? AND innings = ?
  GROUP BY bowler
  ORDER BY wickets DESC, runs ASC
  LIMIT 5
`);

// Builds the grounded "facts" object for a match's CURRENT session.
export function matchFacts(matchId) {
  const s = getState(matchId);
  if (!s) return null;
  const session = s.session;

  const innings = [];
  for (let i = 1; i <= s.innings; i++) {
    const line = qInningsLine.get(matchId, session, i);
    const batters = qTopScorers.all(matchId, session, i).filter((b) => b.balls > 0 || b.runs > 0);
    const bowlers = qTopBowlers.all(matchId, session, i).filter((b) => b.wickets > 0);
    innings.push({
      innings: i,
      battingTeam: i === 1 ? s.teamA : s.teamB,
      runs: line.runs,
      wickets: line.wickets,
      legalBalls: line.legal_balls,
      overs: oversText(line.legal_balls),
      runRate: runRate(line.runs, line.legal_balls),
      fours: line.fours,
      sixes: line.sixes,
      topBatters: batters.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls })),
      topBowlers: bowlers.map((b) => ({ name: b.name, wickets: b.wickets, runsConceded: b.runs })),
    });
  }

  const topScorerOverall = innings
    .flatMap((i) => i.topBatters)
    .reduce((best, b) => (!best || b.runs > best.runs ? b : best), null);

  return {
    matchId,
    name: s.name,
    teams: { teamA: s.teamA, teamB: s.teamB },
    status: s.status,
    currentInnings: s.innings,
    battingTeam: s.battingTeam,
    target: s.target,
    innings,
    topScorerOverall,
    onStrike: s.striker,
    currentBowler: s.bowler,
  };
}
