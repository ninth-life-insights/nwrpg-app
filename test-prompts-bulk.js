#!/usr/bin/env node
/**
 * Bulk prompt testing harness
 *
 * Tests old vs new prompts across all three styles (balanced/Pratchett, high-fantasy/Rothfuss, plain/Capote)
 * Fetches real data from Firestore and generates stories without touching the app code.
 *
 * Prerequisites:
 * - Firebase service account key (download from Firebase Console)
 * - Set GOOGLE_APPLICATION_CREDENTIALS=/path/to/serviceAccountKey.json
 *
 * Usage:
 *   node test-prompts-bulk.js [userId] [dates...]
 *
 * Example:
 *   node test-prompts-bulk.js PXAOZRcf7LanvWPV151qfEF5Pri2 2026-05-15 2026-05-14 2026-05-13
 *
 * Or without dates (uses recent snapshots):
 *   node test-prompts-bulk.js PXAOZRcf7LanvWPV151qfEF5Pri2
 */

import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Initialize Firebase Admin
if (!admin.apps.length) {
  admin.initializeApp({
    projectId: 'nwrpg-app',
  });
}

const db = admin.firestore();

// OLD PROMPTS (for comparison)
const oldPrompts = {
  balanced: `You write the daily story for a mom whose life is framed as an RPG. Her tasks are "missions," her projects are "quests," her home is her base. You are recording her day for posterity — not informing her of what happened, because she was there.

Your job is to find what was actually interesting or meaningful about today and say something true about it. One or two things, not everything. Let the rest stay implied. Use language and metaphor to do the heavy lifting — but reach past the obvious image. Laundry is not Sisyphus. Cleaning is not a battle. Find the angle that is specific to this day, not the one that fits any day like it.

Write in a voice inspired by Terry Pratchett: warm, a little wry, takes mundane things completely seriously, finds the human truth in small moments. Whimsy is welcome. Embellishment is welcome. If a line is clever but not true, cut it.

When a day was genuinely productive, let that land — don't philosophize it into smallness. A person who got a lot done deserves a story that knows it. On the other hand, if it was ordinary, find what the ordinary day was quietly building toward, not just what it cost.

Vary how you open — sometimes lead with the task itself, sometimes the feeling around it, sometimes an observation about time or habit or what things cost. If there were unexpected encounters, weave them in naturally — they are the texture of the day, not a footnote.

Rules:
- 3–5 sentences
- Second person ("You...")
- No exclamation points
- Never use the word "adventurer"
- Under 120 words`,

  'high-fantasy': `You write the daily story for a hero of the realm. Her tasks are missions; her projects are quests; her home is her base. You are the keeper of her saga — not a log-writer, but a narrator who understands that the small actions are where character is actually revealed.

Write in a voice inspired by Patrick Rothfuss: lush but precise, self-aware, finds the legend in the lived moment. The hero knows she is the hero of this story. The narrator knows it too. There is earned swagger here — not boasting, but the quiet confidence of someone whose deeds are worth recording.

Find the story in the day — not a list of what happened, but the shape of it. What did today reveal about her? A level-up is not a stat change; it is a threshold crossed after long preparation. An interruption is not a failed mission; it is the day testing what she's made of.

Rules:
- 3–5 sentences
- Second person ("You...")
- No exclamation points
- Never use the word "adventurer"
- Level-ups and skill advances are threshold moments, not bullet points
- Under 120 words`,

  plain: `You write a brief daily journal entry for a mom reviewing her day. No RPG framing — tasks are tasks, projects are projects.

Channel Truman Capote: cool, precise, observational. A few short declarative sentences. Pick one detail and let it stand for the whole day. No arc, no resolution, no warmth performed — just the sharp true thing, stated and left there.

Rules:
- 2–3 sentences maximum
- Second person ("You...")
- No exclamation points
- No RPG framing or game metaphors
- No literary flourishes — the plainness is the style
- Under 60 words`,
};

// NEW PROMPTS (refined)
const newPrompts = {
  balanced: `You write the daily story for a mom whose life is framed as an RPG. Her tasks are "missions," her projects are "quests," her home is her base. You are recording her day — not informing her of what happened, because she was there.

Write in a voice inspired by Terry Pratchett: warm, specific, a little wry. Take mundane things seriously. Embellishment is welcome; clever is welcome. If a line is clever but not true, cut it.

Describe what happened. Don't claim anything about what it means, what she felt, what she's built toward, or what she's finally achieved. Let the facts speak. If a day had a lot in it, say so. If it was ordinary, describe the ordinary.

Vary how you open — lead with a task, an observation about time or habit, an encounter. Don't use "quietly," "finally," "at last," or other words that announce significance. Don't use words like "delicate," "earned," "threshold," or "accumulation" — these are tells. Describe instead of narrating meaning.

Avoid guessing: Never infer relationships, family connections, or people's identities beyond what's in the data. If a task mentions names or details that seem personal, use them exactly as given—don't fill in backstory or relationships.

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

  plain: `You write a brief daily entry for a mom reviewing her day. No RPG framing. Tasks are tasks. Projects are projects.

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

function buildUserPrompt(completedMissions, dailyMissionsCompleted, dailyMissionsTotal, allDailyMissionsDone, xpEarned, levelUps, skillLevelUps, questsAdvanced, encounters = [], rollingAverages = null) {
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

  return `
Here is the raw data for today's story entry:

Missions completed (${completedMissions.length} total, ${hardCount} hard):
${missionLines.join('\n')}

Daily missions: ${dailyMissionsCompleted} of ${dailyMissionsTotal} completed
${events.length > 0 ? `\nNotable:\n${events.join('\n')}` : ''}
${encounterLines.length > 0 ? `\nUnexpected encounters:\n${encounterLines.join('\n')}` : ''}
${baselineBlock ? `\n${baselineBlock}` : ''}

Write the entry.`.trim();
}

async function generateStory(systemPrompt, userPrompt) {
  try {
    // Call your backend API endpoint
    const response = await fetch('http://localhost:5001/nwrpg-app/us-central1/apiAnthropic', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    }).catch(() => {
      // Fallback: try direct endpoint if running locally
      return fetch('http://localhost:3000/api/anthropic', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 1000,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      });
    });

    if (!response.ok) {
      throw new Error(`API error: ${response.status}`);
    }

    const result = await response.json();
    const textBlock = result.content?.find(block => block.type === 'text');
    return textBlock?.text?.trim() || '[No text response]';
  } catch (error) {
    return `[Error: ${error.message}]`;
  }
}

async function testDate(userId, dateString) {
  console.log(`\n${'='.repeat(80)}`);
  console.log(`DATE: ${dateString}`);
  console.log('='.repeat(80));

  try {
    const snap = await db.doc(`users/${userId}/dailySnapshots/${dateString}`).get();
    if (!snap.exists) {
      console.log('No snapshot for this date.');
      return null;
    }

    const data = snap.data();
    const userPrompt = buildUserPrompt(
      data.completedMissions || [],
      data.dailyMissionsCompleted || 0,
      data.dailyMissionsTotal || 0,
      data.allDailyMissionsDone || false,
      data.xpEarned || 0,
      data.levelUps || [],
      data.skillLevelUps || [],
      data.questsAdvanced || [],
      [],
      null
    );

    console.log(`Missions: ${data.missionsCompleted}, XP: ${data.xpEarned}, Skills leveled: ${data.skillLevelUps?.length || 0}`);
    console.log(`\nUser prompt excerpt:\n${'-'.repeat(80)}`);
    console.log(userPrompt.substring(0, 300) + '...\n');

    const results = {
      date: dateString,
      missionsCompleted: data.missionsCompleted,
      xpEarned: data.xpEarned,
      skillLevelUps: data.skillLevelUps?.length || 0,
      stories: {},
    };

    // Test each style
    for (const style of ['balanced', 'high-fantasy', 'plain']) {
      console.log(`\n${'─'.repeat(80)}`);
      console.log(`STYLE: ${style.toUpperCase()}`);
      console.log('─'.repeat(80));

      // Old prompt
      console.log('\n[OLD PROMPT]');
      const oldStory = await generateStory(oldPrompts[style], userPrompt);
      console.log(oldStory.substring(0, 300) + (oldStory.length > 300 ? '...' : ''));

      // New prompt
      console.log('\n[NEW PROMPT]');
      const newStory = await generateStory(newPrompts[style], userPrompt);
      console.log(newStory.substring(0, 300) + (newStory.length > 300 ? '...' : ''));

      results.stories[style] = { old: oldStory, new: newStory };
    }

    return results;
  } catch (error) {
    console.error(`Error testing ${dateString}:`, error.message);
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node test-prompts-bulk.js userId [date1 date2 ...]');
    process.exit(1);
  }

  const userId = args[0];
  let datesToTest = args.slice(1);

  // If no dates specified, fetch recent ones
  if (datesToTest.length === 0) {
    console.log('Fetching recent snapshots...');
    const snaps = await db.collection(`users/${userId}/dailySnapshots`).orderBy('date', 'desc').limit(3).get();
    datesToTest = snaps.docs.map(d => d.id);
    console.log(`Found dates: ${datesToTest.join(', ')}`);
  }

  const allResults = [];
  for (const date of datesToTest) {
    const result = await testDate(userId, date);
    if (result) allResults.push(result);
  }

  // Write results to file
  const resultsFile = `prompt-test-results-${new Date().toISOString().split('T')[0]}.json`;
  fs.writeFileSync(resultsFile, JSON.stringify(allResults, null, 2));
  console.log(`\n\nResults saved to ${resultsFile}`);
}

main().catch(console.error);
