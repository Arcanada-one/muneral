'use client';

import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { SessionProvider } from 'next-auth/react';
import { TaskDetailSessionProvider } from '@/lib/api/task-detail-session';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    // Poll within the server's 60-second renewal window. A foreground session read also
    // catches up after a background tab has had its timers throttled.
    <SessionProvider refetchInterval={30} refetchOnWindowFocus>
      <TaskDetailSessionProvider>
        {children}
        {process.env.NODE_ENV === 'development' && (
          <ReactQueryDevtools initialIsOpen={false} />
        )}
      </TaskDetailSessionProvider>
    </SessionProvider>
  );
}
