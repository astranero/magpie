import React, { useEffect, useRef, useState } from 'react';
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
    onClick={onClick}
    className="w-full text-left p-2 rounded-lg hover:bg-accent text-foreground flex items-start gap-3 transition-colors group"
  >
    <div className={`h-8 w-8 rounded-lg flex items-center justify-center shrink-0 transition-colors ${iconBgClass}`}>
      {icon}
    </div>
    <div className="min-w-0 flex-1">
      <div className="text-xs font-semibold">{title}</div>
      <div className="text-[10px] text-muted-foreground mt-0.5 leading-normal">{description}</div>
    </div>
  </button>
);

const AddContextMenu: React.FC<{
  onUploadPdf?: () => void;
  onUploadMarkdown?: () => void;
  onPickImage?: () => void;
  onClose: () => void;
}> = ({ onUploadPdf, onUploadMarkdown, onPickImage, onClose }) => (
  <div className="absolute bottom-full left-0 mb-1.5 w-64 rounded-xl border border-border bg-popover text-popover-foreground shadow-card p-1.5 z-[100] flex flex-col gap-1 animate-in fade-in slide-in-from-bottom-2">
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

/** Paperclip menu for uploading PDF/Markdown sources or attaching an image. */
export const AddContextButton: React.FC<{
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
  onAttachImage?: (file: File) => void;
}> = ({ onUploadMarkdown, onUploadPdf, onAttachImage }) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isOpen]);

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) onAttachImage?.(file);
    e.target.value = '';
    setIsOpen(false);
  };

  return (
    <div ref={containerRef} className="relative shrink-0 self-center pl-2">
      <button
        type="button"
        onClick={() => setIsOpen(v => !v)}
        className="h-8 w-8 flex items-center justify-center rounded-lg border border-border hover:bg-accent text-muted-foreground hover:text-foreground transition-all duration-200 shadow-sm focus:outline-none"
        title="Add files"
        aria-label="Add files"
      >
        <Paperclip size={14} className={`transition-transform duration-200 ${isOpen ? 'rotate-45 text-primary' : ''}`} />
      </button>

      {isOpen && (
        <AddContextMenu
          onUploadPdf={onUploadPdf}
          onUploadMarkdown={onUploadMarkdown}
          onPickImage={onAttachImage ? () => imageInputRef.current?.click() : undefined}
          onClose={() => setIsOpen(false)}
        />
      )}

      {onAttachImage && (
        <input ref={imageInputRef} type="file" accept="image/*" className="hidden" onChange={handleImageChange} />
      )}
    </div>
  );
};
