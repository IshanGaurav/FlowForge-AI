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

export default function LoginPage() {
  const router = useRouter();
  const { applySession } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const session = await apiAuth.login({ email: email.trim(), password });
      applySession(session);
      router.push('/');
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.status === 429 && err.retryAfterSeconds ? `${err.message}` : err.message);
      } else {
        setError('Sign-in failed. Please try again.');
      }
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
          <CardTitle className="text-xl">Sign in to your workspace</CardTitle>
          <CardDescription>
            Server-managed HttpOnly session with Valkey rate limiting and CSRF protection.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="login-email">Email</Label>
              <Input
                id="login-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="login-password">Password</Label>
              <Input
                id="login-password"
                type="password"
                autoComplete="current-password"
                required
                maxLength={128}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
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
              {submitting ? 'Signing in...' : 'Sign in'}
            </Button>
          </form>

          <p className="mt-4 text-center text-xs text-[#94a3b8]">
            Need an account?{' '}
            <Link href="/register" className="font-medium text-[#f59e0b] hover:underline">
              Create one
            </Link>
          </p>
          <p className="mt-2 text-center text-[11px] text-[#64748b]">
            Self-hosted local auth. External email verification, password reset, and SSO are not
            implemented in Phase 3.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
