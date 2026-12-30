import { useLayoutEffect, useRef, useState } from 'react';
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  ApiError,
  api,
  isClientOffline,
  onUnauthorized,
  registerSessionGate,
} from '../api/client';
import type { User } from '../api/types';

export const AUTH_CONFIG_QUERY_KEY = ['auth', 'config'] as const;
export const AUTH_ME_QUERY_KEY = ['auth', 'me'] as const;
export const AUTH_SESSION_EVENT_KEY = 'memvault:auth-session-event';

type SessionBroadcastReason = 'login' | 'register' | 'logout';

interface SessionBroadcastPayload {
  reason: SessionBroadcastReason;
  userId: string | null;
  nonce: string;
}

function broadcastSessionChange(reason: SessionBroadcastReason, userId: string | null) {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    const payload: SessionBroadcastPayload = {
      reason,
      userId,
      nonce: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    };
    window.localStorage.setItem(AUTH_SESSION_EVENT_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
}

function parseSessionBroadcast(raw: string | null): SessionBroadcastPayload | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SessionBroadcastPayload>;
    if (
      parsed.reason === 'login' ||
      parsed.reason === 'register' ||
      parsed.reason === 'logout'
    ) {
      return {
        reason: parsed.reason,
        userId: typeof parsed.userId === 'string' ? parsed.userId : null,
        nonce: typeof parsed.nonce === 'string' ? parsed.nonce : '',
      };
    }
  } catch {
    return null;
  }
  return null;
}

type VerificationKind = 'query' | 'reconnect' | 'revalidation';

type VerificationResult =
  | { status: 'ok'; user: User | null }
  | { status: 'switched'; user: User }
  | { status: 'expired' }
  | { status: 'stale' };

type WaitReason = 'epoch' | 'recheck' | 'offline' | 'unmount';

type WaitOutcome<T> =
  | { settled: true; value: T }
  | { settled: false; reason: WaitReason };

type EpochWaiter = (reason: WaitReason) => void;

function raceWithEpochAndSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  waiters: Set<EpochWaiter>,
): Promise<WaitOutcome<T>> {
  return new Promise<WaitOutcome<T>>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      waiters.delete(onWake);
      signal?.removeEventListener('abort', onAbort);
    };
    const onWake: EpochWaiter = (reason) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ settled: false, reason });
    };
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new ApiError(0, 'aborted', '请求已取消'));
    };

    waiters.add(onWake);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve({ settled: true, value });
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export function useAuthConfig() {
  return useQuery({
    queryKey: AUTH_CONFIG_QUERY_KEY,
    queryFn: ({ signal }) => api.getAuthConfig(signal),
    staleTime: 60_000,
    retry: 1,
  });
}

function clearPrivateCache(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== 'auth',
  });
  queryClient.getMutationCache().clear();
}

export interface UseAuthOptions {
  onSessionExpired?: () => void;
  onSessionChanged?: () => void;
}

export function useAuth(options: UseAuthOptions = {}) {
  const queryClient = useQueryClient();
  const [sessionVersion, setSessionVersion] = useState(0);
  // Monotonic epoch invalidates in-flight /auth/me calls across login, logout, expiry, and account switches.
  const sessionEpochRef = useRef(0);
  // Monotonic generation invalidates superseded /auth/me checks when another tab reports a session change.
  const verificationGenRef = useRef(0);
  const needsVerificationRef = useRef(isClientOffline());
  const verificationErrorRef = useRef<Error | null>(null);
  const [verificationError, setVerificationErrorState] = useState<Error | null>(null);
  const isMountedRef = useRef(true);
  const mountSeqRef = useRef(0);
  const inFlightVerificationRef = useRef<{
    epoch: number;
    generation: number;
    kind: VerificationKind;
    controller: AbortController;
    promise: Promise<VerificationResult>;
  } | null>(null);
  const epochWaitersRef = useRef<Set<EpochWaiter>>(new Set());
  const onSessionExpiredRef = useRef(options.onSessionExpired);
  onSessionExpiredRef.current = options.onSessionExpired;
  const onSessionChangedRef = useRef(options.onSessionChanged);
  onSessionChangedRef.current = options.onSessionChanged;

  const notifyEpochWaiters = (reason: WaitReason) => {
    const waiters = Array.from(epochWaitersRef.current);
    epochWaitersRef.current.clear();
    for (const wake of waiters) {
      wake(reason);
    }
  };

  const abortActiveVerification = () => {
    const current = inFlightVerificationRef.current;
    if (current) {
      inFlightVerificationRef.current = null;
      current.controller.abort();
    }
  };

  const setVerificationError = (error: Error | null) => {
    verificationErrorRef.current = error;
    if (isMountedRef.current) {
      setVerificationErrorState(error);
    }
  };

  const bumpSessionEpoch = () => {
    sessionEpochRef.current += 1;
    verificationGenRef.current += 1;
    needsVerificationRef.current = false;
    setVerificationError(null);
    notifyEpochWaiters('epoch');
    abortActiveVerification();
    return sessionEpochRef.current;
  };

  const commitSessionTransition = (
    nextUser: User | null,
    opts?: {
      cancelMe?: boolean;
      onComplete?: () => void;
    },
  ) => {
    bumpSessionEpoch();
    if (opts?.cancelMe) {
      void queryClient.cancelQueries({ queryKey: AUTH_ME_QUERY_KEY });
    }
    void queryClient.cancelQueries({
      predicate: (query) => query.queryKey[0] !== 'auth',
    });
    clearPrivateCache(queryClient);
    queryClient.setQueryData(AUTH_ME_QUERY_KEY, nextUser);
    setSessionVersion((v) => v + 1);
    void queryClient.invalidateQueries({ queryKey: AUTH_CONFIG_QUERY_KEY });
    opts?.onComplete?.();
  };

  const reconcileSession = (
    epoch: number,
    generation: number,
    expectedUserId: string | null,
    nextUser: User | null,
    kind: VerificationKind,
  ): VerificationResult => {
    if (
      sessionEpochRef.current !== epoch ||
      verificationGenRef.current !== generation ||
      !isMountedRef.current
    ) {
      return { status: 'stale' };
    }

    const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
    const baselineUserId = expectedUserId ?? activeUser?.id ?? null;

    if (nextUser === null) {
      if (baselineUserId && activeUser?.id === baselineUserId) {
        commitSessionTransition(null, {
          cancelMe: false,
          onComplete: () => onSessionExpiredRef.current?.(),
        });
        return { status: 'expired' };
      }
      needsVerificationRef.current = false;
      setVerificationError(null);
      return { status: 'ok', user: baselineUserId ? activeUser : null };
    }

    if (baselineUserId && activeUser?.id === baselineUserId && nextUser.id !== baselineUserId) {
      // Another tab, cookie update, or reconnect switched accounts; clear old private data before exposing the new user.
      commitSessionTransition(nextUser, {
        cancelMe: false,
        onComplete: () => onSessionChangedRef.current?.(),
      });
      return { status: 'switched', user: nextUser };
    }

    const hadVerificationError = verificationErrorRef.current !== null;
    needsVerificationRef.current = false;
    setVerificationError(null);
    if (kind !== 'query') {
      if (!activeUser || (baselineUserId && activeUser.id !== baselineUserId)) {
        return { status: 'ok', user: activeUser };
      }
      queryClient.setQueryData(AUTH_ME_QUERY_KEY, nextUser);
    }
    if (hadVerificationError) {
      // Retry private queries that failed while gated behind the unverified session.
      void queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] !== 'auth' && query.state.status === 'error',
      });
    }

    return { status: 'ok', user: nextUser };
  };

  const startVerification = (kind: VerificationKind): Promise<VerificationResult> => {
    const epoch = sessionEpochRef.current;
    const generation = verificationGenRef.current;
    const active = inFlightVerificationRef.current;
    if (active && active.epoch === epoch && active.generation === generation) {
      return active.promise;
    }

    abortActiveVerification();
    const controller = new AbortController();
    const expectedUserId = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY)?.id ?? null;

    const promise = (async (): Promise<VerificationResult> => {
      try {
        const res = await api.getMe(controller.signal);
        if (controller.signal.aborted) {
          if (
            sessionEpochRef.current !== epoch ||
            verificationGenRef.current !== generation ||
            !isMountedRef.current
          ) {
            return { status: 'stale' };
          }
          throw new ApiError(0, 'aborted', '请求已取消');
        }
        return reconcileSession(epoch, generation, expectedUserId, res.user, kind);
      } catch (err) {
        if (
          sessionEpochRef.current !== epoch ||
          verificationGenRef.current !== generation ||
          !isMountedRef.current
        ) {
          return { status: 'stale' };
        }
        if (controller.signal.aborted) {
          throw err;
        }
        if (err instanceof ApiError && err.status === 401) {
          return reconcileSession(epoch, generation, expectedUserId, null, kind);
        }
        const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
        if (activeUser) {
          // Keep the cached identity and draft, but fail closed until /auth/me succeeds again.
          needsVerificationRef.current = true;
          const nextError =
            err instanceof Error
              ? err
              : new ApiError(0, 'network_error', '会话校验失败，请重试');
          setVerificationError(nextError);
        }
        throw err;
      } finally {
        if (inFlightVerificationRef.current?.controller === controller) {
          inFlightVerificationRef.current = null;
        }
      }
    })();

    inFlightVerificationRef.current = { epoch, generation, kind, controller, promise };
    return promise;
  };

  const triggerRevalidation = (opts?: { forceFresh?: boolean }) => {
    const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
    if (!activeUser) {
      return;
    }
    needsVerificationRef.current = true;
    if (opts?.forceFresh) {
      // Advance generation and wake waiters before aborting so stale /auth/me results cannot clear the gate.
      verificationGenRef.current += 1;
      notifyEpochWaiters('recheck');
      abortActiveVerification();
    }
    if (isClientOffline()) {
      return;
    }
    const epoch = sessionEpochRef.current;
    const active = inFlightVerificationRef.current;
    if (active && active.epoch === epoch && active.generation === verificationGenRef.current) {
      return;
    }
    void startVerification('revalidation').catch(() => {
      // Keep needsVerificationRef true and surface verificationError for retry.
    });
  };

  const waitForSession = async (
    signal?: AbortSignal,
    opts?: { method?: string },
  ): Promise<void> => {
    const isWrite = opts?.method !== undefined && opts.method !== 'GET';
    let writeVerified = false;

    while (true) {
      if (signal?.aborted) {
        throw new ApiError(0, 'aborted', '请求已取消');
      }
      if (isClientOffline()) {
        throw new ApiError(0, 'offline', '当前处于离线状态，请恢复网络后重试');
      }
      const epoch = sessionEpochRef.current;
      const generation = verificationGenRef.current;
      const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
      const needsVerify = Boolean(activeUser) && needsVerificationRef.current;
      const mustVerifyWrite = isWrite && Boolean(activeUser) && !writeVerified;
      const pending = inFlightVerificationRef.current;
      const hasCurrentPending =
        pending !== null && pending.epoch === epoch && pending.generation === generation;

      if (!needsVerify && !mustVerifyWrite && !hasCurrentPending) {
        return;
      }

      const verificationPromise = hasCurrentPending
        ? pending.promise
        : startVerification(needsVerify ? 'reconnect' : 'revalidation');

      const outcome = await raceWithEpochAndSignal(
        verificationPromise,
        signal,
        epochWaitersRef.current,
      );

      if (!outcome.settled) {
        if (outcome.reason === 'recheck') {
          writeVerified = false;
          continue;
        }
        if (outcome.reason === 'unmount') {
          throw new ApiError(0, 'aborted', '请求已取消');
        }
      }
      if (sessionEpochRef.current !== epoch) {
        throw new ApiError(0, 'session_changed', '会话已变更，请求已取消');
      }
      if (!outcome.settled) {
        continue;
      }
      if (outcome.value.status === 'ok' && verificationGenRef.current === generation) {
        writeVerified = true;
      }
    }
  };

  const helpersRef = useRef({
    startVerification,
    triggerRevalidation,
    waitForSession,
    abortActiveVerification,
    notifyEpochWaiters,
  });
  helpersRef.current = {
    startVerification,
    triggerRevalidation,
    waitForSession,
    abortActiveVerification,
    notifyEpochWaiters,
  };

  const meQuery = useQuery<User | null, Error>({
    queryKey: AUTH_ME_QUERY_KEY,
    queryFn: async ({ signal }) => {
      while (true) {
        if (signal?.aborted) {
          throw new ApiError(0, 'aborted', '请求已取消');
        }
        const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
        const kind: VerificationKind =
          activeUser && needsVerificationRef.current ? 'reconnect' : 'query';
        // Race against the query signal so TanStack Query cancels and reverts the observer cleanly without aborting the shared check.
        const outcome = await raceWithEpochAndSignal(
          startVerification(kind),
          signal,
          epochWaitersRef.current,
        );
        if (!outcome.settled) {
          if (outcome.reason === 'recheck') {
            continue;
          }
          if (outcome.reason === 'offline') {
            if (!isClientOffline() && needsVerificationRef.current && isMountedRef.current) {
              // Reconnect fired before this microtask ran; immediately retry instead of surfacing stale offline state.
              continue;
            }
            const cached = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
            // Keep an interrupted initial check unconfirmed instead of caching null as logged out.
            if (cached === undefined) {
              throw new ApiError(0, 'offline', '当前处于离线状态，请恢复网络后重试');
            }
            return cached;
          }
          if (outcome.reason === 'unmount') {
            throw new ApiError(0, 'aborted', '请求已取消');
          }
          return queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
        }
        const result = outcome.value;
        if (
          result.status === 'stale' ||
          result.status === 'switched' ||
          result.status === 'expired'
        ) {
          return queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY) ?? null;
        }
        return result.user;
      }
    },
    staleTime: 30_000,
    retry: false,
    // Always run through api.getMe() so an offline cold start surfaces the offline error instead of pausing into AuthPage.
    networkMode: 'always',
  });

  useLayoutEffect(() => {
    const mountSeq = mountSeqRef.current + 1;
    mountSeqRef.current = mountSeq;
    isMountedRef.current = true;
    // Register before child query effects run so even pre-seeded sessions cannot bypass reconnect gating.
    const unregisterGate = registerSessionGate({
      getEpoch: () => sessionEpochRef.current,
      waitForSession: (signal, opts) => helpersRef.current.waitForSession(signal, opts),
    });

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_SESSION_EVENT_KEY || event.newValue === null) {
        return;
      }
      const payload = parseSessionBroadcast(event.newValue);
      const activeUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
      if (activeUser) {
        // Cross-tab auth change invalidates any earlier in-flight /auth/me and forces fresh verification.
        helpersRef.current.triggerRevalidation({ forceFresh: true });
        return;
      }
      if (
        payload &&
        (payload.reason === 'login' || payload.reason === 'register') &&
        !isClientOffline()
      ) {
        void queryClient.refetchQueries(
          { queryKey: AUTH_ME_QUERY_KEY, type: 'active' },
          { cancelRefetch: false },
        );
      }
    };

    const handleFocusOrShow = () => {
      helpersRef.current.triggerRevalidation();
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        helpersRef.current.triggerRevalidation();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        helpersRef.current.triggerRevalidation({ forceFresh: true });
      }
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener('focus', handleFocusOrShow);
    window.addEventListener('pageshow', handlePageShow);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const unsubscribeOnline = onlineManager.subscribe((online) => {
      if (!online) {
        const cached = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
        if (cached !== null || inFlightVerificationRef.current !== null) {
          needsVerificationRef.current = true;
        }
        helpersRef.current.abortActiveVerification();
        helpersRef.current.notifyEpochWaiters('offline');
        return;
      }
      if (!needsVerificationRef.current) {
        return;
      }
      if (queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY)) {
        void helpersRef.current.startVerification('reconnect').catch(() => {
          // Keep needsVerificationRef true so subsequent protected calls re-verify /auth/me first.
        });
      } else {
        void queryClient.refetchQueries(
          { queryKey: AUTH_ME_QUERY_KEY, type: 'active' },
          { cancelRefetch: false },
        );
      }
    });

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      // onlineManager defaults to true and only observes future events; sync initial offline state so the first online event notifies subscribers.
      onlineManager.setOnline(false);
    }

    const unsubscribeUnauthorized = onUnauthorized(() => {
      const currentUser = queryClient.getQueryData<User | null>(AUTH_ME_QUERY_KEY);
      if (!currentUser || isClientOffline() || needsVerificationRef.current) {
        return;
      }
      const epoch = sessionEpochRef.current;
      if (inFlightVerificationRef.current?.epoch === epoch) {
        return;
      }
      void helpersRef.current.startVerification('revalidation').catch(() => {
        // Keep needsVerificationRef true and surface verificationError for retry.
      });
    });

    return () => {
      isMountedRef.current = false;
      unregisterGate();
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocusOrShow);
      window.removeEventListener('pageshow', handlePageShow);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      unsubscribeOnline();
      unsubscribeUnauthorized();
      // Defer abort by one microtask so StrictMode's synchronous cleanup/remount preserves the in-flight /auth/me check.
      queueMicrotask(() => {
        if (mountSeqRef.current === mountSeq) {
          helpersRef.current.notifyEpochWaiters('unmount');
          helpersRef.current.abortActiveVerification();
        }
      });
    };
  }, [queryClient]);

  const applyAuthenticatedSession = (user: User) => {
    commitSessionTransition(user, { cancelMe: true });
  };

  const loginMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ username, password }: { username: string; password: string }) =>
      api.login(username, password),
    onSuccess: (data) => {
      applyAuthenticatedSession(data.user);
      broadcastSessionChange('login', data.user.id);
    },
  });

  const registerMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({
      username,
      password,
      inviteCode,
    }: {
      username: string;
      password: string;
      inviteCode?: string;
    }) => api.register(username, password, inviteCode),
    onSuccess: (data) => {
      if (!data.pending_approval) {
        applyAuthenticatedSession(data.user);
        broadcastSessionChange('register', data.user.id);
      }
    },
  });

  const logoutMutation = useMutation({
    networkMode: 'always',
    mutationFn: () => api.logout(),
    onSuccess: () => {
      commitSessionTransition(null, { cancelMe: true });
      broadcastSessionChange('logout', null);
    },
  });

  return {
    user: meQuery.data ?? null,
    sessionVersion,
    isLoading: meQuery.isLoading,
    isError: meQuery.isError,
    error: meQuery.error,
    verificationError,
    refetchSession: meQuery.refetch,
    login: loginMutation.mutateAsync,
    isLoggingIn: loginMutation.isPending,
    register: registerMutation.mutateAsync,
    isRegistering: registerMutation.isPending,
    logout: logoutMutation.mutateAsync,
    isLoggingOut: logoutMutation.isPending,
  };
}
