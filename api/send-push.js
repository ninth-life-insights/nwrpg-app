// POST /api/send-push
//
// Two modes, both gated by the `x-cron-secret` header (must match CRON_SECRET):
//
//   • Test:      body { uid } → sends a single test push to that user's
//                subscriptions. Handy for verifying the pipe end-to-end.
//   • Scheduled: no uid → the real run. Called every ~15 min by an external
//                cron. For every user with a subscription, it checks each
//                enabled notification type against the user's LOCAL time (via
//                their stored IANA timezone) and sends personalized reminders
//                that are due, deduped to once per type per local day.
//
// Timing rule (drift-proof): a type fires when local-now ≥ its slot time today
// AND it hasn't already fired today (lastSent[type] !== localToday). If a cron
// tick is missed, the next one still catches it — late, never doubled.
import webpush from 'web-push';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { getDb } from './_firebaseAdmin.js';

dayjs.extend(utc);
dayjs.extend(timezone);

const vapidReady = Boolean(process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE);
if (vapidReady) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:cat@ninthlifeinsights.com',
    process.env.VAPID_PUBLIC,
    process.env.VAPID_PRIVATE
  );
}

// Fallback timezone for the rare user with no tz on record (shouldn't happen —
// enablePushForUser saves it — but we never want to crash the whole run).
const DEFAULT_TZ = 'America/New_York';
const DAILY_TARGET = 3;
const DUE_TODAY_HOUR = 9; // fixed 9am local, matching the old client behavior

// How long after a slot time we'll still send. Wide enough to absorb missed
// cron ticks / short downtime, but narrow enough that a morning nudge can't
// arrive in the evening — e.g. opting in at 3pm must NOT backfire the 8am
// "plan your day" alert.
const CATCHUP_WINDOW_MIN = 120;

// Current time in the user's zone, tolerant of a bad/blank tz string so one
// malformed profile can't throw the whole run off. Returns a dayjs object.
function localNow(tz) {
  try {
    return dayjs().tz(tz || DEFAULT_TZ);
  } catch {
    return dayjs().tz(DEFAULT_TZ);
  }
}

// Send one payload to every subscription a user has; prune dead endpoints.
async function sendToUserSubs(db, uid, payloadObj) {
  const subsSnap = await db
    .collection('users').doc(uid)
    .collection('pushSubscriptions').get();
  if (subsSnap.empty) return { sent: 0, pruned: 0 };

  const payload = JSON.stringify(payloadObj);
  let sent = 0;
  let pruned = 0;
  await Promise.all(subsSnap.docs.map(async (docSnap) => {
    const sub = docSnap.data();
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
      sent += 1;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await docSnap.ref.delete();
        pruned += 1;
      } else {
        console.error('web-push send failed:', err.statusCode, err.body);
      }
    }
  }));
  return { sent, pruned };
}

// "Plan your day" — reads today's daily-mission count to pick the message,
// mirroring the original client alert exactly (always sends).
async function buildPlanPayload(db, uid, localToday) {
  const cfg = await db.collection('users').doc(uid)
    .collection('dailyMissions').doc('config').get();
  const data = cfg.exists ? cfg.data() : null;
  const count = (data && data.setForDate === localToday && Array.isArray(data.missionIds))
    ? data.missionIds.length : 0;
  if (count === 0) {
    return {
      title: 'Ready to plan your day?',
      body: 'Your next mission awaits',
      url: '/edit-daily-missions',
      tag: 'plan-your-day',
    };
  }
  if (count < DAILY_TARGET) {
    return {
      title: 'Ready to adventure?',
      body: `${count} of ${DAILY_TARGET} daily missions set`,
      url: '/edit-daily-missions',
      tag: 'plan-your-day',
    };
  }
  return {
    title: 'Ready to adventure?',
    body: 'Your daily missions are set',
    url: '/home',
    tag: 'plan-your-day',
  };
}

// "Review your day" — fixed evening nudge, matching the original client copy.
function buildReviewPayload() {
  return {
    title: "Today's tale is ready",
    body: 'Read how your adventure unfolded',
    url: '/daily-review',
    tag: 'review-your-day',
  };
}

// "Due today" — count active missions due on the user's local today. Handles
// dueDate stored as either a 'YYYY-MM-DD' string or a Firestore Timestamp
// (mirrors normalizeDateToDayjs on the client). Quiet when nothing is due.
async function buildDuePayload(db, uid, tz, localToday) {
  const snap = await db.collection('users').doc(uid)
    .collection('missions').where('status', '==', 'active').limit(500).get();
  let count = 0;
  snap.forEach((docSnap) => {
    const m = docSnap.data();
    if (!m.dueDate || m.dueDate === '') return;
    let dstr;
    if (typeof m.dueDate === 'string') dstr = m.dueDate;
    else if (typeof m.dueDate.toDate === 'function') dstr = dayjs(m.dueDate.toDate()).tz(tz).format('YYYY-MM-DD');
    else return;
    if (dstr === localToday) count += 1;
  });
  if (count === 0) return null;
  return {
    title: 'Missions on deck',
    body: count === 1 ? '1 mission is due today' : `${count} missions are due today`,
    url: '/mission-bank?sort=dueDate',
    tag: 'due-today',
  };
}

// Evaluate all notification types for one user and send whatever is due.
async function processUser(db, uid) {
  const prefsRef = db.collection('users').doc(uid).collection('settings').doc('notifications');
  const prefsSnap = await prefsRef.get();
  if (!prefsSnap.exists) return { sent: 0 };
  const prefs = prefsSnap.data();
  if (!prefs.enabled) return { sent: 0 };

  const profSnap = await db.collection('users').doc(uid).collection('profile').doc('data').get();
  const tz = (profSnap.exists && profSnap.data().timezone) || DEFAULT_TZ;

  const now = localNow(tz);
  const localToday = now.format('YYYY-MM-DD');
  const localMin = now.hour() * 60 + now.minute();
  const lastSent = { ...(prefs.lastSent || {}) };
  let sent = 0;
  let changed = false;

  const dueTypes = [
    prefs.planYourDay?.enabled && {
      key: 'planYourDay',
      slot: (prefs.planYourDay.hour ?? 8) * 60 + (prefs.planYourDay.minute ?? 0),
      build: () => buildPlanPayload(db, uid, localToday),
    },
    prefs.reviewYourDay?.enabled && {
      key: 'reviewYourDay',
      slot: (prefs.reviewYourDay.hour ?? 20) * 60 + (prefs.reviewYourDay.minute ?? 0),
      build: () => buildReviewPayload(),
    },
    prefs.dueTodayAlerts?.enabled && {
      key: 'dueTodayAlerts',
      slot: DUE_TODAY_HOUR * 60,
      build: () => buildDuePayload(db, uid, tz, localToday),
    },
  ].filter(Boolean);

  for (const type of dueTypes) {
    // Fire only inside the window after the slot, and once per local day.
    // Too-early and too-late (slot passed hours ago) are both skipped, and a
    // too-late skip intentionally does NOT stamp — nothing was due to send.
    const minsSinceSlot = localMin - type.slot;
    if (minsSinceSlot < 0 || minsSinceSlot > CATCHUP_WINDOW_MIN) continue;
    if (lastSent[type.key] === localToday) continue;
    const payload = await type.build();
    if (payload) {
      const r = await sendToUserSubs(db, uid, payload);
      sent += r.sent;
    }
    // Stamp regardless of whether we sent, so a quiet day (nothing due /
    // already planned) doesn't get re-evaluated on every later tick.
    lastSent[type.key] = localToday;
    changed = true;
  }

  if (changed) {
    await prefsRef.set({ lastSent }, { merge: true });
  }
  return { sent };
}

// Fan out over every user that has at least one push subscription.
async function runScheduled(db) {
  const subsGroup = await db.collectionGroup('pushSubscriptions').get();
  const uids = new Set();
  subsGroup.forEach((docSnap) => {
    const uid = docSnap.ref.parent.parent?.id;
    if (uid) uids.add(uid);
  });

  let totalSent = 0;
  for (const uid of uids) {
    try {
      const r = await processUser(db, uid);
      totalSent += r.sent;
    } catch (err) {
      console.error('processUser failed for', uid, err);
    }
  }
  return { users: uids.size, totalSent };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (req.headers['x-cron-secret'] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!vapidReady) {
    return res.status(500).json({ error: 'VAPID keys not configured' });
  }

  let db;
  try {
    db = getDb();
  } catch (err) {
    console.error('firebase-admin init failed:', err);
    return res.status(500).json({ error: 'Server not configured' });
  }

  const { uid } = req.body || {};

  // Test mode — targeted single push, no timing logic.
  if (uid) {
    const r = await sendToUserSubs(db, uid, {
      title: 'Reminders are on',
      body: 'This is a test push from New Worlds RPG.',
      url: '/home',
      tag: 'test-push',
    });
    return res.status(200).json({ mode: 'test', ...r });
  }

  // Scheduled mode — the real run.
  const result = await runScheduled(db);
  return res.status(200).json({ mode: 'scheduled', ...result });
}
