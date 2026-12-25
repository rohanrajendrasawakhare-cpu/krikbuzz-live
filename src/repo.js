// Shared data-access helpers and the canonical ball-message formatter used by
// both the live path (simulator) and the replay path (hub / REST), so a
// reconnecting client gets byte-identical messages to the live ones.
import { db } from './db.js';
import { oversText, runRate } from './scoring.js';

export const insertBall = db.prepare(`
  INSERT INTO balls
    (match_id, seq, session, innings, over, ball_in_over, legal, batter, bowler,
     total_runs, bat_runs, extras, extras_type, is_wicket, wicket_type, commentary,
     cum_runs, cum_wickets, cum_legal, created_at)
  VALUES
    (@match_id, @seq, @session, @innings, @over, @ball_in_over, @legal, @batter, @bowler,
     @total_runs, @bat_runs, @extras, @extras_type, @is_wicket, @wicket_type, @commentary,
     @cum_runs, @cum_wickets, @cum_legal, @created_at)
`);

export const updateCommentary = db.prepare(`UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?`);

const qBallsSince = db.prepare(`SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT 2000`);
const qMaxSeq = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM balls WHERE match_id = ?`);

export function ballsSince(matchId, since) {
  return qBallsSince.all(matchId, Number(since) || 0);
}
export function maxSeq(matchId) {
  return qMaxSeq.get(matchId).seq;
}

// --- predictions & leaderboard ---

const qOverRuns = db.prepare(
  `SELECT COALESCE(SUM(total_runs),0) AS runs FROM balls WHERE match_id=? AND session=? AND innings=? AND over=?`
);
const qUnscored = db.prepare(
  `SELECT * FROM predictions WHERE match_id=? AND session=? AND innings=? AND over=? AND points IS NULL`
);
const qSetPoints = db.prepare(`UPDATE predictions SET points=? WHERE id=?`);
const qLeaderboard = db.prepare(`
  SELECT u.id AS userId, u.name AS name,
         COALESCE(SUM(p.points),0) AS points,
         SUM(CASE WHEN p.points=10 THEN 1 ELSE 0 END) AS exact,
         COUNT(p.id) AS predictions
  FROM predictions p JOIN users u ON u.id = p.user_id
  WHERE p.match_id = ? AND p.points IS NOT NULL
  GROUP BY u.id
  ORDER BY points DESC, exact DESC, u.name ASC
  LIMIT 50
`);

export function overRuns(matchId, session, innings, over) {
  return qOverRuns.get(matchId, session, innings, over).runs;
}
export function unscoredPredictions(matchId, session, innings, over) {
  return qUnscored.all(matchId, session, innings, over);
}
export function setPredictionPoints(id, points) {
  qSetPoints.run(points, id);
}
export function getLeaderboard(matchId) {
  return qLeaderboard.all(matchId);
}

// Turn a stored ball row into the wire message. `type: "ball"` and the
// increasing integer `seq` are the required contract fields.
export function toBallMessage(row) {
  return {
    type: 'ball',
    seq: row.seq,
    matchId: row.match_id,
    session: row.session,
    innings: row.innings,
    over: row.over,
    ballInOver: row.ball_in_over,
    legal: !!row.legal,
    batter: row.batter,
    bowler: row.bowler,
    runs: row.total_runs,
    batRuns: row.bat_runs,
    extras: row.extras,
    extrasType: row.extras_type,
    wicket: !!row.is_wicket,
    wicketType: row.wicket_type,
    commentary: row.commentary,
    score: {
      innings: row.innings,
      runs: row.cum_runs,
      wickets: row.cum_wickets,
      legalBalls: row.cum_legal,
      overs: oversText(row.cum_legal),
      runRate: runRate(row.cum_runs, row.cum_legal),
    },
    ts: row.created_at,
  };
}
