'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { apiAuth, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function RegisterPage() {
  const router = useRouter();
  const { applySession } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password.length < 12) {
      setError('Password must be at least 12 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await apiAuth.register({
        email: email.trim(),
        password,
        ...(workspaceName.trim().length >= 2 ? { workspaceName: workspaceName.trim() } : {}),
      });
      applySession(session);
      router.push('/');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="ff-grid-backdrop flex min-h-screen items-center justify-center bg-[#0c0f14] p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1.5">
          <p className="font-mono-tech text-[11px] uppercase tracking-wider text-[#f59e0b]">
            FlowForge AI
          </p>
          <CardTitle className="text-xl">Create your account</CardTitle>
          <CardDescription>
            Atomically provisions your account and initial OWNER workspace.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="reg-email">Email</Label>
              <Input
                id="reg-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="engineer@example.com"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="reg-password">Password (12–128 characters)</Label>
              <Input
                id="reg-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                maxLength={128}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Choose a strong passphrase"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="reg-workspace">Initial Workspace Name (optional)</Label>
              <Input
                id="reg-workspace"
                type="text"
                maxLength={120}
                value={workspaceName}
                onChange={(e) => setWorkspaceName(e.target.value)}
                placeholder="e.g. Core Platform"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#fecdd3]"
              >
                {error}
              </div>
            )}

            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? 'Creating account...' : 'Create account'}
            </Button>
          </form>

          <p className="mt-4 text-center text-xs text-[#94a3b8]">
            Already registered?{' '}
            <Link href="/login" className="font-medium text-[#f59e0b] hover:underline">
              Sign in
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
