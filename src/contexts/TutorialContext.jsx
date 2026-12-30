// src/contexts/TutorialContext.jsx
//
// Drives the tutorial overlay system:
//   - Derives the user's active tutorial quest from QuestsContext (single
//     source of truth so multi-tab Just Works).
//   - Owns the activeStep state (which step is open, which screen of it).
//   - Prepends the universal welcome screen on the first step opened per
//     account, gated by a `tutorialWelcomeSeen` flag on the user doc.
//   - Exposes APIs the overlay + tutorial cards call into.

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { useLocation, useNavigate } from 'react-router-dom';

import { db } from '../services/firebase/config';
import { useAuth } from './AuthContext';
import { useQuests } from './QuestsContext';
import { useMissions } from './MissionsContext';
import { useRooms } from './RoomsContext';
import { useNotifications } from './NotificationContext';
import { QUEST_TYPE } from '../types/Quests';
import { MISSION_STATUS } from '../types/Mission';
import { TUTORIAL_STEPS } from '../data/tutorialQuest';
import { getScriptForStep, WELCOME_SCREEN, INTRO_SCREENS, NOTIFICATION_OPTIN_SCREENS } from '../data/tutorialScript';
import { completeMissionWithRecurrence } from '../services/missionService';

// Maps feature page identifiers to tutorial step keys. Feature pages call
// `triggerStep('mission-bank')` on mount; the context resolves to the
// matching tutorial step and opens the overlay if it's still incomplete.
const FEATURE_KEY_TO_STEP = {
  'mission-bank': TUTORIAL_STEPS.CREATE_FIRST_MISSION,
  'daily-plan':   TUTORIAL_STEPS.PLAN_FIRST_DAY,
  'daily-review': TUTORIAL_STEPS.FIRST_DAILY_REVIEW,
  'base':         TUTORIAL_STEPS.SETUP_BASE,
  'routine':      TUTORIAL_STEPS.FIRST_ROUTINE,
  'quests':       TUTORIAL_STEPS.TOUR_QUESTS,
};

const TutorialContext = createContext(null);

export const useTutorial = () => {
  const ctx = useContext(TutorialContext);
  if (!ctx) {
    // Soft fallback — components in trees without the provider get no-ops.
    // This makes tests and isolated component renders not blow up.
    return {
      activeTutorialQuest: null,
      activeStep: null,
      isTutorialMission: () => false,
      openStepForMission: () => {},
      triggerStep: () => {},
      advance: () => {},
      completeCurrentStep: () => {},
      dismiss: () => {},
      revertScreens: () => {},
      notifyReviewSummaryReached: () => {},
      notifyBaseLookSet: () => {},
      signalExpectedRouteChange: () => {},
    };
  }
  return ctx;
};

export const TutorialProvider = ({ children }) => {
  const { currentUser } = useAuth();
  const { quests, refreshQuests } = useQuests();
  const { missions, refresh: refreshMissionsCache } = useMissions();
  const { rooms, roomsLoaded } = useRooms();
  const { notifyTutorialStepComplete } = useNotifications();
  const navigate = useNavigate();
  const location = useLocation();

  // Tracks which steps have already auto-fired in this browser session.
  // Survives dismissal so bouncing back to a feature page doesn't re-open
  // the overlay every time. Cleared on full reload.
  const autoTriggeredRef = useRef(new Set());

  // Tracks whether the standalone intro flow has fired this session. Prevents
  // a HomePage re-mount (e.g. user backs out of a feature page) from re-
  // opening the intro after dismissal. Persistence across sessions is handled
  // by the user-doc `tutorialWelcomeSeen` flag.
  const introFiredRef = useRef(false);

  // welcomeSeen: null = unknown (haven't read user doc), true = seen, false = not seen.
  // Defaulting null means we never accidentally show welcome twice during the
  // doc-read race; we only show it when we *know* it hasn't been seen.
  const [welcomeSeen, setWelcomeSeen] = useState(null);

  // activeStep: { missionId, tutorialStep, screens, screenIndex,
  //               completionTrigger, welcomePrepended, waitResult? }
  //             or null when no overlay is showing.
  // welcomePrepended tracks whether screens[0] is the universal welcome —
  // used by the progress-write effect to translate the live screenIndex
  // back to a script-relative index for persistence.
  // waitResult carries forward data captured by a wait screen (e.g. the
  // id of a just-created mission) so a later spotlight screen can target it.
  const [activeStep, setActiveStep] = useState(null);

  // Per-step max-seen-script-index, persisted to the user doc as
  // `tutorialProgress: { [stepKey]: number }`. Drives the resume-or-tail
  // behavior on auto-fire: opens at min(savedMax, lastScreenIndex), so a
  // user who exited partway resumes where they left off, and a user who
  // viewed all screens but didn't complete the action gets re-prompted
  // with just the final screen on subsequent auto-fires. Explicit opens
  // (play button, quest-detail tap) bypass this and start at 0.
  const [tutorialProgress, setTutorialProgress] = useState({});

  // Counters for external signals that `wait` screens can listen on. Pages
  // bump a counter via the notify* methods below; the wait-state effect
  // baselines the value on entry and advances when it grows. Keyed by
  // signal name so multiple signals can coexist without stepping on each
  // other.
  const [signalCounts, setSignalCounts] = useState({});

  // The feature key the user is currently on. Set by pages via triggerStep().
  // A resolver useEffect below opens the overlay as soon as data is ready —
  // decoupled from page lifecycle so cold data loads don't miss the auto-fire
  // window. Pages clear this on unmount so a stale key doesn't fire on the
  // wrong screen after navigation.
  const [pendingFeatureKey, setPendingFeatureKey] = useState(null);

  // Set true right before an overlay-initiated `navigate()` so the route
  // watcher (below) lets that pathname change through instead of dismissing.
  // Cleared on the very next pathname change.
  const expectedRouteChangeRef = useRef(false);

  // Derive the user's active tutorial quest from QuestsContext.
  const activeTutorialQuest = useMemo(() =>
    quests.find(q => q.type === QUEST_TYPE.TUTORIAL && q.status === 'active') ?? null,
    [quests]
  );

  // Read tutorialWelcomeSeen + tutorialProgress from user doc on currentUser
  // change. Also clears any open overlay state on sign-out so the previous
  // user's step doesn't bleed into the auth screens or the next user's
  // session.
  useEffect(() => {
    if (!currentUser) {
      setWelcomeSeen(null);
      setTutorialProgress({});
      setActiveStep(null);
      autoTriggeredRef.current = new Set();
      introFiredRef.current = false;
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'users', currentUser.uid));
        if (cancelled) return;
        const data = snap.exists() ? snap.data() : {};
        setWelcomeSeen(data.tutorialWelcomeSeen === true);
        setTutorialProgress(data.tutorialProgress ?? {});
      } catch {
        if (!cancelled) {
          setWelcomeSeen(true); // safe default — skip welcome
          setTutorialProgress({});
        }
      }
    })();
    return () => { cancelled = true; };
  }, [currentUser]);

  // Clear activeStep if the user archives or deletes the tutorial quest mid-
  // flow (activeTutorialQuest goes from non-null to null). Without this the
  // overlay would keep pointing at an orphan mission. The quest service's
  // tutorial-specific mission cascade also archives/deletes the underlying
  // tutorial missions, but the UI cleanup needs to happen before that data
  // round-trips through the cache.
  const prevActiveQuestIdRef = useRef(activeTutorialQuest?.id ?? null);
  useEffect(() => {
    const prevId = prevActiveQuestIdRef.current;
    const nowId = activeTutorialQuest?.id ?? null;
    if (prevId && !nowId) {
      setActiveStep(null);
    }
    prevActiveQuestIdRef.current = nowId;
  }, [activeTutorialQuest]);

  const isTutorialMission = useCallback(
    (mission) => !!mission?.tutorialStep,
    []
  );

  // Persist tutorialProgress on each screen advance. We only write when the
  // current script-relative index is a new high-water mark, so a user who
  // resumes mid-flow doesn't reset their max if they happen to advance
  // exactly back through the same screens. Fire-and-forget; the local state
  // updates synchronously so subsequent reads from the same render see the
  // new value.
  useEffect(() => {
    if (!activeStep || !currentUser) return;
    const { tutorialStep, screenIndex, welcomePrepended } = activeStep;
    if (!tutorialStep) return; // standalone intro flow — no per-step progress
    const scriptIndex = welcomePrepended ? screenIndex - 1 : screenIndex;
    if (scriptIndex < 0) return; // currently on the welcome screen
    const prevMax = tutorialProgress[tutorialStep];
    if (typeof prevMax === 'number' && scriptIndex <= prevMax) return;
    setTutorialProgress(prev => ({ ...prev, [tutorialStep]: scriptIndex }));
    setDoc(
      doc(db, 'users', currentUser.uid),
      { tutorialProgress: { [tutorialStep]: scriptIndex } },
      { merge: true }
    ).catch(e => console.error('Failed to persist tutorial progress:', e));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStep?.tutorialStep, activeStep?.screenIndex, activeStep?.welcomePrepended, currentUser]);

  const openStepForMission = useCallback((mission, options = {}) => {
    const { startFromBeginning = false } = options;
    if (!mission?.tutorialStep) return;
    const script = getScriptForStep(mission.tutorialStep);
    if (!script) return;

    // Drop any screen whose skipIf() returns true at open time (e.g. the
    // notification opt-in screen when notifications are unsupported or already
    // decided). Evaluated fresh on every open. Only tail screens use this, so
    // earlier screens keep stable indices for saved-progress resume.
    const scriptScreens = script.screens.filter(s => !s.skipIf || !s.skipIf());

    // Prepend welcome screen only when we know it hasn't been seen.
    // welcomeSeen === false means "definitely not seen"; null and true skip.
    const welcomePrepended = welcomeSeen === false;
    const screens = welcomePrepended
      ? [WELCOME_SCREEN, ...scriptScreens]
      : scriptScreens;

    // Compute starting screenIndex relative to `screens`.
    // - Welcome (when prepended) is always shown first regardless of saved
    //   progress; saved progress indexes into script.screens only.
    // - Explicit opens (play button, quest-detail tap) start at the very
    //   first screen.
    // - Auto-fire uses min(savedMax, lastScreenIndex): mid-flow exit →
    //   resume; finished-but-no-action → just the action prompt.
    const lastScriptIndex = scriptScreens.length - 1;
    const savedMax = tutorialProgress[mission.tutorialStep];
    let startIndex = 0;
    if (!startFromBeginning && typeof savedMax === 'number' && savedMax > 0) {
      const resumeScript = Math.min(savedMax, lastScriptIndex);
      startIndex = welcomePrepended ? resumeScript + 1 : resumeScript;
    }

    // Mark this step as auto-triggered so the resolver useEffect doesn't
    // clobber screenIndex back to 0 when the user lands on a feature page
    // whose triggerStep would otherwise re-open the same step. Applies to
    // every open path: play button, manual mission tap, navigateTo landing.
    autoTriggeredRef.current.add(mission.tutorialStep);

    // Explicit open clears any prior session-dismissal so the resolver can
    // re-fire for this step later in the session if needed.
    if (currentUser) {
      try {
        sessionStorage.removeItem(
          `tutorialDismissed:${currentUser.uid}:${mission.tutorialStep}`
        );
      } catch { /* private mode etc. */ }
    }

    setActiveStep({
      missionId: mission.id,
      tutorialStep: mission.tutorialStep,
      screens,
      screenIndex: startIndex,
      completionTrigger: script.completionTrigger,
      welcomePrepended,
    });
  }, [welcomeSeen, currentUser, tutorialProgress]);

  // Open the standalone intro flow — welcome story + Quests-button spotlight.
  // No backing mission; advance() dismisses on the last screen because
  // completionTrigger is 'auto'. The welcome screen at INTRO_SCREENS[0] is
  // the same reference as WELCOME_SCREEN, so advance() still trips
  // markWelcomeSeen() when the user moves to the spotlight.
  const openIntroFlow = useCallback(() => {
    setActiveStep({
      missionId: null,
      tutorialStep: null,
      screens: INTRO_SCREENS,
      screenIndex: 0,
      completionTrigger: 'auto',
      welcomePrepended: false,
    });
  }, []);

  // Open the standalone notification opt-in flow. Fired by the completion
  // watcher when the FIRST_DAILY_REVIEW step finishes, so the ask lands after
  // the payoff instead of interrupting the review. No backing mission, so the
  // progress-write and auto-clear effects skip it; advance() dismisses on the
  // last screen because completionTrigger is 'auto'. Guarded on the same
  // condition the screen's skipIf encodes — no-op when notifications are
  // unsupported or the user has already decided.
  const openNotificationOptInFlow = useCallback(() => {
    if (typeof Notification === 'undefined' || Notification.permission !== 'default') {
      return;
    }
    setActiveStep({
      missionId: null,
      tutorialStep: null,
      screens: NOTIFICATION_OPTIN_SCREENS,
      screenIndex: 0,
      completionTrigger: 'auto',
      welcomePrepended: false,
    });
  }, []);

  // Auto-fire the intro on the home page when the welcome flag is unset.
  // Pathname-gated (not feature-key gated) because HomePage has no
  // `triggerStep` call and we want the intro to land the moment a freshly
  // character-created user arrives on /home.
  useEffect(() => {
    if (welcomeSeen !== false) return;
    // Don't introduce a tutorial that doesn't exist. Accounts created before
    // the tutorial shipped (and any account whose tutorial quest is missing/
    // archived) have no active tutorial quest, so they should never see the
    // intro overlay — mirrors the feature-page resolver's same guard.
    if (!activeTutorialQuest) return;
    if (location.pathname !== '/home') return;
    if (activeStep) return;
    if (introFiredRef.current) return;
    introFiredRef.current = true;
    openIntroFlow();
  }, [welcomeSeen, activeTutorialQuest, location.pathname, activeStep, openIntroFlow]);

  // Mark the welcome screen as seen — fires the moment the user advances
  // past it. Idempotent: safe to call repeatedly.
  const markWelcomeSeen = useCallback(async () => {
    if (welcomeSeen === true || !currentUser) return;
    setWelcomeSeen(true);
    try {
      await setDoc(
        doc(db, 'users', currentUser.uid),
        { tutorialWelcomeSeen: true },
        { merge: true }
      );
    } catch (e) {
      console.error('Failed to persist tutorialWelcomeSeen:', e);
    }
  }, [welcomeSeen, currentUser]);

  // Explicitly complete the current tutorial mission and dismiss.
  const completeCurrentStep = useCallback(async () => {
    if (!activeStep || !currentUser) return;
    const missionId = activeStep.missionId;
    setActiveStep(null);
    try {
      await completeMissionWithRecurrence(currentUser.uid, missionId);
      // Refresh caches so the user sees the updated state immediately.
      refreshQuests?.();
      refreshMissionsCache?.();
    } catch (e) {
      console.error('Tutorial mission completion failed:', e);
    }
  }, [activeStep, currentUser, refreshQuests, refreshMissionsCache]);

  // Advance one screen. If the current screen has a `navigateTo`, route
  // the user there first (the overlay stays mounted at App level so it
  // travels with them). If at the last screen and trigger is 'manual',
  // completes the mission and dismisses. If at the last screen and trigger
  // is 'auto', just dismisses (the user will perform the real action and
  // the watcher will complete the mission separately).
  const advance = useCallback(async () => {
    if (!activeStep) return;
    const currentScreen = activeStep.screens[activeStep.screenIndex];
    const isLast = activeStep.screenIndex >= activeStep.screens.length - 1;
    const onWelcome = currentScreen === WELCOME_SCREEN;

    if (onWelcome) {
      // Fire-and-forget the persistence. Don't block UI.
      markWelcomeSeen();
    }

    // Per-screen navigation. Fires before screen index advances so the new
    // route mounts in time for any spotlight target on the next screen.
    // Skip when already on the target path — pushing a duplicate same-URL
    // history entry breaks the page/modal sentinel pairing in useAndroidBackButton
    // and useModalBackButton (closing a modal would then land on the stray
    // entry and trigger the page's back handler).
    if (currentScreen?.navigateTo && location.pathname !== currentScreen.navigateTo) {
      // Mark the imminent pathname change as overlay-initiated so the
      // route-watcher below doesn't dismiss us mid-advance.
      expectedRouteChangeRef.current = true;
      navigate(currentScreen.navigateTo);
    }

    if (!isLast) {
      setActiveStep(prev => prev ? { ...prev, screenIndex: prev.screenIndex + 1 } : null);
      return;
    }

    // Last screen — complete (manual) or close (auto).
    if (activeStep.completionTrigger === 'manual') {
      await completeCurrentStep();
    } else {
      setActiveStep(null);
    }
  }, [activeStep, markWelcomeSeen, completeCurrentStep, navigate, location.pathname]);

  // Session-scoped per-step "user dismissed me, don't auto-fire again" flag.
  // Keyed by uid so a different user signing in this session doesn't inherit
  // it. Cleared by openStepForMission (explicit re-entry signals intent) and
  // implicitly by sign-out (sessionStorage persists across reloads within a
  // tab but a new sign-in clears autoTriggeredRef + uses a different key).
  const dismissedStorageKey = useCallback((stepKey) =>
    currentUser ? `tutorialDismissed:${currentUser.uid}:${stepKey}` : null,
    [currentUser]
  );

  const dismiss = useCallback(() => {
    setActiveStep(prev => {
      if (prev && prev.tutorialStep) {
        const key = dismissedStorageKey(prev.tutorialStep);
        if (key) {
          try { sessionStorage.setItem(key, '1'); } catch { /* private mode etc. */ }
        }
      }
      return null;
    });
  }, [dismissedStorageKey]);

  // Dismiss the overlay whenever the user navigates somewhere other than the
  // route the current screen expects. Spotlights are page-specific; carrying
  // them across to a route where the target doesn't exist strands the user
  // in a stale story-fallback. Wait screens carry too — same hazard. The
  // expectedRouteChangeRef gate (set in advance()) lets overlay-initiated
  // navigation through.
  useEffect(() => {
    if (expectedRouteChangeRef.current) {
      expectedRouteChangeRef.current = false;
      return;
    }
    if (activeStep) setActiveStep(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  // Notify the tutorial that the user just reached the daily review summary
  // step (review step 4). Bumps the 'review-summary' signal counter so a
  // wait screen listening on this signal advances. Idempotent in effect —
  // multiple bumps just re-trigger the wait advance if it's pending.
  const notifyReviewSummaryReached = useCallback(() => {
    setSignalCounts(prev => ({
      ...prev,
      'review-summary': (prev['review-summary'] ?? 0) + 1,
    }));
  }, []);

  // Notify the tutorial that the user just saved their base look (nickname +
  // icon). BasePage fires this from the base-icon modal's onRoomAdded
  // handler. Drives the SETUP_BASE wait between the base-look spotlight and
  // the room-template spotlight.
  const notifyBaseLookSet = useCallback(() => {
    setSignalCounts(prev => ({
      ...prev,
      'base-look-set': (prev['base-look-set'] ?? 0) + 1,
    }));
  }, []);

  // Arm the next pathname change to be treated as overlay-expected — i.e.
  // skip the dismiss-on-route-change behavior for one transition. Used by
  // the spotlight click handler when the screen declares
  // `expectsRouteChangeOnAdvance: true`, because the user's click on the
  // target will both advance the tutorial and navigate the app (e.g.
  // tapping a room card opens RoomPage). The ref is consumed by the next
  // pathname change.
  const signalExpectedRouteChange = useCallback(() => {
    expectedRouteChangeRef.current = true;
  }, []);

  // Step back N screens. Called by the overlay when a spotlight target
  // disappears mid-flow (e.g. user dismisses a modal the spotlight was
  // pointing at) and the screen declared `revertOnTargetLoss`.
  const revertScreens = useCallback((n) => {
    setActiveStep(prev => {
      if (!prev) return prev;
      const next = Math.max(0, prev.screenIndex - n);
      if (next === prev.screenIndex) return prev;
      return { ...prev, screenIndex: next };
    });
  }, []);

  // Tutorial step completion toast. Watches the missions array for tutorial
  // missions transitioning active → completed and fires a lightweight
  // celebration via NotificationContext. The map of prior statuses lives in
  // a ref so re-renders don't re-fire the same toast.
  //
  // Also stamps `lastTutorialStepCompletedAtRef` on each completion so the
  // auto-fire resolver can suppress TOUR_QUESTS for a short cooldown after
  // any tutorial step finishes — closes the ricochet where tapping the
  // completion toast lands the user on the tutorial quest's detail view,
  // then the back button drops them on /quest-bank, which would otherwise
  // open TOUR_QUESTS unprompted.
  const prevTutorialStatusesRef = useRef(null);
  const lastTutorialStepCompletedAtRef = useRef(0);
  useEffect(() => {
    if (!missions) return;
    const tutorialMissions = missions.filter(m => m.tutorialStep);
    // First pass after data loads — record baseline and bail. Avoids firing
    // for already-completed missions on initial load (e.g., page refresh).
    if (prevTutorialStatusesRef.current === null) {
      prevTutorialStatusesRef.current = Object.fromEntries(
        tutorialMissions.map(m => [m.id, m.status])
      );
      return;
    }
    for (const m of tutorialMissions) {
      const prev = prevTutorialStatusesRef.current[m.id];
      if (prev === MISSION_STATUS.ACTIVE && m.status === MISSION_STATUS.COMPLETED) {
        lastTutorialStepCompletedAtRef.current = Date.now();
        notifyTutorialStepComplete({
          tutorialStep: m.tutorialStep,
          missionTitle: m.title,
          questId: m.questId ?? null,
        });
        // After the daily-review step, offer the notification opt-in as a
        // standalone beat (no-op if unsupported/already decided).
        if (m.tutorialStep === TUTORIAL_STEPS.FIRST_DAILY_REVIEW) {
          openNotificationOptInFlow();
        }
      }
      prevTutorialStatusesRef.current[m.id] = m.status;
    }
  }, [missions, notifyTutorialStepComplete, openNotificationOptInFlow]);

  // Cooldown window during which TOUR_QUESTS auto-fire is suppressed after a
  // tutorial step completes. Scoped only to TOUR_QUESTS because that's the
  // step the toast-ricochet path lands on (toast → quest detail → back →
  // /quest-bank). Other steps' auto-fires aren't reachable via the ricochet,
  // so they stay normal.
  const TOUR_QUESTS_COOLDOWN_MS = 60_000;

  // Wait-state advance: when the current screen is a `wait` variant, watch
  // the appropriate context data and auto-advance once the watched event
  // fires (e.g., user creates a mission). Baseline is captured on entry to
  // the wait state so growth-since-entry is what triggers advance — not
  // pre-existing data.
  //
  // For 'mission-created' we baseline the set of mission ids so we can
  // identify the new one when count grows, and pass it forward via
  // waitResult so a later spotlight screen can target it.
  const waitBaselineRef = useRef(null);
  useEffect(() => {
    if (!activeStep) {
      waitBaselineRef.current = null;
      return;
    }
    const currentScreen = activeStep.screens[activeStep.screenIndex];
    if (currentScreen?.variant !== 'wait') {
      waitBaselineRef.current = null;
      return;
    }

    if (currentScreen.waitFor === 'mission-created') {
      // Don't baseline until missions has loaded. MissionsContext exposes
      // null pre-load; collapsing that to [] here would baseline an empty
      // set and then auto-advance the moment the user's existing missions
      // arrive — which is what was breaking wait steps on slow devices.
      if (missions === null) return;
      const ids = new Set(missions.map(m => m.id));
      if (waitBaselineRef.current === null) {
        waitBaselineRef.current = ids;
        return;
      }
      const baseline = waitBaselineRef.current;
      // Find ids that exist now but didn't at baseline. Exclude tutorial
      // missions in case a seed write resolves after baseline capture —
      // the user-created mission is the one we care about.
      const newId = missions.find(
        m => !baseline.has(m.id) && !m.tutorialStep
      )?.id ?? null;
      if (newId) {
        waitBaselineRef.current = null;
        // Defer one tick so other listeners (e.g., MissionsContext refresh)
        // settle before the next overlay screen renders.
        setTimeout(() => {
          setActiveStep(prev => prev
            ? {
                ...prev,
                screenIndex: prev.screenIndex + 1,
                waitResult: { ...(prev.waitResult ?? {}), newMissionId: newId },
              }
            : null);
        }, 0);
      }
    } else if (currentScreen.waitFor === 'room-created') {
      // Baseline rooms count on entry; advance when it grows. createRoom
      // and createRoomsBatch in roomService both write straight to
      // Firestore and RoomsContext picks up the new entries on its next
      // refresh, so we just watch the array length.
      // Gate on roomsLoaded — RoomsContext initializes rooms to [], so
      // without this we'd baseline 0 and then auto-advance when the first
      // fetch resolves with the user's existing rooms.
      if (!roomsLoaded) return;
      const count = rooms.length;
      if (waitBaselineRef.current === null) {
        waitBaselineRef.current = count;
        return;
      }
      if (count > waitBaselineRef.current) {
        waitBaselineRef.current = null;
        setTimeout(() => {
          setActiveStep(prev => prev
            ? { ...prev, screenIndex: prev.screenIndex + 1 }
            : null);
        }, 0);
      }
    } else {
      // Signal-counter waitFor (e.g., 'review-summary'). Baseline the
      // current counter on entry; advance when the counter grows.
      const key = currentScreen.waitFor;
      const count = signalCounts[key] ?? 0;
      if (waitBaselineRef.current === null) {
        waitBaselineRef.current = count;
        return;
      }
      if (count > waitBaselineRef.current) {
        waitBaselineRef.current = null;
        setTimeout(() => {
          setActiveStep(prev => prev
            ? { ...prev, screenIndex: prev.screenIndex + 1 }
            : null);
        }, 0);
      }
    }
  }, [activeStep, missions, rooms, roomsLoaded, signalCounts]);

  // Auto-clear activeStep when the underlying tutorial mission transitions
  // to completed. The server-side Phase 1 watcher completes the mission;
  // without this clear, the overlay would keep showing (e.g., Screen 6's
  // "Check it off" panel) after the user already did the thing.
  useEffect(() => {
    if (!activeStep?.missionId || !missions) return;
    const m = missions.find(x => x.id === activeStep.missionId);
    if (m && m.status === MISSION_STATUS.COMPLETED) {
      setActiveStep(null);
    }
  }, [activeStep?.missionId, missions]);

  // Auto-fire entry point. Feature pages call this on mount with their
  // feature key, and again with null on unmount to clear. The function
  // itself is intentionally stable (no deps) — it just records intent.
  // The resolver useEffect below opens the overlay the moment data
  // conditions are met, so a cold data load can't miss the window.
  const triggerStep = useCallback((featureKey) => {
    setPendingFeatureKey(featureKey ?? null);
  }, []);

  // Resolver — fires whenever any condition changes. Opens the overlay
  // the instant: (a) a feature page has registered its key, (b) data
  // (quest + missions) has loaded, (c) the matching tutorial mission is
  // still active, (d) this step hasn't already auto-fired this session,
  // and (e) the user hasn't dismissed this step in the current tab
  // session (sessionStorage flag survives reloads, cleared on sign-out
  // and on explicit openStepForMission).
  useEffect(() => {
    if (!pendingFeatureKey) return;
    const stepKey = FEATURE_KEY_TO_STEP[pendingFeatureKey];
    if (!stepKey) return;
    if (autoTriggeredRef.current.has(stepKey)) return;
    if (!activeTutorialQuest) return;
    if (!missions) return; // null until first fetch resolves

    // TOUR_QUESTS-specific cooldown — see lastTutorialStepCompletedAtRef.
    if (stepKey === TUTORIAL_STEPS.TOUR_QUESTS) {
      const since = Date.now() - lastTutorialStepCompletedAtRef.current;
      if (since < TOUR_QUESTS_COOLDOWN_MS) return;
    }

    const dismissedKey = dismissedStorageKey(stepKey);
    if (dismissedKey) {
      try {
        if (sessionStorage.getItem(dismissedKey) === '1') return;
      } catch { /* private mode etc. — treat as not-dismissed */ }
    }

    const mission = missions.find(
      m => m.tutorialStep === stepKey && m.status === MISSION_STATUS.ACTIVE
    );
    if (!mission) return;

    autoTriggeredRef.current.add(stepKey);
    setPendingFeatureKey(null);
    openStepForMission(mission);
  }, [pendingFeatureKey, activeTutorialQuest, missions, openStepForMission, dismissedStorageKey]);

  const value = useMemo(() => ({
    activeTutorialQuest,
    activeStep,
    isTutorialMission,
    openStepForMission,
    triggerStep,
    advance,
    completeCurrentStep,
    dismiss,
    revertScreens,
    notifyReviewSummaryReached,
    notifyBaseLookSet,
    signalExpectedRouteChange,
  }), [
    activeTutorialQuest,
    activeStep,
    isTutorialMission,
    openStepForMission,
    triggerStep,
    advance,
    completeCurrentStep,
    dismiss,
    revertScreens,
    notifyReviewSummaryReached,
    notifyBaseLookSet,
    signalExpectedRouteChange,
  ]);

  return (
    <TutorialContext.Provider value={value}>
      {children}
    </TutorialContext.Provider>
  );
};
