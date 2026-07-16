// src/services/reviewService.js
import {
  collection,
  doc,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  getDoc,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
} from 'firebase/firestore';

// Read caps. Activity log and daily snapshots grow daily — without caps a
// long-time user could read thousands of docs on every Adventure Log open.
const MAX_DAILY_SNAPSHOTS = 365;       // ~1 year
const MAX_RECENT_SNAPSHOTS = 60;       // 2x default 30-day baseline window
const MAX_ACTIVITY_LOG_SCAN = 5000;    // Activity log full-scan ceiling
const MAX_DAY_ACTIVITY_EVENTS = 500;   // Per-day events ceiling
const MAX_ENCOUNTERS_PER_DAY = 100;
import { db } from './firebase/config';
import { getUserProfile } from './userService';
import { toDateString } from '../utils/dateHelpers';
import { withTimeout, AI_TIMEOUT_MS } from '../utils/fetchWithTimeout';
import { getAuthHeader } from './authToken';
import dayjs from 'dayjs';

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Returns a human-readable task age string for the AI prompt
// e.g. "created today", "created 3 days ago", "created 2 weeks ago"
const getTaskAgeLabel = (createdAt) => {
  if (!createdAt) return null;
  const created = createdAt.toDate ? createdAt.toDate() : new Date(createdAt);
  const now = new Date();
  const diffMs = now - created;
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return 'created today';
  if (diffDays === 1) return 'created yesterday';
  if (diffDays < 7) return `created ${diffDays} days ago`;
  if (diffDays < 14) return 'created about a week ago';
  if (diffDays < 30) return `created ${Math.floor(diffDays / 7)} weeks ago`;
  if (diffDays < 60) return 'created about a month ago';
  return `created ${Math.floor(diffDays / 30)} months ago`;
};

// ─── Encounters ──────────────────────────────────────────────────────────────

/**
 * Fetches all encounters for a given date.
 * @returns {Array} Array of encounter objects with id
 */
export const getEncountersForDate = async (userId, date) => {
  try {
    const ref = collection(db, 'users', userId, 'encounters');
    const q = query(ref, where('date', '==', date), orderBy('createdAt', 'asc'), limit(MAX_ENCOUNTERS_PER_DAY));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (error) {
    console.error('Error fetching encounters:', error);
    throw error;
  }
};

/**
 * Adds an encounter to the encounters subcollection.
 * @param {string} userId
 * @param {{ title: string, notes: string, date: string }} encounterData
 * @returns {string} The new document ID
 */
export const addEncounter = async (userId, encounterData) => {
  try {
    const ref = collection(db, 'users', userId, 'encounters');
    const docRef = await addDoc(ref, {
      title: encounterData.title,
      notes: encounterData.notes || '',
      date: encounterData.date,
      createdAt: serverTimestamp(),
    });
    return docRef.id;
  } catch (error) {
    console.error('Error adding encounter:', error);
    throw error;
  }
};

/**
 * Deletes an encounter by document ID.
 */
export const removeEncounter = async (userId, encounterId) => {
  try {
    const ref = doc(db, 'users', userId, 'encounters', encounterId);
    await deleteDoc(ref);
  } catch (error) {
    console.error('Error removing encounter:', error);
    throw error;
  }
};

// ─── Adventure Log ────────────────────────────────────────────────────────────

/**
 * Returns all daily snapshots for the user, ordered by date descending.
 * @returns {Array} Array of snapshot objects with date as key
 */
export const getAllDailySnapshots = async (userId) => {
  try {
    const ref = collection(db, 'users', userId, 'dailySnapshots');
    const q = query(ref, orderBy('date', 'desc'), limit(MAX_DAILY_SNAPSHOTS));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (error) {
    console.error('Error fetching daily snapshots:', error);
    throw error;
  }
};

/**
 * Returns up to `days` daily snapshots strictly before `beforeDate`.
 * Used to compute rolling averages for the AI prompt baseline.
 */
export const getRecentSnapshots = async (userId, beforeDate, days = 30) => {
  try {
    const startDate = dayjs(beforeDate).subtract(days, 'day').format('YYYY-MM-DD');
    const ref = collection(db, 'users', userId, 'dailySnapshots');
    const q = query(
      ref,
      where('date', '>=', startDate),
      where('date', '<', beforeDate),
      orderBy('date', 'desc'),
      limit(MAX_RECENT_SNAPSHOTS)
    );
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (error) {
    console.error('Error fetching recent snapshots:', error);
    throw error;
  }
};

const computeRollingAverages = (snapshots) => {
  if (!snapshots || snapshots.length < 3) return null;

  const count = snapshots.length;
  const avgMissions = Math.round((snapshots.reduce((s, d) => s + (d.missionsCompleted || 0), 0) / count) * 10) / 10;
  const avgXP = Math.round(snapshots.reduce((s, d) => s + (d.xpEarned || 0), 0) / count);

  // Aggregate totals to avoid days with no daily missions pulling the rate down
  const daysWithDailies = snapshots.filter(d => (d.dailyMissionsTotal || 0) > 0);
  let dailyMissionRate = null;
  if (daysWithDailies.length > 0) {
    const totalCompleted = daysWithDailies.reduce((s, d) => s + (d.dailyMissionsCompleted || 0), 0);
    const totalAssigned = daysWithDailies.reduce((s, d) => s + (d.dailyMissionsTotal || 0), 0);
    dailyMissionRate = Math.round((totalCompleted / totalAssigned) * 100);
  }

  // Count how many days each skill appears (Set per day avoids one busy day dominating)
  const skillDayCount = {};
  snapshots.forEach(d => {
    if (Array.isArray(d.skillsUsed)) {
      const seen = new Set();
      d.skillsUsed.forEach(skill => {
        if (skill.name && !seen.has(skill.name)) {
          skillDayCount[skill.name] = (skillDayCount[skill.name] || 0) + 1;
          seen.add(skill.name);
        }
      });
    }
  });
  const topSkills = Object.entries(skillDayCount)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([name]) => name);

  return { count, avgMissions, avgXP, dailyMissionRate, topSkills };
};

/**
 * Returns dates that have activity log entries but no daily snapshot.
 * Used to show placeholder cards in the Adventure Log.
 * @returns {Array} Array of { date, missionCount } objects, sorted by date desc
 */
export const getDatesWithActivity = async (userId) => {
  try {
    const logRef = collection(db, 'users', userId, 'activityLog');
    const q = query(logRef, where('type', '==', 'mission_completed'), limit(MAX_ACTIVITY_LOG_SCAN));
    const snap = await getDocs(q);

    // Aggregate mission counts per date
    const dateCounts = {};
    snap.docs.forEach(d => {
      const { date } = d.data();
      if (date) dateCounts[date] = (dateCounts[date] || 0) + 1;
    });

    // Fetch existing snapshots to exclude those dates
    const snapshotRef = collection(db, 'users', userId, 'dailySnapshots');
    const snapshotSnap = await getDocs(query(snapshotRef, limit(MAX_DAILY_SNAPSHOTS)));
    const snapshotDates = new Set(snapshotSnap.docs.map(d => d.id));

    const today = new Date().toISOString().slice(0, 10);

    // Return only past dates without snapshots, sorted descending
    return Object.entries(dateCounts)
      .filter(([date]) => !snapshotDates.has(date) && date < today)
      .map(([date, missionCount]) => ({ date, missionCount }))
      .sort((a, b) => b.date.localeCompare(a.date));
  } catch (error) {
    console.error('Error fetching dates with activity:', error);
    throw error;
  }
};

// ─── Snapshot Read / Write Helpers ───────────────────────────────────────────

/**
 * Returns the saved snapshot for a given date, or null if none exists.
 */
export const getDailySnapshot = async (userId, dateString) => {
  try {
    const ref = doc(db, 'users', userId, 'dailySnapshots', dateString);
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  } catch (error) {
    console.error('Error fetching daily snapshot:', error);
    throw error;
  }
};

/**
 * Saves the user's edited story text back to the snapshot doc.
 * Sets userEditedStory so generateDailySnapshot can preserve it on rebuild.
 */
export const updateSnapshotStory = async (userId, dateString, storyText) => {
  try {
    const ref = doc(db, 'users', userId, 'dailySnapshots', dateString);
    await updateDoc(ref, {
      userEditedStory: storyText,
      userEditedStoryAt: serverTimestamp(),
    });
  } catch (error) {
    console.error('Error updating snapshot story:', error);
    throw error;
  }
};

// ─── Activity Log ─────────────────────────────────────────────────────────────

/**
 * Writes a single event to the activity log.
 * Called from completeMission in missionService.js.
 *
 * @param {string} userId
 * @param {object} missionData - The mission document data (before completion update)
 * @param {object} completionResult - Return value from completeMission:
 *   { xpAwarded, leveledUp, newLevel, skillLeveledUp, skillName, newSkillLevel }
 */
export const logActivityEvent = async (userId, missionData, completionResult) => {
  try {
    const logRef = collection(db, 'users', userId, 'activityLog');
    const today = toDateString(new Date());

    // Look up daily config to determine if this mission is a daily mission.
    // isDailyMission is computed, not stored on mission documents, so we
    // check the config directly rather than trusting missionData.isDailyMission.
    let isDailyMission = false;
    try {
      const configRef = doc(db, 'users', userId, 'dailyMissions', 'config');
      const configSnap = await getDoc(configRef);
      if (configSnap.exists()) {
        const config = configSnap.data();
        isDailyMission = config.setForDate === today &&
          Array.isArray(config.missionIds) &&
          config.missionIds.includes(missionData.id);
      }
    } catch (configError) {
      // Non-fatal — isDailyMission stays false
      console.warn('Could not read daily config for activity log:', configError);
    }

    let questTitle = null;
    if (missionData.questId) {
      try {
        const { getQuest } = await import('./questService');
        const quest = await getQuest(userId, missionData.questId);
        questTitle = quest?.title || null;
      } catch (questError) {
        console.warn('Could not read quest title for activity log:', questError);
      }
    }

    await addDoc(logRef, {
      type: 'mission_completed',
      date: today,
      timestamp: serverTimestamp(),

      // Mission context
      missionId: missionData.id,
      missionTitle: missionData.title || 'Untitled Mission',
      missionDescription: missionData.description || null,
      difficulty: missionData.difficulty || 'easy',
      isDailyMission,
      missionCreatedAt: missionData.createdAt || null,
      xpEarned: completionResult.xpAwarded || 0,
      // spAwarded comes from completionResult (current code path).
      // Fall back to legacy spReward for completions that predate spAwarded.
      spEarned: completionResult.spAwarded ?? missionData.spReward ?? 0,
      skillName: missionData.skill || null,

      // Quest context
      questId: missionData.questId || null,
      questTitle: questTitle,

      // Tutorial provenance — tutorial mission completions are excluded from
      // most achievement counters (count-based, daily-sweep, quirky) so the
      // tutorial doesn't pad milestones. Only training_grounds_complete relies
      // on the tutorial quest itself.
      isTutorial: !!missionData.tutorialStep,

      // Level-up events
      leveledUp: completionResult.leveledUp || false,
      newLevel: completionResult.newLevel || null,
      skillLeveledUp: completionResult.skillLeveledUp || false,
      newSkillLevel: completionResult.newSkillLevel || null,
      skillLevelUpName: completionResult.skillName || null,
    });
  } catch (error) {
    // Logging failure should never break the completion flow
    console.error('Error logging activity event:', error);
  }
};

// ─── Daily Snapshot ───────────────────────────────────────────────────────────

/**
 * Builds (or rebuilds) the daily snapshot for a given date.
 * Queries the activity log, aggregates stats, fetches current profile,
 * fetches encounters, generates the AI story, and writes the snapshot document.
 *
 * @param {string} userId
 * @param {string} dateString - 'YYYY-MM-DD', defaults to today
 * @param {string} displayName - Used in the AI story prompt
 * @returns {object} The snapshot data that was written
 */
export const generateDailySnapshot = async (userId, dateString, displayName, { forceNewStory = false, storyStyle = 'balanced' } = {}) => {
  try {
  const date = dateString || toDateString(new Date());

  // 1. Fetch all activity log events for this date
  const logRef = collection(db, 'users', userId, 'activityLog');
  const q = query(
    logRef,
    where('date', '==', date),
    where('type', '==', 'mission_completed'),
    orderBy('timestamp', 'asc'),
    limit(MAX_DAY_ACTIVITY_EVENTS)
  );
  const snapshot = await getDocs(q);
  const events = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

  // 2. Build completed missions list (the rich data fed to the AI)
  const completedMissions = events.map(event => ({
    missionId: event.missionId,
    title: event.missionTitle,
    description: event.missionDescription || null,
    difficulty: event.difficulty,
    isDailyMission: event.isDailyMission,
    skillName: event.skillName || null,
    xpEarned: event.xpEarned || 0,
    spEarned: event.spEarned || 0,
    questTitle: event.questTitle || null,
    taskAge: getTaskAgeLabel(event.missionCreatedAt),
  }));

  // 3. Aggregate stats
  const missionsCompleted = events.length;
  const xpEarned = events.reduce((sum, e) => sum + (e.xpEarned || 0), 0);
  const spEarned = events.reduce((sum, e) => sum + (e.spEarned || 0), 0);

  // Daily missions completed today — read from activity log events
  const dailyMissionsCompleted = events.filter(e => e.isDailyMission).length;

  // For dailyMissionsTotal: read the daily config directly.
  // Total = missions in today's config that were completed today
  //       + missions in today's config that are still active (not yet done).
  // This is flexible — no penalty if life got in the way.
  let dailyMissionsTotal = dailyMissionsCompleted; // fallback: at least as many as completed
  try {
    const configRef = doc(db, 'users', userId, 'dailyMissions', 'config');
    const configSnap = await getDoc(configRef);
    if (configSnap.exists()) {
      const config = configSnap.data();
      if (config.setForDate === date && Array.isArray(config.missionIds)) {
        dailyMissionsTotal = config.missionIds.length;
      }
    }
  } catch (configError) {
    console.warn('Could not read daily config for snapshot:', configError);
  }

  // Skills used today
  const skillMap = {};
  events.forEach(e => {
    if (e.skillName) {
      if (!skillMap[e.skillName]) {
        skillMap[e.skillName] = { name: e.skillName, spEarned: 0, missionsCompleted: 0 };
      }
      skillMap[e.skillName].spEarned += e.spEarned || 0;
      skillMap[e.skillName].missionsCompleted += 1;
    }
  });
  const skillsUsed = Object.values(skillMap);

  // Quests advanced today
  const questMap = {};
  events.forEach(e => {
    if (e.questId) {
      if (!questMap[e.questId]) {
        questMap[e.questId] = {
          questId: e.questId,
          questTitle: e.questTitle || 'Unnamed Quest',
          missionsCompleted: 0,
        };
      }
      questMap[e.questId].missionsCompleted += 1;
    }
  });
  const questsAdvanced = Object.values(questMap);

  // Level-up events
  const levelUps = events
    .filter(e => e.leveledUp && e.newLevel)
    .map(e => ({ newLevel: e.newLevel }));

  const skillLevelUps = events
    .filter(e => e.skillLeveledUp && e.newSkillLevel)
    .map(e => ({ skillName: e.skillLevelUpName, newLevel: e.newSkillLevel }));

  // 4. Current profile state (snapshot at time of review)
  const profile = await getUserProfile(userId);

  // 5. Check for existing snapshot — preserve user-edited story, and reuse AI story unless forced
  let existingUserStory = null;
  let existingAiStory = null;
  let existingAiStoryGeneratedAt = null;
  try {
    const existingSnap = await getDoc(doc(db, 'users', userId, 'dailySnapshots', date));
    if (existingSnap.exists()) {
      const existingData = existingSnap.data();
      existingUserStory = existingData.userEditedStory ?? null;
      existingAiStory = existingData.aiStory ?? null;
      existingAiStoryGeneratedAt = existingData.aiStoryGeneratedAt ?? null;
    }
  } catch { /* non-fatal */ }

  // 6. Fetch encounters for this date
  let encounters = [];
  try {
    encounters = await getEncountersForDate(userId, date);
  } catch { /* non-fatal — story still generates without encounters */ }

  // 6a. Fetch rolling averages and recent stories from prior 30 snapshots (non-fatal)
  let rollingAverages = null;
  let previousStories = null;
  try {
    const recentSnapshots = await getRecentSnapshots(userId, date, 30);
    rollingAverages = computeRollingAverages(recentSnapshots);
    const recentWithStory = recentSnapshots
      .filter(s => s.userEditedStory || s.aiStory)
      .slice(0, 3);
    if (recentWithStory.length > 0) {
      previousStories = recentWithStory
        .map((s, i) => `${i + 1}. "${s.userEditedStory || s.aiStory}"`)
        .join('\n');
    }
  } catch (err) {
    console.warn('Could not fetch rolling averages:', err);
  }

  // 7. Generate the AI story
  const storyData = {
    displayName: displayName || profile?.displayName || 'You',
    completedMissions,
    dailyMissionsCompleted,
    dailyMissionsTotal,
    allDailyMissionsDone: dailyMissionsTotal > 0 && dailyMissionsCompleted === dailyMissionsTotal,
    xpEarned,
    levelUps,
    skillLevelUps,
    skillsUsed,
    questsAdvanced,
    encounters,
    rollingAverages,
    storyStyle,
    previousStories,
  };

  // Reuse existing story unless forced or none exists yet
  let aiStory = (!forceNewStory && existingAiStory) ? existingAiStory : null;
  let aiStoryGeneratedAt = (!forceNewStory && existingAiStory) ? existingAiStoryGeneratedAt : null;

  if ((events.length > 0 || encounters.length > 0) && (forceNewStory || !existingAiStory)) {
    try {
      aiStory = await withTimeout(generateDailyStory(storyData), AI_TIMEOUT_MS);
      aiStoryGeneratedAt = new Date().toISOString();
    } catch (error) {
      console.error('Error generating daily story:', error);
      // Snapshot still saves without story — user can retry
    }
  }

  // 7. Build and write the snapshot document
  const snapshotData = {
    date,
    generatedAt: serverTimestamp(),

    missionsCompleted,
    xpEarned,
    spEarned,

    dailyMissionsCompleted,
    dailyMissionsTotal,
    allDailyMissionsDone: dailyMissionsTotal > 0 && dailyMissionsCompleted === dailyMissionsTotal,

    skillsUsed,
    questsAdvanced,
    questsCompleted: [], // future: detect quest completions from events

    levelUps,
    skillLevelUps,

    levelAtEndOfDay: profile?.level || 1,
    totalXPAtEndOfDay: profile?.totalXP || 0,

    completedMissions, // full list for future use and AI re-generation

    aiStoryGenerated: aiStory !== null,
    aiStory,
    aiStoryGeneratedAt,

    // Preserve user's edited story text across rebuilds
    userEditedStory: existingUserStory ?? null,
  };

  const snapshotRef = doc(db, 'users', userId, 'dailySnapshots', date);
  await setDoc(snapshotRef, snapshotData);

  return snapshotData;
  } catch (error) {
    console.error('Error generating daily snapshot:', error);
    throw error;
  }
};

// Signal the daily review tutorial watcher that the user has finished the
// review (i.e. tapped Done from the summary). Fire-and-forget; no-op when
// no active tutorial quest matches. The watcher used to fire from inside
// generateDailySnapshot, but the snapshot is auto-generated the moment the
// user reaches the summary step — which is too early to honestly call the
// review "submitted." Wiring it to the Done click matches user intent.
export const markDailyReviewSubmitted = (userId) => {
  (async () => {
    try {
      const { completeTutorialStepIfActive } = await import('./tutorialService');
      const { TUTORIAL_STEPS } = await import('../data/tutorialQuest');
      completeTutorialStepIfActive(userId, TUTORIAL_STEPS.FIRST_DAILY_REVIEW);
    } catch { /* noop */ }
  })();
};

// ─── AI Story Generation ──────────────────────────────────────────────────────

/**
 * Calls the Anthropic API to generate a daily story entry.
 * Takes the aggregated snapshot data and returns a story string.
 *
 * @param {object} data - Aggregated day data
 * @returns {string} The generated story text
 */
export const generateDailyStory = async (data) => {
  try {
  const {
    displayName,
    completedMissions,
    dailyMissionsCompleted,
    dailyMissionsTotal,
    allDailyMissionsDone,
    xpEarned,
    levelUps,
    skillLevelUps,
    questsAdvanced,
    encounters = [],
    rollingAverages = null,
    storyStyle = 'balanced',
    previousStories = null,
  } = data;

  // Build mission list for prompt — task age is the key signal for the AI
  const missionLines = completedMissions.map(m => {
    const parts = [
      `"${m.title}"`,
      m.description ? ` — ${m.description}` : '',
      ` (${m.difficulty}`,
      m.isDailyMission ? ', daily mission' : '',
      m.skillName ? `, ${m.skillName} skill` : '',
      m.questTitle ? `, part of "${m.questTitle}"` : '',
      m.taskAge && m.taskAge !== 'created today' ? `, ${m.taskAge}` : '',
      ')',
    ];
    return parts.join('');
  });

  // Notable events — level ups, skill ups, all dailies done
  const events = [];
  if (levelUps.length > 0) {
    events.push(`Reached level ${levelUps[levelUps.length - 1].newLevel}.`);
  }
  skillLevelUps.forEach(s => {
    events.push(`${s.skillName} skill reached level ${s.newLevel}.`);
  });
  if (allDailyMissionsDone && dailyMissionsTotal > 0) {
    events.push(`Completed all ${dailyMissionsTotal} daily missions.`);
  }

  const difficultyBreakdown = completedMissions.reduce((acc, m) => {
    acc[m.difficulty] = (acc[m.difficulty] || 0) + 1;
    return acc;
  }, {});
  const hardCount = difficultyBreakdown.hard || 0;

  const encounterLines = encounters.map(e =>
    e.notes ? `- "${e.title}" — ${e.notes}` : `- "${e.title}"`
  );

  let baselineBlock = '';
  if (rollingAverages) {
    const { count, avgMissions, avgXP, dailyMissionRate, topSkills } = rollingAverages;
    const lines = [
      `- Typical day: ${avgMissions} missions (today: ${completedMissions.length}), ${avgXP} XP (today: ${xpEarned})`,
    ];
    if (dailyMissionRate !== null) {
      lines.push(`- Daily mission completion rate (last ${count} days): ${dailyMissionRate}%`);
    }
    if (topSkills.length > 0) {
      lines.push(`- Most practiced skill areas: ${topSkills.join(', ')}`);
    }
    baselineBlock = `Baseline context (last ${count} days of data):\n${lines.join('\n')}`;
  }

  const userPrompt = `
Here is the raw data for today's story entry:

Missions completed (${completedMissions.length} total, ${hardCount} hard):
${missionLines.join('\n')}

Daily missions: ${dailyMissionsCompleted} of ${dailyMissionsTotal} completed
${events.length > 0 ? `\nNotable:\n${events.join('\n')}` : ''}
${encounterLines.length > 0 ? `\nUnexpected encounters:\n${encounterLines.join('\n')}` : ''}
${baselineBlock ? `\n${baselineBlock}` : ''}

Write the entry.`.trim();

  const systemPromptByStyle = {
    'balanced': `You write the daily story for a mom whose life is framed as an RPG. Her tasks are "missions," her projects are "quests," her home is her base. You are recording her day — not informing her of what happened, because she was there.

Write in a voice inspired by Terry Pratchett: warm, specific, a little wry. Take mundane things seriously. Embellishment is welcome; clever is welcome. If a line is clever but not true, cut it.

Describe what happened. Don't claim anything about what it means, what she felt, what she's built toward, or what she's finally achieved. Let the facts speak. If a day had a lot in it, say so. If it was ordinary, describe the ordinary.

Vary how you open — lead with a task, an observation about time or habit, an encounter. Don't use "quietly," "finally," "at last," or other words that announce significance. Don't use words like "delicate," "earned," "threshold," or "accumulation" — these are tells. Describe instead of narrating meaning.

Avoid guessing: Never infer relationships, family connections, or people's identities beyond what's in the data. If a task mentions names or details that seem personal, use them exactly as given—don't fill in backstory or relationships.

${previousStories ? `Here are the last several daily stories you have written for this player:

${previousStories}

Do not reuse the opening structure, central metaphor, or dominant image from any of these entries. If one opened with time, open with something else. If one used a specific image, find a different one.` : ''}

Rules:
- 3–5 sentences
- Second person ("You...")
- No exclamation points
- Never use the word "adventurer"
- No words that narrate emotional state or impose narrative meaning
- Under 120 words`,

    'high-fantasy': `You write the daily story for a hero of the realm. Her tasks are missions; her projects are quests; her home is her base. You are the keeper of her saga—recording the day's deeds for a chronicle of her life.

Write in a voice inspired by Patrick Rothfuss: lush, epic, precise. Treat her tasks as real work of consequence. The tone is that of a scribe recording real deeds, not a voice narrating her internal state.

Describe what happened and what she accomplished. Don't claim what it means or what it says about her character. Don't use "quietly," "finally," "threshold," "resolved"—these announce meaning instead of showing. Embellish the tasks and her deeds, not her feelings.

Fantasy tropes are welcome here—magic, epic framing of mundane work, grand language for ordinary things. But keep it grounded in what she actually did, not in claims about her journey or growth.

Avoid guessing: Never infer relationships, family connections, or people's identities beyond what's in the data. If a task mentions names or details, use them as given—don't create backstory.

Rules:
- 3–5 sentences
- Second person ("You...")
- No exclamation points
- Never use the word "adventurer"
- Embellish the deeds, not the emotional arc
- No words that claim meaning or narrate inner state
- Under 120 words`,

    'plain': `You write a brief daily entry for a mom reviewing her day. No RPG framing. Tasks are tasks. Projects are projects.

Channel Truman Capote: cool, precise, observational. Short declarative sentences. One true detail that stands for the day. No arc, no warmth performed—just what happened, stated plainly.

Don't claim what anything means. Don't say things happened "finally" or "at last." Don't explain what her work built toward or what it cost. Just describe: what did she do, what did she complete, what was the shape of the day.

Avoid guessing: Never infer relationships, family connections, or people's identities beyond what's in the data. Use names and details exactly as given. Don't create story around them.

Rules:
- 2–3 sentences maximum
- Second person ("You...")
- No exclamation points
- No RPG framing or game metaphors
- No literary flourishes—plainness is the style
- No words that narrate meaning or emotion
- Under 60 words`,
  };
  const systemPrompt = systemPromptByStyle[storyStyle] ?? systemPromptByStyle['balanced'];

  const authHeader = await getAuthHeader();
  const response = await fetch('/api/anthropic', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...authHeader,
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 1000,
      system: systemPrompt,
      messages: [
        { role: 'user', content: userPrompt }
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic API error: ${response.status}`);
  }

  const result = await response.json();
  const textBlock = result.content?.find(block => block.type === 'text');
  if (!textBlock) throw new Error('No text in API response');

  return textBlock.text.trim();
  } catch (error) {
    console.error('Error generating daily story:', error);
    throw error;
  }
};
