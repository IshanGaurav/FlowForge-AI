import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'FlowForge AI — Engineering Orchestration Foundation',
  description:
    'Original self-hostable agentic workflow and execution platform (Phase 2 development foundation shell).',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body>{children}</body>
    </html>
  );
}
