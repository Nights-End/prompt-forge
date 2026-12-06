import { useEffect, useRef } from 'react';

/** Close a modal/dialog on Escape while the component is mounted. */
export function useEscape(onClose: () => void): void {
  // Keep the latest callback without re-subscribing on every render (inline
  // arrow props change identity constantly while typing in a modal).
  const handler = useRef(onClose);
  handler.current = onClose;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handler.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
