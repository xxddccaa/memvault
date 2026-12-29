import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from './Button';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl';
  closeOnBackdrop?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}

const MAX_WIDTH_CLASSES: Record<NonNullable<ModalProps['maxWidth']>, string> = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-2xl',
};

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

interface ModalEntry {
  root: HTMLElement;
  panel: HTMLElement;
}

const activeModalStack: ModalEntry[] = [];
const savedBodySiblingState = new Map<
  Element,
  { hadInert: boolean; ariaHidden: string | null }
>();

function syncBackgroundIsolation() {
  if (typeof document === 'undefined') {
    return;
  }
  const topModal = activeModalStack[activeModalStack.length - 1];
  const children = Array.from(document.body.children);

  if (!topModal) {
    for (const [el, prev] of savedBodySiblingState.entries()) {
      if (el.isConnected) {
        if (!prev.hadInert) {
          el.removeAttribute('inert');
        }
        if (prev.ariaHidden === null) {
          el.removeAttribute('aria-hidden');
        } else {
          el.setAttribute('aria-hidden', prev.ariaHidden);
        }
      }
    }
    savedBodySiblingState.clear();
    return;
  }

  for (const el of children) {
    if (el === topModal.root || el.hasAttribute('data-mv-toast-root')) {
      const prev = savedBodySiblingState.get(el);
      if (prev) {
        if (!prev.hadInert) {
          el.removeAttribute('inert');
        }
        if (prev.ariaHidden === null) {
          el.removeAttribute('aria-hidden');
        } else {
          el.setAttribute('aria-hidden', prev.ariaHidden);
        }
        savedBodySiblingState.delete(el);
      }
      continue;
    }

    if (!savedBodySiblingState.has(el)) {
      savedBodySiblingState.set(el, {
        hadInert: el.hasAttribute('inert'),
        ariaHidden: el.getAttribute('aria-hidden'),
      });
    }
    el.setAttribute('inert', '');
    el.setAttribute('aria-hidden', 'true');
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !el.closest('[hidden]') &&
      !el.closest('[inert]'),
  );
}

export function useFocusIsolation<
  TRoot extends HTMLElement = HTMLDivElement,
  TPanel extends HTMLElement = HTMLDivElement,
>(active: boolean, onClose: () => void) {
  const rootRef = useRef<TRoot>(null);
  const panelRef = useRef<TPanel>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active || !rootRef.current || !panelRef.current) {
      return;
    }
    const entry: ModalEntry = { root: rootRef.current, panel: panelRef.current };
    const previousFocus = document.activeElement as HTMLElement | null;

    activeModalStack.push(entry);
    syncBackgroundIsolation();
    entry.panel.focus();

    // Read latest onClose via ref so parent re-renders never steal focus from dialog inputs.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (activeModalStack[activeModalStack.length - 1] !== entry) {
        return;
      }
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }

      const focusables = getFocusableElements(entry.panel);
      if (focusables.length === 0) {
        event.preventDefault();
        entry.panel.focus();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const activeEl = document.activeElement as HTMLElement | null;

      if (!activeEl || !entry.panel.contains(activeEl) || activeEl === entry.panel) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && activeEl === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && activeEl === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (activeModalStack[activeModalStack.length - 1] !== entry) {
        return;
      }
      const target = event.target as Node | null;
      if (
        target &&
        (entry.panel.contains(target) ||
          (target instanceof Element && target.closest('[data-mv-toast-root]')))
      ) {
        return;
      }
      const focusables = getFocusableElements(entry.panel);
      (focusables[0] ?? entry.panel).focus();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('focusin', handleFocusIn, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('focusin', handleFocusIn, true);
      const idx = activeModalStack.indexOf(entry);
      if (idx !== -1) {
        activeModalStack.splice(idx, 1);
      }
      syncBackgroundIsolation();
      if (previousFocus && previousFocus.isConnected && !entry.root.contains(previousFocus)) {
        previousFocus.focus?.();
      }
    };
  }, [active]);

  return { rootRef, panelRef };
}

export function Modal({
  open,
  onClose,
  title,
  description,
  maxWidth = 'md',
  closeOnBackdrop = true,
  children,
  footer,
}: ModalProps) {
  const titleId = useId();
  const descId = useId();
  const { rootRef, panelRef } = useFocusIsolation(open, onClose);

  if (!open) {
    return null;
  }

  const content = (
    <div
      ref={rootRef}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="presentation"
    >
      <div
        className="mv-scrim fixed inset-0"
        aria-hidden="true"
        onClick={closeOnBackdrop ? onClose : undefined}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={`mv-modal-panel relative z-10 flex max-h-[88vh] w-full flex-col rounded-xl border border-border-strong bg-surface-elevated outline-none ${MAX_WIDTH_CLASSES[maxWidth]}`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[15px] font-semibold text-fg">
              {title}
            </h2>
            {description ? (
              <p id={descId} className="mt-1 text-xs text-fg-muted">
                {description}
              </p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="关闭对话框"
            className="h-7 w-7"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        {footer ? (
          <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
