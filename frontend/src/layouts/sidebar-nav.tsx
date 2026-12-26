import { type FocusEvent, type MouseEvent, useState } from 'react';
import { NavLink } from 'react-router';
import type { NavGroup } from '../app/navigation';
import { Icon } from '../components/ui/icon';
import { cn } from '../lib/cn';

interface SidebarNavProps {
  groups: readonly NavGroup[];
  /** Accessible name of the <nav> landmark. */
  label: string;
  onNavigate?: () => void;
  /** Icon-only rail (desktop collapsed sidebar). Labels stay in the DOM for assistive technology. */
  collapsed?: boolean;
}

interface TooltipState {
  text: string;
  top: number;
  left: number;
}

/**
 * Vertical navigation list. The active link gets aria-current="page" (set by NavLink). In the collapsed rail a
 * tooltip shows the label on hover and keyboard focus; it is positioned with `fixed` so the scrolling rail never
 * clips it, and it is aria-hidden because the link already carries the same text.
 */
export function SidebarNav({ groups, label, onNavigate, collapsed = false }: SidebarNavProps) {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  function showTooltip(event: MouseEvent<HTMLAnchorElement> | FocusEvent<HTMLAnchorElement>, text: string) {
    if (!collapsed) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setTooltip({ text, top: rect.top + rect.height / 2, left: rect.right + 10 });
  }

  function hideTooltip() {
    setTooltip(null);
  }

  return (
    <nav aria-label={label} className={collapsed ? 'space-y-3' : 'space-y-5'}>
      {groups.map((group, index) => (
        <div key={group.label ?? `group-${String(index)}`}>
          {group.label ? (
            collapsed ? (
              <>
                <p className="sr-only">{group.label}</p>
                <div aria-hidden="true" className="mx-auto mb-3 h-px w-6 bg-line" />
              </>
            ) : (
              <p className="mb-1.5 px-2.5 text-[0.6875rem] font-semibold tracking-wide text-ink-muted/90">
                {group.label}
              </p>
            )
          ) : null}
          <ul className="space-y-0.5">
            {group.items.map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.end === true}
                  onClick={() => {
                    hideTooltip();
                    onNavigate?.();
                  }}
                  onMouseEnter={(event) => {
                    showTooltip(event, item.label);
                  }}
                  onMouseLeave={hideTooltip}
                  onFocus={(event) => {
                    if (event.currentTarget.matches(':focus-visible')) showTooltip(event, item.label);
                  }}
                  onBlur={hideTooltip}
                  className={({ isActive }) =>
                    cn(
                      'group relative flex h-9 items-center rounded-lg text-[0.8125rem] font-medium',
                      'transition-[background-color,color] duration-150',
                      collapsed ? 'mx-auto w-10 justify-center' : 'gap-2.5 px-2.5',
                      isActive
                        ? 'bg-brand-50 text-brand-800 dark:bg-brand-900/45 dark:text-brand-100'
                        : 'text-ink-muted hover:bg-surface-sunken hover:text-ink',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'absolute top-1.5 bottom-1.5 w-[3px] rounded-full bg-brand-600 dark:bg-brand-400',
                            collapsed ? '-left-2' : '-left-2.5',
                          )}
                        />
                      ) : null}
                      <Icon
                        name={item.icon}
                        className="size-[1.125rem] transition-transform duration-150 group-hover:scale-105 motion-reduce:transition-none motion-reduce:group-hover:scale-100"
                      />
                      <span className={collapsed ? 'sr-only' : 'truncate'}>{item.label}</span>
                    </>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {collapsed && tooltip ? (
        <span
          aria-hidden="true"
          style={{ top: tooltip.top, left: tooltip.left }}
          className="pointer-events-none fixed z-50 -translate-y-1/2 animate-fade-in rounded-md bg-ink px-2 py-1 text-xs font-medium whitespace-nowrap text-surface shadow-(--shadow-pop)"
        >
          {tooltip.text}
        </span>
      ) : null}
    </nav>
  );
}
