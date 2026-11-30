import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  FileCode2,
  FolderOpen,
  Music2,
} from 'lucide-react';
import type { EditDecisionList, ProjectSettings } from '../types/edl';
import { generateRemotionProject } from '../utils/remotionGenerator';
import { isValidRemotionVersion } from '../utils/time';

interface CodeExportViewProps {
  settings: ProjectSettings;
  edl: EditDecisionList;
  videoDuration: number;
  onDownloadZip: (files: Record<string, string>) => void;
}

export const CodeExportView: React.FC<CodeExportViewProps> = ({
  settings,
  edl,
  videoDuration,
  onDownloadZip,
}) => {
  const versionValid = isValidRemotionVersion(settings.remotionVersion);

  const generated = useMemo(
    () => generateRemotionProject(settings, edl, videoDuration),
    [settings, edl, videoDuration]
  );

  const fileNames = useMemo(() => Object.keys(generated.files), [generated.files]);
  const [selectedFile, setSelectedFile] = useState<string>('package.json');
  const [copiedFile, setCopiedFile] = useState<string | null>(null);

  const activeFile = generated.files[selectedFile] !== undefined ? selectedFile : fileNames[0];
  const activeContent = generated.files[activeFile] ?? '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopiedFile(activeFile);
      window.setTimeout(() => setCopiedFile(null), 1800);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#0B0D11]">
      {/* Export Top Summary Bar */}
      <div className="px-6 py-3.5 border-b border-white/10 bg-[#13161D] flex items-center justify-between gap-4 flex-wrap">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-slate-100">
            Generated Remotion Project ({fileNames.length} files)
          </h2>
          <div className="text-xs text-slate-400 font-mono">
            Remotion v{settings.remotionVersion} · staticFile(&quot;{settings.videoFileName}&quot;) · Local Node + FFmpeg Render
          </div>
        </div>

        <div className="flex items-center gap-3">
          {!versionValid && (
            <span className="inline-flex items-center gap-1.5 text-xs text-red-300 bg-red-500/10 border border-red-500/30 px-3 py-1.5 rounded-lg">
              <AlertTriangle className="w-3.5 h-3.5" />
              Fix Remotion version in Settings (must be 4.x.y)
            </span>
          )}
          <button
            type="button"
            disabled={!versionValid}
            onClick={() => onDownloadZip(generated.files)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Download as ZIP
          </button>
        </div>
      </div>

      {/* File Tree + Code Viewer */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
        {/* Left File Tree & SFX Checklist */}
        <aside className="lg:col-span-3 border-b lg:border-b-0 lg:border-r border-white/10 bg-[#13161D] flex flex-col min-h-0">
          <div className="px-4 py-2.5 border-b border-white/10 flex items-center gap-2 text-xs font-medium text-slate-300">
            <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
            <span>Project Files</span>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
            {fileNames.map((filePath) => {
              const isSelected = filePath === activeFile;
              return (
                <button
                  key={filePath}
                  type="button"
                  onClick={() => setSelectedFile(filePath)}
                  className={`w-full text-left px-3 py-1.5 rounded-md text-xs font-mono flex items-center gap-2 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[#1A1E28] text-amber-400 border border-amber-500/30'
                      : 'text-slate-300 hover:bg-white/5 border border-transparent'
                  }`}
                >
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{filePath}</span>
                </button>
              );
            })}
          </div>

          {/* Required /public/sfx/ Assets */}
          <div className="p-4 border-t border-white/10 bg-[#0F1218] space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
              <Music2 className="w-3.5 h-3.5" />
              <span>Required /public/sfx/ Files</span>
            </div>
            {generated.requiredSfxFiles.length > 0 ? (
              <ul className="space-y-1 text-[11px] font-mono text-slate-300 max-h-28 overflow-y-auto">
                {generated.requiredSfxFiles.map((path) => (
                  <li key={path}>public/{path}</li>
                ))}
              </ul>
            ) : (
              <p className="text-[11px] text-slate-500">No enabled SFX tracks.</p>
            )}
          </div>
        </aside>

        {/* Right Code Viewer */}
        <div className="lg:col-span-9 flex flex-col min-h-0 bg-[#0B0D11]">
          <div className="px-4 py-2 border-b border-white/10 bg-[#13161D] flex items-center justify-between gap-3">
            <span className="text-xs font-mono text-slate-200">{activeFile}</span>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[#0B0D11] border border-white/10 text-slate-200 hover:border-teal-400/50 whitespace-nowrap cursor-pointer"
            >
              {copiedFile === activeFile ? (
                <>
                  <Check className="w-3.5 h-3.5 text-teal-400" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy File
                </>
              )}
            </button>
          </div>

          <pre
            dir="ltr"
            className="flex-1 overflow-auto p-5 text-xs font-mono text-slate-200 leading-relaxed whitespace-pre"
          >
            {activeContent}
          </pre>
        </div>
      </div>
    </div>
  );
};
