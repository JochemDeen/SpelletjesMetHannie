//models/wieBenIk/waitVoteManager.js
// "Wachten we nog op X?" Every phase waits for all players. When the others
// have waited WAIT_DAYS for someone in the same phase, they vote for VOTE_DAYS
// whether to keep waiting (someone on holiday) or go on without that player.
// Most votes count; a tie or no votes means waiting. After "wait" the clock
// starts again, so a new vote can follow WAIT_DAYS later. Going on without
// someone takes them out of the game and switches Wie ben ik off in their
// settings, so they don't hold up the next game either; switching it on again
// lets them join the next theme vote.
// Checked by a timer (startWaitVoteCheck, so polls open and close even when
// nobody has the site open) and on the state polls while a vote is open.
const logger = require('../../logger');
const db = require('../db');
const gameManager = require('./gameManager');
const questionsManager = require('./questionsManager');
const notifications = require('./notifications');

const WAIT_DAYS = 5;
const VOTE_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 10 * 60 * 1000;

function run(sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
  });
}

function all(sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

// SQLite's datetime('now') is UTC without a zone
const toDate = (value) => new Date(value.replace(' ', 'T') + 'Z');
const sqlDate = (date) => date.toISOString().slice(0, 19).replace('T', ' ');

// The players the current phase is still waiting for.
async function getPendingUserIds(game, players) {
  switch (game.state) {
    case 'theme_vote':
      return players.filter(p => !p.theme_vote).map(p => p.user_id);
    case 'question': {
      const rows = await all(
        `SELECT DISTINCT user_id FROM wbi_questions WHERE game_id = ? AND round_number = ?`,
        [game.game_id, game.current_round]
      );
      const asked = rows.map(r => r.user_id);
      return players.map(p => p.user_id).filter(id => !asked.includes(id));
    }
    case 'voting': {
      const pending = [];
      for (const p of players) {
        const toVote = await questionsManager.getQuestionsToVote(game.game_id, game.current_round, p.user_id);
        if (toVote.length > 0) pending.push(p.user_id);
      }
      return pending;
    }
    default:
      return [];
  }
}

// The outcome once it is certain (a majority of the voters), or when the
// vote closes; null while it is still open.
async function decide(poll, voterIds) {
  const votes = await all(`SELECT user_id, choice FROM wbi_wait_votes WHERE poll_id = ?`, [poll.poll_id]);
  const counted = votes.filter(v => voterIds.includes(v.user_id));
  const remove = counted.filter(v => v.choice === 'remove').length;
  const wait = counted.length - remove;
  const half = voterIds.length / 2;
  if (remove > half) return 'remove';
  if (wait >= half) return 'wait'; // going on without them can't win anymore
  if (Date.now() >= toDate(poll.closes_at).getTime()) return remove > wait ? 'remove' : 'wait';
  return null;
}

// Only the request that flips the poll acts on the outcome.
async function closePoll(pollId, outcome) {
  const result = await run(
    `UPDATE wbi_wait_polls SET outcome = ?, resolved_at = datetime('now') WHERE poll_id = ? AND outcome IS NULL`,
    [outcome, pollId]
  );
  return result.changes > 0;
}

// Out of the game: their unanswered question of this round goes too, so the
// others don't have to vote on it. All statements are queued at once, so no
// other request runs in between (the theme-vote sync can't add them back).
function removePlayer(game, userId) {
  const gameId = game.game_id;
  const round = game.current_round;
  const samePhase = `EXISTS (SELECT 1 FROM wbi_games WHERE game_id = ? AND state = ? AND current_round = ?)`;
  return new Promise((resolve, reject) => {
    const fail = (err) => {
      if (err) logger.error(`Wie ben ik: failed to remove user ${userId} from game ${gameId}:`, err.message);
    };
    db.serialize(() => {
      db.run(`INSERT OR REPLACE INTO user_settings (user_id, setting_key, setting_value) VALUES (?, 'wieBenIkEnabled', '0')`, [userId], fail);
      db.run(`INSERT OR REPLACE INTO user_settings (user_id, setting_key, setting_value) VALUES (?, 'wieBenIkRemoved', ?)`, [userId, String(gameId)], fail);
      db.run(`
        DELETE FROM wbi_votes WHERE question_id IN (
          SELECT question_id FROM wbi_questions WHERE game_id = ? AND round_number = ? AND user_id = ?
        ) AND ${samePhase}
      `, [gameId, round, userId, gameId, game.state, round], fail);
      db.run(`DELETE FROM wbi_questions WHERE game_id = ? AND round_number = ? AND user_id = ? AND ${samePhase}`,
        [gameId, round, userId, gameId, game.state, round], fail);
      db.run(`DELETE FROM wbi_players WHERE game_id = ? AND user_id = ?`, [gameId, userId], (err) => {
        if (err) {
          fail(err);
          return reject(err);
        }
        logger.info(`Wie ben ik: user ${userId} removed from game ${gameId} after a wait vote; Wie ben ik switched off for them.`);
        resolve();
      });
    });
  });
}

// With someone gone the phase may be complete; with fewer than 2 players
// left the game stops without a winner.
async function continueWithout(gameId) {
  const players = await gameManager.getPlayers(gameId);
  if (players.length < 2) {
    if (await gameManager.completeGame(gameId, [])) {
      logger.info(`Wie ben ik: game ${gameId} stopped, fewer than 2 players left.`);
      notifications.notifyGameStopped(gameId, players);
    }
    return;
  }
  const game = await gameManager.getGameById(gameId);
  if (game.state === 'theme_vote') await gameManager.checkForEndOfThemeVote(gameId, null);
  else if (game.state === 'question') await questionsManager.checkForEndOfQuestions(gameId, null);
  else if (game.state === 'voting') await questionsManager.checkForEndOfVoting(gameId, null);
}

// Closes the votes that are decided (or no longer needed) and, with openNew,
// opens a vote for everyone the others have waited WAIT_DAYS for. Returns
// whether someone was taken out of the game.
async function checkWaitPolls(gameId, { openNew = true } = {}) {
  const open = await all(`SELECT * FROM wbi_wait_polls WHERE game_id = ? AND outcome IS NULL`, [gameId]);
  if (!openNew && open.length === 0) return false;

  const game = await gameManager.getGameById(gameId);
  if (!game || game.status !== 'ongoing') return false;
  const players = await gameManager.getPlayers(gameId);
  const pending = await getPendingUserIds(game, players);
  const voterIds = players.map(p => p.user_id).filter(id => !pending.includes(id));

  let removed = false;
  for (const poll of open) {
    const target = players.find(p => p.user_id === poll.user_id);
    // They did their part (or the phase moved on): nothing to decide anymore.
    if (!target || poll.phase_state !== game.state || poll.phase_round !== game.current_round
        || !pending.includes(poll.user_id)) {
      if (await closePoll(poll.poll_id, 'cancelled')) {
        logger.info(`Wie ben ik: wait vote ${poll.poll_id} (user ${poll.user_id}, game ${gameId}) cancelled.`);
      }
      continue;
    }
    const outcome = await decide(poll, voterIds);
    if (!outcome || !(await closePoll(poll.poll_id, outcome))) continue;
    logger.info(`Wie ben ik: wait vote ${poll.poll_id} (user ${poll.user_id}, game ${gameId}) decided: ${outcome}.`);
    if (outcome === 'remove') {
      await removePlayer(game, poll.user_id);
      removed = true;
    }
    notifications.notifyWaitVoteResult(gameId, target, outcome);
  }
  if (removed) {
    await continueWithout(gameId);
    return true; // the next check looks at the new situation
  }

  if (!openNew || voterIds.length === 0) return false; // nobody waits on anyone
  for (const userId of pending) {
    // Waiting since the phase started, or since the last vote to keep waiting.
    const [lastWait] = await all(`
      SELECT MAX(resolved_at) AS at FROM wbi_wait_polls
      WHERE game_id = ? AND user_id = ? AND outcome = 'wait'
    `, [gameId, userId]);
    const starts = [game.phase_started_at, lastWait?.at].filter(Boolean).map(toDate);
    if (starts.length === 0) continue;
    const since = new Date(Math.max(...starts));
    if (Date.now() - since.getTime() < WAIT_DAYS * DAY_MS) continue;

    const opened = await run(`
      INSERT INTO wbi_wait_polls (game_id, user_id, phase_state, phase_round, waiting_since, closes_at)
      SELECT ?, ?, ?, ?, ?, datetime('now', '+${VOTE_DAYS} days')
      WHERE NOT EXISTS (SELECT 1 FROM wbi_wait_polls WHERE game_id = ? AND user_id = ? AND outcome IS NULL)
    `, [gameId, userId, game.state, game.current_round, sqlDate(since), gameId, userId]);
    if (opened.changes === 0) continue;

    const target = players.find(p => p.user_id === userId);
    const days = Math.floor((Date.now() - since.getTime()) / DAY_MS);
    logger.info(`Wie ben ik: wait vote ${opened.lastID} opened for user ${userId} in game ${gameId} (waiting ${days} days).`);
    notifications.notifyWaitVoteOpened(gameId, opened.lastID, target, players.filter(p => voterIds.includes(p.user_id)), days);
  }
  return false;
}

// The open votes as one viewer sees them: the ones they can vote on (only
// players who did their part this phase vote) and whether one is about them.
async function getWaitPollsForViewer(gameId, userId, canVote) {
  const polls = await all(`
    SELECT p.poll_id, p.user_id, u.username, p.waiting_since, p.closes_at,
           (SELECT choice FROM wbi_wait_votes v WHERE v.poll_id = p.poll_id AND v.user_id = ?) AS my_choice
    FROM wbi_wait_polls p
    JOIN users u ON u.id = p.user_id
    WHERE p.game_id = ? AND p.outcome IS NULL
    ORDER BY p.poll_id ASC
  `, [userId, gameId]);
  const days = (p) => Math.floor((Date.now() - toDate(p.waiting_since).getTime()) / DAY_MS);
  const mine = polls.find(p => p.user_id === userId);
  return {
    wait_votes: canVote
      ? polls.filter(p => p.user_id !== userId).map(p => ({
        poll_id: p.poll_id,
        username: p.username,
        days: days(p),
        closes_at: toDate(p.closes_at).toISOString(),
        my_choice: p.my_choice || null
      }))
      : [],
    waiting_for_you: mine ? { days: days(mine), closes_at: toDate(mine.closes_at).toISOString() } : null
  };
}

// Returns an error message for the player, or null when the vote counted.
async function submitWaitVote(gameId, pollId, userId, choice) {
  if (!['wait', 'remove'].includes(choice)) return 'Ongeldige keuze.';
  const [poll] = await all(`SELECT * FROM wbi_wait_polls WHERE poll_id = ? AND game_id = ?`, [pollId, gameId]);
  if (!poll || poll.outcome) return 'Deze stemming is al voorbij.';
  const game = await gameManager.getGameById(gameId);
  const players = await gameManager.getPlayers(gameId);
  if (!players.some(p => p.user_id === userId) || poll.user_id === userId) {
    return 'Je kunt niet meestemmen.';
  }
  const pending = await getPendingUserIds(game, players);
  if (pending.includes(userId)) return 'Doe eerst zelf je beurt, dan kun je meestemmen.';

  await run(`INSERT OR REPLACE INTO wbi_wait_votes (poll_id, user_id, choice) VALUES (?, ?, ?)`, [pollId, userId, choice]);
  logger.info(`Wie ben ik: user ${userId} voted '${choice}' on wait vote ${pollId} (game ${gameId}).`);
  await checkWaitPolls(gameId, { openNew: false });
  return null;
}

// Taken out by a wait vote and not switched back on since.
async function wasRemovedByWaitVote(userId) {
  const rows = await all(`
    SELECT setting_key, setting_value FROM user_settings
    WHERE user_id = ? AND setting_key IN ('wieBenIkEnabled', 'wieBenIkRemoved')
  `, [userId]);
  const setting = (key) => rows.find(r => r.setting_key === key)?.setting_value;
  return !!setting('wieBenIkRemoved') && setting('wieBenIkEnabled') === '0';
}

function startWaitVoteCheck() {
  const check = async () => {
    const game = await gameManager.getActiveGame();
    if (game && game.status === 'ongoing') await checkWaitPolls(game.game_id);
  };
  const safeCheck = () => check().catch(err => logger.error('Wie ben ik wait vote check failed:', err));
  setTimeout(safeCheck, 15 * 1000); // after the tables exist
  setInterval(safeCheck, CHECK_EVERY_MS);
}

module.exports = {
  WAIT_DAYS,
  VOTE_DAYS,
  checkWaitPolls,
  getWaitPollsForViewer,
  submitWaitVote,
  wasRemovedByWaitVote,
  startWaitVoteCheck
};
