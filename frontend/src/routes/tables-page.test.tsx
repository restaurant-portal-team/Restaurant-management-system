import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';

const TOKEN = 'Abc_def-123'.padEnd(43, 'x');
const LINK = { url: `http://localhost:5173/menu#table=${TOKEN}`, issuedAt: '2026-12-02T10:00:00.000Z' };

const table = (overrides: Record<string, unknown>) => ({
  id: 't-1',
  number: 1,
  label: null,
  isActive: true,
  occupancy: 'AVAILABLE',
  openOrderCount: 0,
  orderingLinkIssuedAt: '2026-12-01T09:00:00.000Z',
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  ...overrides,
});
const T1 = table({ id: 't-1', number: 1, label: 'Window' });
const T2 = table({ id: 't-2', number: 2, occupancy: 'OCCUPIED', openOrderCount: 2 });
const T3 = table({ id: 't-3', number: 3, label: 'Patio', isActive: false, occupancy: 'OCCUPIED', openOrderCount: 1 });

const listOf = (tables: unknown[]) => ({ 'GET /tables': () => ({ status: 200, body: { tables } }) });
const bodyOf = (init: RequestInit | undefined): unknown => JSON.parse((init?.body as string | undefined) ?? 'null');

interface FakeContext {
  fillRect: ReturnType<typeof vi.fn>;
  fillText: ReturnType<typeof vi.fn>;
  putImageData: ReturnType<typeof vi.fn>;
  createImageData: ReturnType<typeof vi.fn>;
}
let context: FakeContext;

const storedValues = (storage: Storage): string[] =>
  Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i) ?? '') ?? '');

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const router = createMemoryRouter(routes, { initialEntries: ['/owner/tables'] });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeEach(() => {
  context = {
    fillRect: vi.fn(),
    fillText: vi.fn(),
    putImageData: vi.fn(),
    createImageData: vi.fn((w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => context as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Tables page (F06)', () => {
  it('shows cards with independent activation and occupancy indicators, search and filter counts', async () => {
    mockApi({ ...signedInAs(OWNER), ...listOf([T1, T2, T3]) });
    renderPage();

    const list = await screen.findByRole('list', { name: 'Restaurant tables' });
    expect(screen.getByRole('heading', { level: 1, name: 'Tables' })).toBeInTheDocument();
    const card3 = within(list).getByRole('heading', { name: 'Table 3' }).closest('section, article, div');
    expect(card3).not.toBeNull();
    expect(within(list).getByText('Inactive')).toBeInTheDocument();
    expect(within(list).getByText('Occupied · 1 open order')).toBeInTheDocument();
    expect(within(list).getByText('Occupied · 2 open orders')).toBeInTheDocument();

    const filters = screen.getByRole('group', { name: 'Filter tables' });
    expect(within(filters).getByRole('button', { name: /Occupied/ })).toHaveTextContent('2');
    fireEvent.click(within(filters).getByRole('button', { name: /Inactive/ }));
    expect(within(list).queryByRole('heading', { name: 'Table 1' })).not.toBeInTheDocument();
    expect(within(list).getByRole('heading', { name: 'Table 3' })).toBeInTheDocument();

    fireEvent.click(within(filters).getByRole('button', { name: /All/ }));
    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'window' } });
    expect(within(screen.getByRole('list', { name: 'Restaurant tables' })).getAllByRole('heading')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Search tables'), { target: { value: 'zzz' } });
    expect(screen.getByRole('heading', { name: 'No matching tables' })).toBeInTheDocument();
  });

  it('shows an empty state, and a retryable error state', async () => {
    let calls = 0;
    mockApi({
      ...signedInAs(OWNER),
      'GET /tables': () => {
        calls += 1;
        return calls === 1
          ? { status: 500, body: { message: 'Internal server error' } }
          : { status: 200, body: { tables: [] } };
      },
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Tables could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No tables yet' })).toBeInTheDocument();
  });

  it('rejects a malformed response (e.g. an unexpected occupancy value)', async () => {
    mockApi({ ...signedInAs(OWNER), ...listOf([{ ...T1, occupancy: 'FREE' }]) });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unexpected response from the server.');
  });

  it('validates locally, creates a table and shows the link + QR once; nothing sensitive survives closing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    let posted: unknown;
    const fetchMock = mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'POST /tables': (init) => {
        posted = bodyOf(init);
        return { status: 201, body: { table: table({ id: 't-12', number: 12, label: 'Garden' }), orderingLink: LINK } };
      },
    });
    const queryClient = renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Add table' }));
    const form = screen.getByRole('dialog', { name: 'Add table' });
    fireEvent.change(within(form).getByLabelText(/Table number/), { target: { value: '0' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create table' }));
    expect(await within(form).findByText('Enter a whole number from 1 to 9999.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.change(within(form).getByLabelText(/Table number/), { target: { value: '12' } });
    fireEvent.change(within(form).getByLabelText(/Label/), { target: { value: '  Garden   ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create table' }));

    const dialog = await screen.findByRole('dialog', { name: 'Table 12 was added' });
    expect(posted).toEqual({ number: 12, label: 'Garden' });
    expect(within(dialog).getByLabelText('Ordering link for Table 12')).toHaveValue(LINK.url);
    expect(dialog).toHaveAccessibleDescription(/shown only once/);
    expect(within(dialog).getByRole('img', { name: 'QR code for Table 12' })).toBeInTheDocument();
    expect(context.putImageData).toHaveBeenCalled();
    expect(context.fillText).toHaveBeenCalledWith(
      'Table 12 · Garden',
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
    );
    expect(within(dialog).getByText(/cannot open it/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy link' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(LINK.url);
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByDisplayValue(LINK.url)).not.toBeInTheDocument();
    });
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(TOKEN);
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    expect([...storedValues(window.localStorage), ...storedValues(window.sessionStorage)].join(' ')).not.toContain(
      TOKEN,
    );
  });

  it('discards a late create response after the dialog was closed (no link is ever shown)', async () => {
    let resolveCreate: ((value: Response) => void) | undefined;
    const base = mockApi({ ...signedInAs(OWNER), ...listOf([T1]) });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Promise<Response>((resolve) => {
            resolveCreate = resolve;
          });
        }
        return base(input, init);
      }),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add table' }));
    const form = screen.getByRole('dialog', { name: 'Add table' });
    fireEvent.change(within(form).getByLabelText(/Table number/), { target: { value: '7' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create table' }));
    await waitFor(() => {
      expect(resolveCreate).toBeDefined();
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText(/If the table was created, use "New link"/)).toBeInTheDocument();

    resolveCreate?.(
      new Response(JSON.stringify({ table: table({ id: 't-7', number: 7 }), orderingLink: LINK }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog', { name: 'Table 7 was added' })).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it('shows the server message for a duplicate number', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'POST /tables': () => ({
        status: 409,
        body: { statusCode: 409, message: 'A table with this number already exists.' },
      }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add table' }));
    const form = screen.getByRole('dialog', { name: 'Add table' });
    fireEvent.change(within(form).getByLabelText(/Table number/), { target: { value: '1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create table' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('A table with this number already exists.');
  });

  it('deactivates an occupied table only after a confirmation that explains open orders continue', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T2]),
      'PATCH /tables/t-2': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { table: { ...T2, isActive: false } } };
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate Table 2' }));
    const confirm = screen.getByRole('dialog', { name: 'Deactivate Table 2?' });
    expect(within(confirm).getByText(/2 open orders\. They continue normally/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Deactivate' }));
    expect(await screen.findByText('Table 2 no longer accepts new orders.')).toBeInTheDocument();
    expect(patched).toEqual({ isActive: false });
  });

  it('edits only changed fields', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'PATCH /tables/t-1': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { table: { ...T1, label: null } } };
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Table 1' }));
    const form = screen.getByRole('dialog', { name: 'Edit Table 1' });
    fireEvent.change(within(form).getByLabelText(/Label/), { target: { value: '   ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Table 1 was updated.')).toBeInTheDocument();
    expect(patched).toEqual({ label: null });
  });

  it('rotates after warning that printed QR codes stop working, sending the observed issuedAt', async () => {
    let posted: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'POST /tables/t-1/ordering-link': (init) => {
        posted = bodyOf(init);
        return { status: 200, body: { table: { ...T1, orderingLinkIssuedAt: LINK.issuedAt }, orderingLink: LINK } };
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New ordering link for Table 1' }));
    const confirm = screen.getByRole('dialog', { name: 'Create a new ordering link for Table 1?' });
    expect(
      within(confirm).getByText(/Previously printed QR codes for Table 1 stop working immediately/),
    ).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Replace link' }));
    expect(await screen.findByRole('dialog', { name: 'New ordering link for Table 1' })).toBeInTheDocument();
    expect(posted).toEqual({ expectedIssuedAt: T1.orderingLinkIssuedAt });
  });

  it('shows the conflict message when another request already rotated the link', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'POST /tables/t-1/ordering-link': () => ({
        status: 409,
        body: { message: 'The ordering link was changed by another request. Refresh the tables and try again.' },
      }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New ordering link for Table 1' }));
    const confirm = screen.getByRole('dialog', { name: 'Create a new ordering link for Table 1?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Replace link' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent('changed by another request');
  });

  it('rejects a tampered ordering link in the response', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([T1]),
      'POST /tables/t-1/ordering-link': () => ({
        status: 200,
        body: {
          table: T1,
          orderingLink: { url: `https://evil.example/menu?x=1#table=${TOKEN}`, issuedAt: LINK.issuedAt },
        },
      }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New ordering link for Table 1' }));
    const confirm = screen.getByRole('dialog', { name: 'Create a new ordering link for Table 1?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Replace link' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent('Unexpected response from the server.');
  });

  it('sends the user to sign in when the session has ended (401)', async () => {
    let signedIn = true;
    mockApi({
      'GET /auth/me': () => (signedIn ? { status: 200, body: OWNER } : { status: 401, body: { statusCode: 401 } }),
      'GET /tables': () => {
        signedIn = false;
        return { status: 401, body: { statusCode: 401, message: 'Authentication required.' } };
      },
    });
    renderPage();
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
  });
});
