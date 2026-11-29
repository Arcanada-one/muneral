'use client';

import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { SessionProvider } from 'next-auth/react';
import { TaskDetailSessionProvider } from '@/lib/api/task-detail-session';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    // Polls every 240 s independently of token expiry. The server renews a token in its last 60 s,
    // so an idle page can hold an expired token for about 180 s between polls, including after a
    // previous renewal. An API 401 can trigger a fresh session read. The socket is unmeasured.
    <SessionProvider refetchInterval={240}>
      <TaskDetailSessionProvider>
        {children}
        {process.env.NODE_ENV === 'development' && (
          <ReactQueryDevtools initialIsOpen={false} />
        )}
      </TaskDetailSessionProvider>
    </SessionProvider>
  );
}
