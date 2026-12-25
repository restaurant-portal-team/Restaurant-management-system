import { type KeyboardEvent, type SubmitEvent, useId, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { Button } from '../components/ui/button';
import { TextInput } from '../components/ui/form-field';
import { Icon, type IconName } from '../components/ui/icon';
import { Spinner } from '../components/ui/spinner';
import { roleHome } from '../features/auth/auth-api';
import { useLogin, useSession } from '../features/auth/use-auth';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

/** Only same-app paths are accepted as a post-login destination (no open redirects). */
function safeReturnPath(state: unknown): string | null {
  if (typeof state !== 'object' || state === null || !('from' in state)) return null;
  const { from } = state;
  return typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') && from !== '/login'
    ? from
    : null;
}

function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Invalid email or password.';
    if (error.status === 429) return 'Too many sign-in attempts. Please wait a minute and try again.';
    if (error.status === null) return 'The server could not be reached. Please try again.';
  }
  return 'Sign-in failed. Please try again.';
}

type View = 'sign-in' | 'activate';

const VIEWS: readonly { id: View; label: string }[] = [
  { id: 'sign-in', label: 'Sign in' },
  { id: 'activate', label: 'Activate account' },
];

/**
 * "/" and /login (Maintenance Phase 4): Sign in (default) and Activate account. There is no public registration:
 * the owner account is created at installation and staff accounts are activated through the one-time setup link.
 */
export function LoginPage() {
  const session = useSession();
  const loginMutation = useLogin();
  const navigate = useNavigate();
  const location = useLocation();
  const tabsId = useId();
  const [view, setView] = useState<View>('sign-in');
  const tabRefs = useRef<Partial<Record<View, HTMLButtonElement | null>>>({});

  if (session.data && !loginMutation.isPending) {
    return <Navigate to={roleHome(session.data.role)} replace />;
  }

  function select(next: View, focus = false) {
    setView(next);
    if (focus) tabRefs.current[next]?.focus();
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const order = VIEWS.map((item) => item.id);
    const position = order.indexOf(view);
    let next: View | undefined;
    if (event.key === 'ArrowRight') next = order[(position + 1) % order.length];
    else if (event.key === 'ArrowLeft') next = order[(position - 1 + order.length) % order.length];
    else if (event.key === 'Home') next = order[0];
    else if (event.key === 'End') next = order.at(-1);
    if (next !== undefined) {
      event.preventDefault();
      select(next, true);
    }
  }

  return (
    <div className="w-full max-w-[22.5rem] animate-fade-up">
      <div
        role="tablist"
        aria-label="Account access"
        className="mb-7 grid grid-cols-2 gap-1 rounded-lg border border-line bg-surface-sunken p-1"
      >
        {VIEWS.map((item) => {
          const selected = view === item.id;
          return (
            <button
              key={item.id}
              ref={(element) => {
                tabRefs.current[item.id] = element;
              }}
              type="button"
              role="tab"
              id={`${tabsId}-${item.id}-tab`}
              aria-selected={selected}
              aria-controls={`${tabsId}-${item.id}-panel`}
              tabIndex={selected ? 0 : -1}
              onClick={() => {
                select(item.id);
              }}
              onKeyDown={onTabKeyDown}
              className={cn(
                'h-8 rounded-md text-[0.8125rem] font-medium transition-[background-color,color,box-shadow] duration-150',
                selected
                  ? 'bg-surface-raised text-ink shadow-(--shadow-card)'
                  : 'text-ink-muted hover:bg-surface-raised/60 hover:text-ink',
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`${tabsId}-sign-in-panel`}
        aria-labelledby={`${tabsId}-sign-in-tab`}
        hidden={view !== 'sign-in'}
      >
        {view === 'sign-in' ? (
          <SignInForm
            busy={loginMutation.isPending}
            onSubmit={(email, password, fail, done) => {
              loginMutation.mutate(
                { email, password },
                {
                  onSuccess: (user) => {
                    done();
                    void navigate(safeReturnPath(location.state) ?? roleHome(user.role), { replace: true });
                  },
                  onError: (error) => {
                    fail(loginErrorMessage(error));
                  },
                },
              );
            }}
          />
        ) : null}
      </div>

      <div
        role="tabpanel"
        id={`${tabsId}-activate-panel`}
        aria-labelledby={`${tabsId}-activate-tab`}
        hidden={view !== 'activate'}
      >
        {view === 'activate' ? (
          <ActivateAccount
            onBack={() => {
              select('sign-in', true);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

interface SignInFormProps {
  busy: boolean;
  /** fail(message) clears the password and shows the error; done() clears the password after success. */
  onSubmit: (email: string, password: string, fail: (message: string) => void, done: () => void) => void;
}

function SignInForm({ busy, onSubmit }: SignInFormProps) {
  const emailId = useId();
  const passwordId = useId();
  const errorId = useId();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setFormError('Enter your email and password.');
      return;
    }
    setFormError(null);
    onSubmit(
      trimmedEmail,
      password,
      (message) => {
        setPassword('');
        setFormError(message);
      },
      () => {
        setPassword('');
      },
    );
  }

  return (
    <>
      <h1 className="font-serif text-[1.75rem] leading-tight font-semibold tracking-[-0.02em]">Sign in</h1>
      <p className="mt-1.5 text-sm text-ink-muted">Welcome back. Use your staff account to continue.</p>

      <form
        noValidate
        onSubmit={handleSubmit}
        aria-describedby={formError ? errorId : undefined}
        className="mt-6"
      >
        {formError ? (
          <p
            id={errorId}
            role="alert"
            className="mb-4 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/8 px-3 py-2.5 text-[0.8125rem] text-danger"
          >
            <Icon name="alert" className="mt-px size-4" />
            <span>{formError}</span>
          </p>
        ) : null}

        <div className="space-y-4">
          <div>
            <label htmlFor={emailId} className="block text-[0.8125rem] font-medium">
              Email
            </label>
            <div className="relative mt-1.5">
              <Icon
                name="mail"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
              />
              <TextInput
                id={emailId}
                type="email"
                autoComplete="username"
                inputMode="email"
                required
                maxLength={254}
                placeholder="you@restaurant.com"
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                }}
                disabled={busy}
                className="h-10 pl-9"
              />
            </div>
          </div>

          <div>
            <label htmlFor={passwordId} className="block text-[0.8125rem] font-medium">
              Password
            </label>
            <div className="relative mt-1.5">
              <Icon
                name="lock"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
              />
              <TextInput
                id={passwordId}
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                maxLength={256}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
                disabled={busy}
                className="h-10 pr-16 pl-9"
              />
              <button
                type="button"
                onClick={() => {
                  setShowPassword((value) => !value);
                }}
                aria-pressed={showPassword}
                aria-controls={passwordId}
                className="absolute inset-y-1 right-1 rounded-md px-2.5 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink"
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>
        </div>

        <Button type="submit" size="lg" className="mt-6 w-full" disabled={busy}>
          {busy ? <Spinner label="Signing in" /> : null}
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>

      <p className="mt-6 flex items-center gap-2 border-t border-line pt-5 text-xs text-ink-muted">
        <Icon name="qr" className="size-4 shrink-0" />
        Ordering as a guest? Scan the QR code on your table - no account needed.
      </p>
    </>
  );
}

const ACTIVATION_STEPS: readonly { icon: IconName; title: string; text: string }[] = [
  {
    icon: 'link',
    title: 'Get your setup link',
    text: 'The restaurant owner creates your account and shares a one-time setup link with you.',
  },
  {
    icon: 'clock',
    title: 'Open it within 24 hours',
    text: 'Open the full link on this device. It works once and expires after 24 hours.',
  },
  {
    icon: 'key',
    title: 'Choose your password',
    text: 'Create a password of at least 12 characters, then sign in with your email.',
  },
];

function ActivateAccount({ onBack }: { onBack: () => void }) {
  return (
    <>
      <h1 className="font-serif text-[1.75rem] leading-tight font-semibold tracking-[-0.02em]">Activate account</h1>
      <p className="mt-1.5 text-sm text-ink-muted">New staff accounts are activated with a secure setup link.</p>

      <ol className="mt-6 space-y-3">
        {ACTIVATION_STEPS.map((step, position) => (
          <li key={step.title} className="flex gap-3 rounded-lg border border-line bg-surface-raised p-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-200">
              <Icon name={step.icon} className="size-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-[0.8125rem] font-semibold">
                <span className="sr-only">Step {position + 1}: </span>
                {step.title}
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-ink-muted">{step.text}</span>
            </span>
          </li>
        ))}
      </ol>

      <p className="mt-4 flex items-start gap-2 text-xs text-ink-muted">
        <Icon name="shield" className="mt-px size-4 shrink-0" />
        There is no public sign-up. The owner account is created by the system administrator during installation.
      </p>

      <Button variant="secondary" size="lg" className="mt-6 w-full" onClick={onBack}>
        Back to sign in
      </Button>
    </>
  );
}
