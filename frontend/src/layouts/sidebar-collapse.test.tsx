import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NAVIGATION } from '../app/navigation';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

describe('MP4: collapsible staff sidebar', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('collapses to an icon rail, keeps every link name and remembers the choice', async () => {
    mockApi(signedInAs(OWNER));
    const { unmount } = renderRoute('/owner');
    const nav = await screen.findByRole('navigation', { name: 'Owner navigation' });
    const labels = NAVIGATION.OWNER.flatMap((group) => group.items.map((item) => item.label));

    const toggle = screen.getByRole('button', { name: 'Collapse sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);

    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false');
    expect(window.localStorage.getItem('restonex-sidebar')).toBe('collapsed');
    const names = within(nav)
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(names).toEqual(labels);
    expect(screen.getByRole('link', { name: 'Restonex home' })).toHaveAttribute('href', '/owner');

    unmount();
    renderRoute('/owner');
    expect(await screen.findByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });

  it('shows a tooltip on hover only while collapsed, hidden from assistive technology', async () => {
    window.localStorage.setItem('restonex-sidebar', 'collapsed');
    mockApi(signedInAs(OWNER));
    renderRoute('/owner');
    const nav = await screen.findByRole('navigation', { name: 'Owner navigation' });
    const first = within(nav).getAllByRole('link')[0];

    if (!first) throw new Error('no navigation link');
    fireEvent.mouseEnter(first);
    const tooltip = nav.querySelector('span.fixed[aria-hidden="true"]');
    expect(tooltip).toHaveTextContent(first.textContent);
    fireEvent.mouseLeave(first);
    expect(nav.querySelector('span.fixed[aria-hidden="true"]')).toBeNull();
  });
});
