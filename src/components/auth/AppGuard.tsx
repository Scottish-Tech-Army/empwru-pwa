"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { cacheDisplayName, isOnboardingCompleted, primeStorageUserScope, saveOnboardingState } from "@/lib/storage";
import { hasCompletedBaselineOnServer } from "@/lib/baseline";
import { hydrateFromSupabase } from "@/lib/hydrate";
import { getSessionDisplayName } from "@/lib/user-display";
import { isPendingInvite } from "@/lib/invite-status";
import { isOpenSignup } from "@/lib/signup-mode";

// Reachable with no session — the pre-auth marketing/signup chain.
const PUBLIC_ROUTES = ["/welcome", "/onboarding/carousel", "/signIn", "/signUp"];

// Where a signed-out visitor starts. With open sign-up that's the welcome
// screen, whose "Get started" leads to the sign-up form. While sign-up is
// invite-only that chain dead-ends at "Join by invitation", so everyone
// starts at sign-in instead (invitees arrive through their invite link).
const SIGNED_OUT_LANDING = isOpenSignup ? "/welcome" : "/signIn";

// Reachable once signed in but before onboarding is complete — the
// post-auth onboarding chain itself. No legitimate reason to revisit these
// once onboarding is done, so they bounce to "/" at that point.
const ONBOARDING_ROUTES = ["/onboarding/welcome", "/onboarding/reminder"];

// Signed-in-only, but reachable both before onboarding completes (the
// initial baseline quiz) and after (it doubles as the "review where you
// started" / retake-baseline screen, linked from the progress page and the
// dashboard's 6-week reminder) — never gated on onboarding-completed state.
const ALWAYS_AUTH_ROUTES = ["/onboarding/baseline"];

// Where an invited participant finishes setting up their account. Anyone
// signed in with an unfinished invite is held here (see isPendingInvite).
const CREATE_ACCOUNT_ROUTES = ["/create-account"];

// Manages its own data lifecycle (clears localStorage, signs out) — must
// never be redirected away from before it's had a chance to run.
const BYPASS_ROUTES = ["/reset"];

// Auth errors meaning the server no longer recognises this device's session
// — e.g. the account was deleted (or signed out everywhere) from another
// device. Network/offline failures never carry these, so an offline PWA
// launch can't trigger a wipe.
const REVOKED_SESSION_CODES = ["user_not_found", "session_not_found", "refresh_token_not_found"];

/**
 * getSession() trusts the locally cached access token, so on another device
 * a deleted account still looks signed in until that token expires. Ask the
 * server instead, and sign this device out if the account is gone — the
 * sign-out clears this user's local data (see storage.ts). Returns whether
 * this device is now signed out.
 */
async function signOutIfAccountGone(): Promise<boolean> {
  const { data, error } = await supabase.auth.getUser();
  if (data.user || !error) return false;

  if (error.code && REVOKED_SESSION_CODES.includes(error.code)) {
    await supabase.auth.signOut({ scope: "local" });
    return true;
  }

  // Supabase's own background refresh already found the session revoked
  // and signed out before we asked.
  return error.name === "AuthSessionMissingError";
}

function matches(pathname: string, routes: string[]): boolean {
  return routes.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

/**
 * Single place that decides, for every route in the app, whether the
 * visitor belongs on: the pre-auth marketing/signup pages, the post-auth
 * onboarding chain, or the main app. Replaces the ad-hoc
 * `supabase.auth.getSession()` + `router.replace("/signIn")` checks that
 * used to live in individual pages.
 */
export default function AppGuard({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  // The pathname this guard has most recently cleared for rendering — kept
  // (rather than a plain boolean) so a slow check for a *new* pathname
  // can't render stale content by inheriting the previous pathname's "ready".
  const [readyFor, setReadyFor] = useState<string | null>(null);
  // Which signed-in user's data has already been pulled from Supabase this
  // session, so a route change doesn't re-trigger it — only a fresh sign-in
  // (a different or newly-present user id) does.
  const hydratedUserId = useRef<string | null>(null);

  useEffect(() => {
    let active = true;

    async function evaluate() {
      if (matches(pathname, BYPASS_ROUTES)) {
        if (active) setReadyFor(pathname);
        return;
      }

      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!active) return;

      if (session && hydratedUserId.current !== session.user.id) {
        // First load / sign-in: confirm the account still exists before
        // rendering anything from it.
        const signedOut = await signOutIfAccountGone();
        if (!active) return;
        if (signedOut) {
          router.replace(SIGNED_OUT_LANDING);
          return;
        }
      } else if (session) {
        // Already confirmed this page load; recheck on each page change in
        // the background so a deletion from another device is picked up
        // without a reload.
        void signOutIfAccountGone().then((signedOut) => {
          if (signedOut) router.replace(SIGNED_OUT_LANDING);
        });
      }

      primeStorageUserScope(session?.user?.id ?? null);

      if (session) {
        cacheDisplayName(getSessionDisplayName(session));
      }

      if (!session) {
        hydratedUserId.current = null;
        if (!matches(pathname, PUBLIC_ROUTES)) {
          router.replace(SIGNED_OUT_LANDING);
          return;
        }
        setReadyFor(pathname);
        return;
      }

      // Following an invite link signs the participant in before they've
      // chosen a password. Until they finish /create-account they can't go
      // anywhere else — otherwise leaving that page (or reopening the used
      // link) would drop them into onboarding on an account they could
      // never sign back in to.
      if (isPendingInvite(session.user)) {
        if (!matches(pathname, CREATE_ACCOUNT_ROUTES)) {
          router.replace("/create-account");
          return;
        }
        setReadyFor(pathname);
        return;
      }

      if (matches(pathname, CREATE_ACCOUNT_ROUTES)) {
        router.replace("/");
        return;
      }

      if (hydratedUserId.current !== session.user.id) {
        await hydrateFromSupabase();
        if (!active) return;

        // Reconcile the local "onboarding completed" flag against the server
        // once per session. It's sticky by design — set once when the wizard
        // finishes on this device and otherwise trusted, so routing doesn't
        // need a server round trip on every navigation — but that means it
        // can go stale in *either* direction: blank for a returning user on
        // a new device (handled below, same as before), or stuck `true` for
        // a user whose baseline was since deleted server-side, who would
        // otherwise never be routed back into onboarding at all. Checking
        // once per sign-in catches both without paying for a check on every
        // route change.
        const completedOnServer = await hasCompletedBaselineOnServer();
        if (!active) return;
        saveOnboardingState({ completed: completedOnServer });

        hydratedUserId.current = session.user.id;
      }

      if (matches(pathname, ALWAYS_AUTH_ROUTES)) {
        setReadyFor(pathname);
        return;
      }

      if (!isOnboardingCompleted()) {
        if (!matches(pathname, ONBOARDING_ROUTES)) {
          router.replace("/onboarding/welcome");
          return;
        }
        setReadyFor(pathname);
        return;
      }

      if (matches(pathname, PUBLIC_ROUTES) || matches(pathname, ONBOARDING_ROUTES)) {
        router.replace("/");
        return;
      }

      setReadyFor(pathname);
    }

    void evaluate();

    return () => {
      active = false;
    };
  }, [pathname, router]);

  // Switching back to this tab/window (or reopening the PWA from the
  // background) doesn't change the route, so recheck the account here too.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== "visible" || !hydratedUserId.current) return;
      void signOutIfAccountGone().then((signedOut) => {
        if (signedOut) router.replace(SIGNED_OUT_LANDING);
      });
    }

    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);

  if (readyFor !== pathname) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-brand-surface">
        <div className="animate-pulse text-text-subtle">Loading...</div>
      </div>
    );
  }

  return <>{children}</>;
}
