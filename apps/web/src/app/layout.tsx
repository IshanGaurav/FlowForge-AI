import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/lib/auth-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'FlowForge AI — Engineering Orchestration Platform',
  description:
    'Original self-hostable agentic workflow and execution platform (Phase 3: Auth, Multi-Tenancy, RBAC, Workflow Management & DAG Validation).',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body>
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
