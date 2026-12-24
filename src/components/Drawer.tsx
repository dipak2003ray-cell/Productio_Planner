import { useEffect } from 'react';
import { X } from 'lucide-react';

interface DrawerProps {
  open: boolean;
  title: string;
  widthClass?: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export function Drawer({
  open,
  title,
  widthClass = 'max-w-lg',
  onClose,
  children,
  footer,
}: DrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-black/40" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" className="flex-1 cursor-default" aria-label="Close drawer" onClick={onClose} />
      <div className={`w-full ${widthClass} bg-[var(--sf)] border-l border-[var(--ln)] flex flex-col h-full`}>
        <div className="flex items-center justify-between px-4 h-12 border-b border-[var(--ln)] shrink-0">
          <h2 className="text-sm font-semibold m-0">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded hover:bg-[var(--muted-bg)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 pb-[72px]">{children}</div>
        {footer && (
          <div className="sticky bottom-0 z-10 flex items-center justify-end gap-2 px-4 pt-3 pb-[72px] border-t border-[var(--ln)] bg-[var(--sf-2)] shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
