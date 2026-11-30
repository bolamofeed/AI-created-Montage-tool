import React from 'react';
import { Download } from 'lucide-react';

export type StudioView = 'setup' | 'timeline' | 'export';
export type PipelineStageStep = 'uploading' | 'analyzing' | 'planning' | 'generating';

interface TopBarProps {
  activeView: StudioView;
  onSelectView: (view: StudioView) => void;
  onDownloadZip: () => void;
  canExport: boolean;
  pipelineStage: PipelineStageStep;
}

const STAGE_STEPS: Array<{ id: PipelineStageStep; label: string }> = [
  { id: 'uploading', label: 'Uploading' },
  { id: 'analyzing', label: 'Analyzing' },
  { id: 'planning', label: 'Planning' },
  { id: 'generating', label: 'Generating Code' },
];

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  onSelectView,
  onDownloadZip,
  canExport,
  pipelineStage,
}) => {
  const navItems: Array<{ id: StudioView; label: string }> = [
    { id: 'setup', label: 'Setup & Settings' },
    { id: 'timeline', label: 'Timeline & Preview' },
    { id: 'export', label: 'Remotion Export' },
  ];

  const activeStageIdx = STAGE_STEPS.findIndex((s) => s.id === pipelineStage);

  return (
    <header className="h-14 border-b border-white/10 bg-[#13161D] px-6 flex items-center justify-between gap-6 shrink-0">
      <div className="flex items-center gap-5 min-w-0">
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

        {/* Stage Indicator: Uploading -> Analyzing -> Planning -> Generating Code */}
        <div
          aria-label="Pipeline stage"
          className="hidden xl:flex items-center gap-1.5 text-[11px] font-mono bg-[#0B0D11] border border-white/10 rounded-lg px-2.5 py-1"
        >
          {STAGE_STEPS.map((step, idx) => {
            const isCurrent = idx === activeStageIdx;
            const isDone = idx < activeStageIdx;
            return (
              <React.Fragment key={step.id}>
                <span
                  className={
                    isCurrent
                      ? 'text-amber-400 font-semibold'
                      : isDone
                        ? 'text-teal-400'
                        : 'text-slate-500'
                  }
                >
                  {step.label}
                </span>
                {idx < STAGE_STEPS.length - 1 && (
                  <span className="text-slate-600" aria-hidden="true">
                    →
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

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
