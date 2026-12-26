import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/lib/auth-context';
import './globals.css';

export const metadata: Metadata = {
  title: 'FlowForge AI — Visual Workflow & Execution Platform',
  description:
    'Original self-hostable engineering workflow orchestration platform with visual DAG studio, durable execution engine, and live SSE event streaming.',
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
