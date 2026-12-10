import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

interface CapturedAnchor {
  key: string | null;
  offsetTop: number;
  scrollY: number;
  capturedAt: number;
}

function isElementVisible(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findAnchorElement(preferredKey?: string | null): {
  key: string | null;
  offsetTop: number;
} {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { key: null, offsetTop: 0 };
  }

  const allRows = Array.from(document.querySelectorAll('[data-sync-row-id]')).filter(
    isElementVisible
  );

  if (preferredKey) {
    const preferred = allRows.find(
      (el) => el.getAttribute('data-sync-row-id') === preferredKey
    );
    if (preferred) {
      return {
        key: preferredKey,
        offsetTop: preferred.getBoundingClientRect().top,
      };
    }
  }

  // Pick the first visible row overlapping or below the sticky top bar (~68px)
  const viewportHeight = window.innerHeight || 800;
  for (const el of allRows) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > 68 && rect.top < viewportHeight) {
      const key = el.getAttribute('data-sync-row-id');
      if (key) {
        return { key, offsetTop: rect.top };
      }
    }
  }

  return { key: null, offsetTop: 0 };
}

function findVisibleRowByKey(key: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const candidates = document.querySelectorAll(
    `[data-sync-row-id="${CSS.escape(key)}"]`
  );
  for (const el of Array.from(candidates)) {
    if (isElementVisible(el)) return el;
  }
  return null;
}

/**
 * Preserves the user's exact viewport position (and keeps the currently edited
 * or visible row anchored on screen) across silent data refreshes, inline saves,
 * realtime updates, and browser-tab / app-switch visibility returns.
 */
export function useScrollAnchor(
  deps: readonly unknown[],
  preferredKey?: string | null
) {
  const pendingRef = useRef<CapturedAnchor | null>(null);
  const preferredKeyRef = useRef<string | null>(preferredKey ?? null);
  preferredKeyRef.current = preferredKey ?? null;

  const captureAnchor = useCallback((explicitKey?: string | null) => {
    if (typeof window === 'undefined') return;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const targetKey =
      explicitKey !== undefined ? explicitKey : preferredKeyRef.current;
    const { key, offsetTop } = findAnchorElement(targetKey);
    pendingRef.current = {
      key,
      offsetTop,
      scrollY,
      capturedAt: Date.now(),
    };
  }, []);

  // Also snapshot scroll/anchor whenever the app goes backgrounded and on return,
  // so any post-visibility layout shift or sync restores smoothly without jumping.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const handleVisibility = () => {
      if (document.hidden) {
        captureAnchor();
      } else if (pendingRef.current) {
        const snap = pendingRef.current;
        // Guard against native browser scroll reset when returning after a short wait
        window.requestAnimationFrame(() => {
          if (!pendingRef.current) return;
          const currentY = window.scrollY || window.pageYOffset || 0;
          if (snap.scrollY > 80 && currentY < 10) {
            window.scrollTo({ top: snap.scrollY, behavior: 'instant' as ScrollBehavior });
          }
        });
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [captureAnchor]);

  useLayoutEffect(() => {
    const snap = pendingRef.current;
    if (!snap || typeof window === 'undefined') return;

    // Expire very stale captures (>15s) that were never consumed by a visibility sync
    if (Date.now() - snap.capturedAt > 15_000) {
      pendingRef.current = null;
      return;
    }

    pendingRef.current = null;

    if (snap.key) {
      const el = findVisibleRowByKey(snap.key);
      if (el) {
        const newTop = el.getBoundingClientRect().top;
        const delta = newTop - snap.offsetTop;
        if (Math.abs(delta) >= 2) {
          window.scrollBy({ top: delta, behavior: 'instant' as ScrollBehavior });
        }
        return;
      }
    }

    if (snap.scrollY > 0) {
      const currentY = window.scrollY || window.pageYOffset || 0;
      if (Math.abs(currentY - snap.scrollY) >= 4) {
        window.scrollTo({ top: snap.scrollY, behavior: 'instant' as ScrollBehavior });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return captureAnchor;
}
