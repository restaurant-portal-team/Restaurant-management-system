import { render, screen } from '@testing-library/react';
import { lazy, Suspense } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { isChunkLoadError } from './chunk-error';
import { RouteErrorPage } from './route-error-page';

function renderFailing(error: Error) {
  const Broken = lazy(() => Promise.reject(error));
  const router = createMemoryRouter(
    [
      {
        path: '/',
        errorElement: <RouteErrorPage />,
        element: (
          <Suspense fallback={<p>Loading page</p>}>
            <Broken />
          </Suspense>
        ),
      },
    ],
    { initialEntries: ['/'] },
  );
  return render(<RouterProvider router={router} />);
}

describe('MP6: lazy route chunk failures', () => {
  it('recognises the dynamic-import failure messages of Chromium, Firefox and Safari only', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/owner-x.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/a.css'))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError('Failed to fetch dynamically imported module')).toBe(false);
  });

  it('a chunk that cannot be fetched shows a reload prompt without technical details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderFailing(new TypeError('Failed to fetch dynamically imported module: http://localhost/assets/owner-AbC123.js'));
    expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to start' })).toHaveAttribute('href', '/');
    expect(document.body.textContent).not.toMatch(/owner-AbC123|localhost|TypeError|dynamically/);
  });

  it('any other render error gets the generic message, still without details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderFailing(new Error('secret internal state 42'));
    expect(await screen.findByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/secret internal state/);
  });
});
