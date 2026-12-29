import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Paperclip } from 'lucide-react';

const ContextMenuOption: React.FC<{
  icon: React.ReactNode;
  iconBgClass: string;
  title: string;
  description: string;
  onClick: () => void;
}> = ({ icon, iconBgClass, title, description, onClick }) => (
  <button
    type="button"
    role="menuitem"
    onClick={onClick}
    className="w-full text-left p-2 rounded-lg hover:bg-accent text-foreground flex items-start gap-3 transition-colors motion-reduce:transition-none group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
  >
    <div
      aria-hidden="true"
      className={`h-8 w-8 rounded-lg flex items-center justify-center shrink-0 transition-colors motion-reduce:transition-none ${iconBgClass}`}
    >
      {icon}
    </div>
    <div className="min-w-0 flex-1">
      <div className="text-xs font-semibold">{title}</div>
      <div className="text-[10px] text-muted-foreground mt-0.5 leading-normal">{description}</div>
    </div>
  </button>
);

const AddContextMenu: React.FC<{
  id: string;
  onUploadPdf?: () => void;
  onUploadMarkdown?: () => void;
  onPickImage?: () => void;
  onClose: () => void;
}> = ({ id, onUploadPdf, onUploadMarkdown, onPickImage, onClose }) => (
  <div
    id={id}
    role="menu"
    aria-label="Add files"
    className="absolute bottom-full left-0 mb-1.5 w-64 rounded-xl border border-border bg-popover text-popover-foreground shadow-card p-1.5 z-[100] flex flex-col gap-1 animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none"
  >
    <ContextMenuOption
      icon={<FileText size={16} />}
      iconBgClass="bg-red-500/10 text-red-500 group-hover:bg-red-500/20"
      title="Upload PDF Document"
      description="Import academic papers, reports, or articles."
      onClick={() => { onUploadPdf?.(); onClose(); }}
    />
    <ContextMenuOption
      icon={<FileText size={16} />}
      iconBgClass="bg-indigo-500/10 text-indigo-500 group-hover:bg-indigo-500/20"
      title="Upload Markdown"
      description="Import structured notes, outlines, or text."
      onClick={() => { onUploadMarkdown?.(); onClose(); }}
    />
    {onPickImage && (
      <ContextMenuOption
        icon={<ImageIcon size={16} />}
        iconBgClass="bg-emerald-500/10 text-emerald-600 group-hover:bg-emerald-500/20"
        title="Attach image"
        description="Send with your message. Needs a vision model."
        onClick={onPickImage}
      />
    )}
  </div>
);

function useMenuDismiss(
  isOpen: boolean,
  containerRef: React.RefObject<HTMLDivElement>,
  triggerRef: React.RefObject<HTMLButtonElement>,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, containerRef, triggerRef, onClose]);
}

/** Paperclip menu for uploading PDF/Markdown sources or attaching an image. */
export const AddContextButton: React.FC<{
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
  onAttachImage?: (file: File) => void;
}> = ({ onUploadMarkdown, onUploadPdf, onAttachImage }) => {
  const [isOpen, setIsOpen] = useState(false);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const closeMenu = useCallback(() => setIsOpen(false), []);

  useMenuDismiss(isOpen, containerRef, triggerRef, closeMenu);

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) onAttachImage?.(file);
    e.target.value = '';
    setIsOpen(false);
  };

  return (
    <div ref={containerRef} className="relative shrink-0 self-center pl-2">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen(v => !v)}
        className="h-8 w-8 flex items-center justify-center rounded-lg border border-border hover:bg-accent text-muted-foreground hover:text-foreground transition-all duration-200 motion-reduce:transition-none shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title="Add files"
        aria-label="Add files"
        aria-expanded={isOpen}
        aria-haspopup="menu"
        aria-controls={isOpen ? menuId : undefined}
      >
        <Paperclip
          size={14}
          aria-hidden="true"
          className={`transition-transform duration-200 motion-reduce:transition-none ${isOpen ? 'rotate-45 text-primary' : ''}`}
        />
      </button>

      {isOpen && (
        <AddContextMenu
          id={menuId}
          onUploadPdf={onUploadPdf}
          onUploadMarkdown={onUploadMarkdown}
          onPickImage={onAttachImage ? () => imageInputRef.current?.click() : undefined}
          onClose={closeMenu}
        />
      )}

      {onAttachImage && (
        <input ref={imageInputRef} type="file" accept="image/*" className="hidden" onChange={handleImageChange} />
      )}
    </div>
  );
};
