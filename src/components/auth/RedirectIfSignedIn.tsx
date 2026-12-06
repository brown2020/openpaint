"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAuthStore } from "@/store/authStore";

/**
 * Sends visitors who already have a session away from auth pages.
 * Only the session present when auth first settles counts, so a sign-in or
 * sign-up submitted on the page keeps its own redirect flow.
 */
export function RedirectIfSignedIn({ to = "/" }: { to?: string }) {
  const user = useAuthStore((state) => state.user);
  const initialized = useAuthStore((state) => state.initialized);
  const router = useRouter();
  const settledRef = useRef(false);

  useEffect(() => {
    if (!initialized || settledRef.current) return;
    settledRef.current = true;
    if (user) router.replace(to);
  }, [initialized, user, router, to]);

  return null;
}
