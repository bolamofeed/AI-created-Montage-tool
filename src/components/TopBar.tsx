import React from 'react';
import { Download } from 'lucide-react';

export type StudioView = 'setup' | 'timeline' | 'export';

interface TopBarProps {
  activeView: StudioView;
  onSelectView: (view: StudioView) => void;
  onDownloadZip: () => void;
  canExport: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  onSelectView,
  onDownloadZip,
  canExport,
}) => {
  const navItems: Array<{ id: StudioView; label: string }> = [
    { id: 'setup', label: 'Setup & Settings' },
    { id: 'timeline', label: 'Timeline & Preview' },
    { id: 'export', label: 'Remotion Export' },
  ];

  return (
    <header className="h-14 border-b border-white/10 bg-[#13161D] px-6 flex items-center justify-between gap-8 shrink-0">
      <a
        href="#top"
        onClick={(e) => {
          e.preventDefault();
          onSelectView('setup');
        }}
        className="text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0 font-display"
      >
        AutoCut Studio
      </a>

      <nav className="flex items-center gap-6 overflow-x-auto">
        {navItems.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectView(item.id)}
              className={`py-4 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isActive
                  ? 'border-amber-500 text-amber-400'
                  : 'border-transparent text-slate-400 hover:text-slate-100'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      <div className="shrink-0">
        <button
          type="button"
          onClick={onDownloadZip}
          disabled={!canExport}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          Download Remotion ZIP
        </button>
      </div>
    </header>
  );
};
