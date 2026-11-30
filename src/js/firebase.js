import { initializeApp } from 'firebase/app';
import {
  getDatabase,
  ref,
  set,
  get,
  update,
  push,
  onValue,
  off,
  runTransaction,
  serverTimestamp,
  connectDatabaseEmulator,
  query,
  orderByChild,
  limitToLast,
} from 'firebase/database';

import { buncoClaimUpdate, uncallGameUpdate, ghostClaimUpdate, submitLiveUpdate, tapSyncUpdate } from './game-logic.js';
import { addPlayerUpdate } from './game-utils.js';

// ⚠️  databaseURL must match your Firebase Realtime Database URL.
// Verify at: Firebase Console → Realtime Database → Data tab (shown at top)
const firebaseConfig = {
  apiKey:            "AIzaSyCAjCEbofBw28Iw9nR4Ahko7RA8vPrvMNE",
  authDomain:        "bunco-60f5d.firebaseapp.com",
  databaseURL:       "https://bunco-60f5d-default-rtdb.firebaseio.com",
  projectId:         "bunco-60f5d",
  storageBucket:     "bunco-60f5d.firebasestorage.app",
  messagingSenderId: "306156652398",
  appId:             "1:306156652398:web:0031baa95c988c2bf2237f",
};

const app = initializeApp(firebaseConfig);
const db  = getDatabase(app);

// Bot simulator only (sim/): a localhost page opts into the local emulator.
// The hostname check keeps the live site on the real database regardless.
const emulatorPort = ['localhost', '127.0.0.1'].includes(globalThis.location?.hostname)
  && globalThis.localStorage?.getItem('bunco_db_emulator');
if (emulatorPort) connectDatabaseEmulator(db, '127.0.0.1', Number(emulatorPort));

// Automated browsers (Playwright e2e runs) mark what they create so the
// admin dashboard can leave it out of its stats.
const testTag = globalThis.navigator?.webdriver ? { isTest: true } : {};

// Logging helper
function logSend(path, data) {
  console.log(`[FB SEND] ${path}`, data);
}

function logReceive(path, data) {
  console.log(`[FB RECEIVE] ${path}`, data);
}

// ─── Game meta ───────────────────────────────────────────────

export async function createGame(code, hostDeviceId, numTables, ghostSlots) {
  const gameData = {
    meta: {
      tables: numTables,
      ghostSlots,
      currentRound: 0,
      gameCalledBy: null,
      hostDeviceId,
      createdAt: serverTimestamp(),
      ...testTag,
    },
    players: {},
    rounds: {},
  };
  logSend(`games/${code}`, gameData);
  await set(ref(db, `games/${code}`), gameData);
}

export async function getGame(code) {
  const snap = await get(ref(db, `games/${code}`));
  const result = snap.exists() ? snap.val() : null;
  logReceive(`games/${code}`, result);
  return result;
}

export function watchGame(code, callback) {
  const r = ref(db, `games/${code}`);
  onValue(r, snap => {
    const data = snap.val();
    logReceive(`games/${code}`, data);
    callback(data);
  });
  return () => off(r);
}

// ─── Players ─────────────────────────────────────────────────

/** @returns {Promise<string|null>} the new player's id, or null when the name is taken */
export async function addPlayer(code, name, isGhost = false) {
  const playersRef = ref(db, `games/${code}/players`);
  const playerId = push(playersRef).key;
  logSend(`games/${code}/players/${playerId}`, { name, isGhost });
  const result = await runTransaction(playersRef, current => addPlayerUpdate(current, playerId, name, isGhost));
  return result.committed ? playerId : null;
}

/** @returns {Promise<boolean>} false when someone else claimed the seat first */
export async function claimGhostSeat(code, playerId, name) {
  logSend(`games/${code}/players/${playerId}`, { name, isGhost: false });
  const result = await runTransaction(ref(db, `games/${code}/players/${playerId}`), current => ghostClaimUpdate(current, name));
  return result.committed && result.snapshot.exists();
}

// ─── Live scoring ─────────────────────────────────────────────

/**
 * Sends this phone's tap counts for its table (see tapSyncUpdate). getMine is
 * read each time the transaction runs, so a retry carries the latest count.
 */
export async function syncMyTaps(code, roundNumber, tableId, deviceId, getMine) {
  const path = `games/${code}/rounds/${roundNumber}/tables/${tableId}`;
  logSend(`${path}/taps/${deviceId}`, getMine());
  await runTransaction(ref(db, path), t => tapSyncUpdate(t, deviceId, getMine()));
}

export function watchTableScore(code, roundNumber, tableId, callback) {
  const r = ref(db, `games/${code}/rounds/${roundNumber}/tables/${tableId}`);
  onValue(r, snap => {
    const data = snap.val() || {};
    logReceive(`games/${code}/rounds/${roundNumber}/tables/${tableId}`, data);
    callback(data);
  });
  return () => off(r);
}

export function watchAllTableScores(code, roundNumber, callback) {
  const r = ref(db, `games/${code}/rounds/${roundNumber}/tables`);
  onValue(r, snap => {
    const data = snap.val() || {};
    logReceive(`games/${code}/rounds/${roundNumber}/tables`, data);
    callback(data);
  });
  return () => off(r);
}

// ─── Seating assignments ─────────────────────────────────────

export async function saveRoundAssignments(code, roundNumber, assignments) {
  logSend(`games/${code}/rounds/${roundNumber}/assignments`, assignments);
  await set(ref(db, `games/${code}/rounds/${roundNumber}/assignments`), assignments);
}

export async function getRoundAssignments(code, roundNumber) {
  const snap = await get(ref(db, `games/${code}/rounds/${roundNumber}/assignments`));
  const result = snap.exists() ? snap.val() : {};
  logReceive(`games/${code}/rounds/${roundNumber}/assignments`, result);
  return result;
}

// ─── Scoring ─────────────────────────────────────────────────

export async function updateTableScore(code, roundNumber, tableId, usScore, themScore) {
  const updateData = { usScore, themScore, submitted: false };
  logSend(`games/${code}/rounds/${roundNumber}/tables/${tableId}`, updateData);
  await update(ref(db, `games/${code}/rounds/${roundNumber}/tables/${tableId}`), updateData);
}

export async function submitTableScore(code, roundNumber, tableId, usScore, themScore) {
  const updateData = { usScore, themScore, submitted: true };
  logSend(`games/${code}/rounds/${roundNumber}/tables/${tableId}`, updateData);
  await update(ref(db, `games/${code}/rounds/${roundNumber}/tables/${tableId}`), updateData);
}

/**
 * A phone submits its table's live tally (see submitLiveUpdate).
 * @returns {Promise<{ usScore: number, themScore: number }>} what was recorded
 */
export async function submitLiveTableScore(code, roundNumber, tableId) {
  const path = `games/${code}/rounds/${roundNumber}/tables/${tableId}`;
  logSend(path, 'submit live score');
  const result = await runTransaction(ref(db, path), submitLiveUpdate);
  const { usScore = 0, themScore = 0 } = result.snapshot.val() || {};
  return { usScore, themScore };
}

export async function recordBunco(code, roundNumber, playerId, tableId) {
  const r = ref(db, `games/${code}/rounds/${roundNumber}/bunco/${tableId}`);
  logSend(`games/${code}/rounds/${roundNumber}/bunco/${tableId}`, { playerId, tableId });
  const result = await runTransaction(r, current =>
    buncoClaimUpdate(current, playerId, tableId, Date.now())
  );
  if (!result.committed) return false;
  // Legacy per-player shape (standings math, debug timeline) + the round call
  // ride together in one atomic multi-path update — a network drop after the
  // claim commits must not leave the claim locked with no credit and no call.
  const updateData = {
    [`rounds/${roundNumber}/buncos/${playerId}`]: 1,
    'meta/gameCalledBy': tableId,
  };
  logSend(`games/${code}`, updateData);
  try {
    await update(ref(db, `games/${code}`), updateData);
  } catch (err) {
    throw new Error('bunco-claim-sync-failed');
  }
  return true;
}

/**
 * Undoes a table's Bunco claim for the given round — clears the claim, the
 * legacy per-player counter it drove, and (only if this table was the one
 * that triggered it) the round-call banner. Correction only applies to the
 * current round's own live data; once a round advances its Bunco can no
 * longer be reached from the scoring view.
 */
export async function undoBunco(code, roundNumber, tableId) {
  const claimSnap = await get(ref(db, `games/${code}/rounds/${roundNumber}/bunco/${tableId}`));
  const claim = claimSnap.exists() ? claimSnap.val() : null;
  if (!claim) return; // nothing to undo

  const updateData = {
    [`rounds/${roundNumber}/bunco/${tableId}`]: null,
    [`rounds/${roundNumber}/buncos/${claim.playerId}`]: null,
  };
  logSend(`games/${code}`, updateData);
  await update(ref(db, `games/${code}`), updateData);

  const r = ref(db, `games/${code}/meta/gameCalledBy`);
  await runTransaction(r, current => uncallGameUpdate(current, tableId));
}

// ─── Game flow ───────────────────────────────────────────────

export async function callGame(code, tableId) {
  const updateData = { gameCalledBy: tableId };
  logSend(`games/${code}/meta`, updateData);
  await update(ref(db, `games/${code}/meta`), updateData);
}

let roundWrite = Promise.resolve();
// Pages that navigate on a round change wait on this, so leaving
// can't cut off the round's event write (#34)
export const roundWriteSettled = () => roundWrite.catch(() => {});

export function startRound(code, fromRound, toRound) {
  return (roundWrite = advanceRound(code, fromRound, toRound));
}

async function advanceRound(code, fromRound, toRound) {
  const r = ref(db, `games/${code}/meta/currentRound`);
  logSend(`games/${code}/meta/currentRound`, `transaction ${fromRound} → ${toRound}`);
  // applyLocally false: local listeners hear the new round only after the
  // server agrees, by which time roundWrite above is already set
  const result = await runTransaction(r, (current) => {
    if (current !== fromRound) return; // already advanced — abort
    return toRound;
  }, { applyLocally: false });
  if (result.committed) {
    // Only the device that won the advance logs it, in the same write
    const event = toRound === 7 ? { type: EVENT.GAME_ENDED } : { type: EVENT.ROUND_STARTED, round: toRound };
    const eventKey = push(ref(db, `games/${code}/events`)).key;
    await update(ref(db, `games/${code}`), {
      'meta/gameCalledBy': null,
      [`events/${eventKey}`]: { ...event, ts: Date.now() },
    });
  }
  return result.committed;
}

export async function initializeRoundTables(code, roundNumber, numTables) {
  const tables = {};
  for (let i = 1; i <= numTables; i++) {
    tables[i] = { liveUs: 0, liveThem: 0, submitted: false };
  }
  logSend(`games/${code}/rounds/${roundNumber}/tables`, tables);
  await set(ref(db, `games/${code}/rounds/${roundNumber}/tables`), tables);
}

// ─── Event log ───────────────────────────────────────────────

export const EVENT = Object.freeze({
  GAME_CREATED:    'game_created',
  PLAYER_JOINED:   'player_joined',
  GHOST_CLAIMED:   'ghost_claimed',
  SEATS_ASSIGNED:  'seats_assigned',
  ROUND_STARTED:   'round_started',
  GAME_CALLED:     'game_called',
  SCORE_SUBMITTED: 'score_submitted',
  BUNCO_RECORDED:  'bunco_recorded',
  BUNCO_UNDONE:    'bunco_undone',
  GAME_ENDED:      'game_ended',
  STANDINGS_SAVED: 'standings_saved',
  FIVE_ADDED:      'five_added',
  FIVE_UNDONE:     'five_undone',
});

export async function logEvent(code, type, payload = {}) {
  await push(ref(db, `games/${code}/events`), { type, ts: Date.now(), ...payload });
}

export function watchEvents(code, callback) {
  const r = ref(db, `games/${code}/events`);
  onValue(r, snap => callback(snap.val()));
  return () => off(r);
}

// ─── Origin analytics ───────────────────────────────────────

export async function logGameOrigin(code, origin) {
  logSend(`originAudits/${code}`, origin);
  await set(ref(db, `originAudits/${code}`), { ...origin, capturedAt: serverTimestamp() });
}

export async function getOriginAudits() {
  const snap = await get(ref(db, 'originAudits'));
  const result = snap.val() || {};
  logReceive('originAudits', `${Object.keys(result).length} records`);
  return result;
}

// ─── Quick Scorer sessions ─────────────────────────────────────
//
// The Quick Scorer (scorer.astro) has no game/code concept — each page
// load is an anonymous session. One record per session, started on load
// and refreshed by a heartbeat while the tab stays open, so duration is
// `lastSeenAt - startedAt`. See quick-scorer-tracking.js.

export async function startQuickScorerSession(origin = {}) {
  const sessionRef = push(ref(db, 'quickScorerSessions'));
  const id = sessionRef.key;
  const payload = { startedAt: serverTimestamp(), ...origin, ...testTag };

  logSend(`quickScorerSessions/${id}`, payload);
  await set(sessionRef, payload);
  return id;
}

export async function heartbeatQuickScorerSession(id) {
  const payload = { lastSeenAt: serverTimestamp() };
  logSend(`quickScorerSessions/${id}`, payload);
  await update(ref(db, `quickScorerSessions/${id}`), payload);
}

export async function getQuickScorerSessions(limit = 50) {
  const q = query(ref(db, 'quickScorerSessions'), orderByChild('startedAt'), limitToLast(limit));
  const snap = await get(q);
  const items = [];
  snap.forEach(child => {
    items.push({ id: child.key, ...child.val() });
  });
  logReceive(`quickScorerSessions (limit ${limit})`, `${items.length} items`);
  return items.reverse();
}

// ─── Feedback ────────────────────────────────────────────────

/**
 * Writes a feedback message and, optionally, the sender's contact info.
 * The two land in separate nodes sharing one push id: `feedback/` is
 * world-readable, `feedbackContacts/` is write-only and readable solely
 * from the Firebase Console.
 * @param {object} feedback - from buildFeedbackPayload().feedback
 * @param {string|null} contact - from buildFeedbackPayload().contact
 * @returns {Promise<string>} the shared push id
 */
export async function submitFeedback(feedback, contact = null) {
  const feedbackRef = push(ref(db, 'feedback'));
  const id = feedbackRef.key;

  logSend(`feedback/${id}`, feedback);
  await set(feedbackRef, { ...feedback, ...testTag, createdAt: serverTimestamp() });

  if (contact) {
    // Never log the value — this node exists precisely to keep it private.
    logSend(`feedbackContacts/${id}`, '[redacted]');
    await set(ref(db, `feedbackContacts/${id}`), {
      contact,
      createdAt: serverTimestamp(),
    });
  }

  return id;
}

/**
 * Reads recent feedback, newest first.
 * @param {number} limit
 * @returns {Promise<Array<object>>}
 */
export async function getFeedback(limit = 50) {
  const q = query(ref(db, 'feedback'), orderByChild('createdAt'), limitToLast(limit));
  const snap = await get(q);
  const items = [];
  snap.forEach(child => {
    items.push({ id: child.key, ...child.val() });
  });
  logReceive(`feedback (limit ${limit})`, `${items.length} items`);
  return items.reverse();
}

// ─── Admin ───────────────────────────────────────────────────

export async function getRecentGames(limit = 25) {
  const q = query(ref(db, 'games'), orderByChild('meta/createdAt'), limitToLast(limit));
  const snap = await get(q);
  const games = [];
  snap.forEach(child => {
    games.push({ code: child.key, ...child.val() });
  });
  logReceive(`games (recent, limit ${limit})`, `${games.length} games`);
  return games;
}
