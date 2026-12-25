import { Link, useRouteError } from 'react-router';
import { Button } from '../components/ui/button';
import { ErrorState } from '../components/ui/states';
import { isChunkLoadError } from './chunk-error';

/**
 * Maintenance Phase 6: route error boundary. A lazy page chunk that cannot be fetched (offline, or a new deployment
 * replaced the file) gets a reload prompt; any other render error a generic message. No error details, stack traces or
 * URLs are shown.
 */
export function RouteErrorPage() {
  const error = useRouteError();
  const chunk = isChunkLoadError(error);
  return (
    <main className="mx-auto max-w-md px-4 py-16">
      <ErrorState
        title={chunk ? 'This page could not be loaded' : 'Something went wrong'}
        message={
          chunk
            ? 'Check your connection, then reload. If the app was just updated, reloading fetches the new version.'
            : 'Please reload the page. If the problem continues, go back to the start page.'
        }
      />
      <div className="mt-5 flex justify-center gap-3">
        <Button onClick={() => {
            window.location.reload();
          }}>Reload</Button>
        <Link
          to="/"
          className="inline-flex h-9 items-center rounded-lg px-3.5 text-sm font-medium text-ink-muted transition-colors hover:text-ink"
        >
          Back to start
        </Link>
      </div>
    </main>
  );
}
