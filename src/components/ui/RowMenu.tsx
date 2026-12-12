import { MoreHorizontal } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import { useMemo, useRef, useState } from 'react';
import type { ProtocolRecord } from '../../../shared/contracts/protocol.ts';
import ContextMenu from './ContextMenu.tsx';

interface RowMenuProps {
  className: string;
  label: string;
  heading: string;
  items: ProtocolRecord[];
  children: ReactNode;
}

export default function RowMenu({ className, label, heading, items, children }: RowMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLButtonElement } | null>(
    null,
  );
  const options = useMemo(
    () => menu && { ...menu, label, heading, sidebar: true },
    [menu, label, heading],
  );
  function open(event: MouseEvent) {
    if (event.defaultPrevented || !trigger.current) return;
    event.preventDefault();
    const button = trigger.current;
    if (event.type === 'click' && menu) return setMenu(null);
    const rect = button.getBoundingClientRect();
    const pointer = event.type === 'contextmenu' && (event.clientX || event.clientY);
    setMenu({
      trigger: button,
      x: pointer ? event.clientX : rect.right,
      y: pointer ? event.clientY : rect.bottom,
    });
  }
  return (
    <div className={className} onContextMenu={open}>
      {children}
      <button
        type="button"
        ref={trigger}
        className="sidebar-more"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        onClick={open}
      >
        <MoreHorizontal size={16} />
      </button>
      {options && (
        <ContextMenu
          menu={options}
          items={items}
          onClose={(restore: boolean) => {
            setMenu(null);
            if (restore) trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}
