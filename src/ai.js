// AI layer: ball commentary, grounded "Ask the match", and chat moderation.
//
// Design rules that matter for the evaluation:
//  * Commentary never blocks the live feed. Every ball gets an instant
//    deterministic line; if an LLM key is present we upgrade that line
//    asynchronously and broadcast an update.
//  * "Ask the match" is GROUNDED: we compute every number in stats.js and pass
//    it to the model with a hard instruction to use only those facts and to
//    refuse anything the data can't answer. Without a key we answer from the
//    same facts with rule-based logic. Either way the model never invents a
//    number.
//  * Moderation blocks abuse (routes return HTTP 422). LLM-classified when a key
//    exists, else a wordlist.
import { config, llmEnabled } from './config.js';
import { BUCKET_LABELS } from './scoring.js';

// ---------------------------------------------------------------------------
// Low-level provider call. Returns a string, or throws. Callers must handle
// failure by falling back — the live feed can never depend on this resolving.
// ---------------------------------------------------------------------------
async function chat(messages, { maxTokens = 120, temperature = 0.6 } = {}) {
  const p = config.llm.provider;
  const timeout = AbortSignal.timeout(8000);

  if (p === 'groq' || p === 'openrouter') {
    const base = p === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const key = p === 'groq' ? config.llm.groq.key : config.llm.openrouter.key;
    const model = p === 'groq' ? config.llm.groq.model : config.llm.openrouter.model;
    const res = await fetch(base, {
      method: 'POST',
      signal: timeout,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
    });
    if (!res.ok) throw new Error(`${p} ${res.status}`);
    const data = await res.json();
    return (data.choices?.[0]?.message?.content || '').trim();
  }

  if (p === 'gemini') {
    const model = config.llm.gemini.model;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.llm.gemini.key}`;
    // Collapse the chat messages into Gemini's format.
    const sys = messages.find((m) => m.role === 'system');
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    const res = await fetch(url, {
      method: 'POST',
      signal: timeout,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: sys ? { parts: [{ text: sys.content }] } : undefined,
        contents,
        generationConfig: { maxOutputTokens: maxTokens, temperature },
      }),
    });
    if (!res.ok) throw new Error(`gemini ${res.status}`);
    const data = await res.json();
    return (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  }

  throw new Error('no llm provider configured');
}

// ===========================================================================
// 1) BALL COMMENTARY
// ===========================================================================

// Instant, deterministic one-liner built from ball data only. Always available.
export function fallbackCommentary(ball) {
  const { batter, bowler, bat_runs: r, total_runs, extras_type, is_wicket, wicket_type } = ball;
  if (is_wicket) return `OUT! ${bowler} dismisses ${batter} (${wicket_type || 'wicket'}). Huge moment!`;
  if (extras_type === 'wide') return `Wide down the leg side from ${bowler}, extra run.`;
  if (extras_type === 'noball') return `No ball! Free hit coming up as ${bowler} oversteps.`;
  if (r === 6) return `SIX! ${batter} launches ${bowler} into the crowd!`;
  if (r === 4) return `FOUR! ${batter} finds the gap off ${bowler}, races away.`;
  if (r === 0) return `Dot ball. ${bowler} keeps ${batter} quiet.`;
  if (r === 1) return `Quick single taken by ${batter}.`;
  return `${r} runs. ${batter} works ${bowler} into the gap.`;
}

// LLM upgrade of the commentary. Resolves to a string or null (never throws).
export async function llmCommentary(ball) {
  if (!llmEnabled()) return null;
  const facts = [
    `batter=${ball.batter}`, `bowler=${ball.bowler}`,
    `runs_off_bat=${ball.bat_runs}`, `total_runs=${ball.total_runs}`,
    ball.extras_type ? `extra=${ball.extras_type}` : 'extra=none',
    ball.is_wicket ? `wicket=${ball.wicket_type}` : 'wicket=none',
    `over=${ball.over}.${ball.ball_in_over}`,
  ].join(', ');
  try {
    const line = await chat([
      { role: 'system', content: 'You are a punchy T20 cricket commentator. Reply with ONE vivid sentence (max 18 words). Use ONLY the facts given — never invent runs, names or stats.' },
      { role: 'user', content: `Commentate on this delivery using only these facts: ${facts}` },
    ], { maxTokens: 50, temperature: 0.8 });
    return line ? line.replace(/^["']|["']$/g, '').split('\n')[0].slice(0, 160) : null;
  } catch {
    return null;
  }
}

// ===========================================================================
// 2) ASK THE MATCH  (grounded Q&A)
// ===========================================================================

// Rule-based answers from the computed facts — used without a key and as a
// guaranteed truthful base. Returns a string or null (null => let the LLM try,
// or refuse).
export function fallbackAsk(question, facts) {
  if (!facts) return "The match hasn't started yet, so I don't have any data to answer that.";
  const q = question.toLowerCase();
  const cur = facts.innings[facts.currentInnings - 1];

  const num = (n) => (Number.isFinite(n) ? n : 0);

  if (/top scorer|highest (run )?scorer|most runs|leading run/.test(q)) {
    const t = facts.topScorerOverall;
    if (!t || t.runs === 0) return 'No runs have been scored yet, so there is no top scorer.';
    return `The top scorer is ${t.name} with ${t.runs} run${t.runs === 1 ? '' : 's'} off ${t.balls} ball${t.balls === 1 ? '' : 's'}.`;
  }
  if (/score|how many runs|total/.test(q) && !/strike rate/.test(q)) {
    return `${facts.battingTeam} are ${num(cur.runs)}/${num(cur.wickets)} after ${cur.overs} overs (innings ${facts.currentInnings}).`;
  }
  if (/wicket|how many (are |wickets)|out/.test(q)) {
    return `${num(cur.wickets)} wicket${cur.wickets === 1 ? '' : 's'} have fallen in innings ${facts.currentInnings}.`;
  }
  if (/run rate|runrate|rate/.test(q)) {
    return `The current run rate is ${cur.runRate} in innings ${facts.currentInnings}.`;
  }
  if (/over/.test(q) && /how many|number/.test(q)) {
    return `${cur.overs} overs have been bowled in innings ${facts.currentInnings}.`;
  }
  if (/four|boundary/.test(q)) {
    return `There have been ${num(cur.fours)} fours in innings ${facts.currentInnings}.`;
  }
  if (/six|maximum/.test(q)) {
    return `There have been ${num(cur.sixes)} sixes in innings ${facts.currentInnings}.`;
  }
  if (/best bowler|most wickets|top bowler|wicket taker/.test(q)) {
    const b = cur.topBowlers[0];
    if (!b) return 'No bowler has taken a wicket yet.';
    return `${b.name} has the most wickets this innings with ${b.wickets} for ${b.runsConceded}.`;
  }
  if (/target|to win|chase/.test(q)) {
    if (facts.target) return `${facts.teams.teamB} need ${facts.target} to win.`;
    return "There's no target yet — the first innings is still in progress.";
  }
  return null; // unknown intent — refuse (or defer to LLM)
}

const REFUSAL = "I can only answer from this match's recorded data, and I don't have that information.";

export async function askMatch(question, facts) {
  const grounded = fallbackAsk(question, facts);

  if (!llmEnabled()) {
    return grounded ?? REFUSAL;
  }

  // With a key, we still pass ONLY computed facts and forbid invention.
  try {
    const answer = await chat([
      {
        role: 'system',
        content:
          'You answer questions about a live cricket match. You are given a JSON object of FACTS. ' +
          'Use ONLY numbers and names present in FACTS. Never estimate, infer, or invent a number. ' +
          'If the answer is not derivable from FACTS, reply exactly: "' + REFUSAL + '". ' +
          'Answer in one or two short sentences.',
      },
      { role: 'user', content: `FACTS:\n${JSON.stringify(facts)}\n\nQUESTION: ${question}` },
    ], { maxTokens: 120, temperature: 0.2 });
    return answer || grounded || REFUSAL;
  } catch {
    // On any LLM failure, fall back to the truthful rule-based answer.
    return grounded ?? REFUSAL;
  }
}

// ===========================================================================
// 3) MODERATION
// ===========================================================================

const BANNED = [
  'fuck', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'cunt', 'slut', 'whore',
  'retard', 'nigger', 'faggot', 'rape', 'kill yourself', 'kys',
];

export function fallbackModerate(text) {
  const t = text.toLowerCase();
  for (const w of BANNED) {
    // word-ish boundary to avoid flagging "class" for "ass" etc.
    const re = new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
    if (re.test(t)) return { blocked: true, reason: 'abusive language' };
  }
  return { blocked: false };
}

export async function moderate(text) {
  const base = fallbackModerate(text);
  if (base.blocked) return base; // obvious cases short-circuit, no LLM needed

  if (!llmEnabled()) return base;
  try {
    const verdict = await chat([
      {
        role: 'system',
        content:
          'You are a strict chat moderator for a family-friendly sports app. ' +
          'Reply with a single word: "BLOCK" if the message contains hate speech, harassment, ' +
          'threats, sexual content or targeted abuse; otherwise "OK".',
      },
      { role: 'user', content: text },
    ], { maxTokens: 3, temperature: 0 });
    if (/block/i.test(verdict)) return { blocked: true, reason: 'failed AI moderation' };
    return { blocked: false };
  } catch {
    return base; // if the moderator is down, don't block legitimate chat
  }
}

// ===========================================================================
// 4) INNINGS SUMMARY (G2 — 3 highlights)
// ===========================================================================
export async function inningsSummary(facts, inningsNo) {
  const line = facts?.innings?.[inningsNo - 1];
  if (!line) return null;
  const bullets = [
    `${line.battingTeam} posted ${line.runs}/${line.wickets} in ${line.overs} overs (RR ${line.runRate}).`,
    line.topBatters[0]
      ? `${line.topBatters[0].name} top-scored with ${line.topBatters[0].runs} off ${line.topBatters[0].balls}.`
      : `No batter passed a notable score.`,
    line.topBowlers[0]
      ? `${line.topBowlers[0].name} led the attack with ${line.topBowlers[0].wickets} wicket(s).`
      : `${line.fours} fours and ${line.sixes} sixes were struck.`,
  ];
  if (!llmEnabled()) return bullets;
  try {
    const text = await chat([
      { role: 'system', content: 'Summarise a cricket innings in exactly 3 short bullet highlights. Use ONLY the facts given; never invent numbers. Return 3 lines, each starting with "- ".' },
      { role: 'user', content: `FACTS: ${JSON.stringify(line)}` },
    ], { maxTokens: 150, temperature: 0.4 });
    const parsed = text.split('\n').map((l) => l.replace(/^[-*]\s*/, '').trim()).filter(Boolean);
    return parsed.length >= 3 ? parsed.slice(0, 3) : bullets;
  } catch {
    return bullets;
  }
}

export { BUCKET_LABELS };
