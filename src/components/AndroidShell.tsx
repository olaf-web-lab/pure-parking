import React from 'react';

interface AndroidShellProps {
  children: React.ReactNode;
  isNavigating?: boolean;
}

export function AndroidShell({ children }: AndroidShellProps) {
  return (
    <div className="w-full h-dvh bg-white overflow-hidden flex flex-col relative pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <div className="flex-1 min-h-0 flex flex-col relative overflow-hidden">
        {children}
      </div>
    </div>
  );
}
