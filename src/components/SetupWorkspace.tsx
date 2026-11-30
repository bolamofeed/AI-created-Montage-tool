import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Film,
  FileVideo,
  Languages,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Upload,
} from 'lucide-react';
import { SAMPLE_PROJECTS } from '../data/sampleProjects';
import {
  DEFAULT_PATCH_REFINE_PROMPT,
  DEFAULT_TRANSCRIPT_ONLY_PROMPT,
  DEFAULT_VIDEO_CHUNK_PROMPT,
} from '../prompts/edlPrompts';
import type {
  AnalysisModel,
  ArabicFontOption,
  AspectRatio,
  EditingStyle,
  ProjectSettings,
  SubtitleLanguageOption,
  SubtitleStyle,
  TargetFps,
  VideoType,
} from '../types/edl';
import { isValidRemotionVersion } from '../utils/time';

interface SetupWorkspaceProps {
  settings: ProjectSettings;
  onUpdateSettings: (patch: Partial<ProjectSettings>) => void;
  onLoadSample: (key: 'en' | 'ar') => void;
  onVideoSelected: (file: File, objectUrl: string, duration: number) => void;
  videoFileName: string | null;
  videoDuration: number;
  hasVideoUrl: boolean;
  onOpenTimeline: () => void;
  prompts: {
    videoChunk: string;
    transcriptOnly: string;
    patchRefine: string;
  };
  onUpdatePrompts: (prompts: {
    videoChunk: string;
    transcriptOnly: string;
    patchRefine: string;
  }) => void;
}

export const SetupWorkspace: React.FC<SetupWorkspaceProps> = ({
  settings,
  onUpdateSettings,
  onLoadSample,
  onVideoSelected,
  videoFileName,
  videoDuration,
  hasVideoUrl,
  onOpenTimeline,
  prompts,
  onUpdatePrompts,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pickerNotice, setPickerNotice] = useState<string | null>(null);
  const [activePromptTab, setActivePromptTab] = useState<'video' | 'transcript' | 'patch'>('video');

  const remotionValid = isValidRemotionVersion(settings.remotionVersion);

  const handleFileObject = (file: File) => {
    const objectUrl = URL.createObjectURL(file);
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.src = objectUrl;
    probe.onloadedmetadata = () => {
      const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 60;
      onVideoSelected(file, objectUrl, dur);
      setPickerNotice(`Bound local video "${file.name}" (${dur.toFixed(1)}s) to preview player.`);
    };
    probe.onerror = () => {
      onVideoSelected(file, objectUrl, videoDuration || 60);
      setPickerNotice(
        `Selected "${file.name}" — browser could not probe metadata (codec may require local Remotion render).`
      );
    };
  };

  const handlePickVideo = async () => {
    setPickerNotice(null);
    const win = window as unknown as {
      showOpenFilePicker?: (opts?: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
    };

    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const handles = await win.showOpenFilePicker({
          multiple: false,
          types: [
            {
              description: 'Video files',
              accept: {
                'video/*': ['.mp4', '.mov', '.webm', '.mkv', '.m4v'],
              },
            },
          ],
        });
        if (handles[0]) {
          const file = await handles[0].getFile();
          handleFileObject(file);
          return;
        }
      } catch (err) {
        // User cancelled vs cross-origin iframe SecurityError fallback
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        // Fall through cleanly to <input type="file">
      }
    }

    fileInputRef.current?.click();
  };

  const handleSubtitleLanguageChange = (opt: SubtitleLanguageOption) => {
    if (opt === 'ar-EG') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'ar-EG',
        isRtl: true,
        whisperLanguage: 'arabic',
      });
    } else if (opt === 'ar-MSA') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'ar',
        isRtl: true,
        whisperLanguage: 'arabic',
      });
    } else if (opt === 'en') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'en',
        isRtl: false,
        whisperLanguage: 'english',
      });
    } else if (opt === 'auto') {
      onUpdateSettings({
        subtitleLanguageOption: 'auto',
        language: 'auto',
      });
    } else {
      onUpdateSettings({
        subtitleLanguageOption: 'other',
        language: settings.language === 'en' || settings.language.startsWith('ar') ? 'other' : settings.language,
      });
    }
  };

  return (
    <div className="flex-1 overflow-y-auto px-6 py-6">
      <div className="max-w-[1360px] mx-auto space-y-6">
        {/* Stage 1 Intro & Sample Loader Strip */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Left: Local Video Drop / Picker */}
          <div className="lg:col-span-5 bg-[#13161D] border border-white/10 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-3">
                <h1 className="text-base font-semibold text-slate-100">
                  Source Video &amp; Local Preview
                </h1>
                <span className="text-xs text-teal-400 font-mono">Stage 1 · Offline Core</span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed mb-4">
                Bind a local MP4, MOV, or WebM file via Object URL for instant live Remotion preview.
                Upload, Gemini analysis, Whisper, and FFmpeg proxy execute in Stage 2/3.
              </p>

              <div className="border border-dashed border-white/15 rounded-lg bg-[#0B0D11] p-5 text-center">
                <FileVideo className="w-8 h-8 text-amber-400 mx-auto mb-2.5" />
                <div className="text-sm font-medium text-slate-200 mb-1">
                  {videoFileName ? videoFileName : 'No local video file bound'}
                </div>
                <div className="text-xs text-slate-400 font-mono mb-4">
                  {hasVideoUrl
                    ? `Active Object URL · ${videoDuration.toFixed(1)}s`
                    : 'Placeholder scene cards active until a file is bound'}
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="video/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleFileObject(file);
                  }}
                />

                <div className="flex items-center justify-center gap-3 flex-wrap">
                  <button
                    type="button"
                    onClick={handlePickVideo}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Select Local Video
                  </button>
                  <button
                    type="button"
                    onClick={onOpenTimeline}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium border border-white/15 text-slate-200 hover:bg-white/5 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <Film className="w-3.5 h-3.5" />
                    Open Timeline &amp; Preview
                  </button>
                </div>
              </div>
            </div>

            {pickerNotice && (
              <div className="mt-3 text-xs text-teal-300 bg-teal-500/10 border border-teal-500/25 rounded-lg px-3 py-2">
                {pickerNotice}
              </div>
            )}
          </div>

          {/* Right: Load Sample Project (English & Arabic) */}
          <div className="lg:col-span-7 bg-[#13161D] border border-white/10 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-2">
                <h2 className="text-base font-semibold text-slate-100">
                  Load Sample Project
                </h2>
                <span className="text-xs text-slate-400">
                  Full EDL · Cuts · Subtitles · VFX · SFX · Motion Graphics
                </span>
              </div>
              <p className="text-xs text-slate-400 mb-4">
                Test the multi-track timeline, local subtitle grouping, RTL Arabic shaping, live
                @remotion/player preview, and ZIP exporter immediately with either sample preset.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {(['en', 'ar'] as const).map((key) => {
                  const preset = SAMPLE_PROJECTS[key];
                  const isArabic = key === 'ar';
                  return (
                    <div
                      key={key}
                      className="border border-white/10 bg-[#0B0D11] rounded-lg p-4 flex flex-col justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="text-xs font-mono text-amber-400">
                            {isArabic ? 'AR-EG + EN · RTL' : 'EN · LTR'}
                          </span>
                          <span className="text-xs font-mono text-slate-500">
                            {preset.durationSeconds}s · {preset.settings.fps}fps
                          </span>
                        </div>
                        <div
                          dir="auto"
                          className="text-sm font-semibold text-slate-100 mb-1"
                        >
                          {preset.title}
                        </div>
                        <div dir="auto" className="text-xs text-slate-400 leading-relaxed">
                          {preset.subtitle}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          onLoadSample(key);
                          onOpenTimeline();
                        }}
                        className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold bg-[#1A1E28] hover:bg-teal-500/20 text-teal-300 border border-teal-500/30 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Load {isArabic ? 'Arabic' : 'English'} Sample
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between text-xs text-slate-400 flex-wrap gap-2">
              <span>Current active project: <strong className="text-slate-200">{settings.projectName}</strong></span>
              <span className="font-mono">
                {settings.aspectRatio} · {settings.fps}fps · {settings.isRtl ? `RTL (${settings.arabicFont})` : 'LTR'}
              </span>
            </div>
          </div>
        </div>

        {/* Settings Grid & Free Stack */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Core Video & Language Settings */}
          <div className="lg:col-span-8 bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-5">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h2 className="text-base font-semibold text-slate-100">
                Project, Language &amp; Export Settings
              </h2>
              <span className="text-xs text-slate-400 font-mono">
                language: {settings.language} · isRtl: {String(settings.isRtl)}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Project Name</span>
                <input
                  type="text"
                  dir="auto"
                  value={settings.projectName}
                  onChange={(e) => onUpdateSettings({ projectName: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Video Type</span>
                <select
                  value={settings.videoType}
                  onChange={(e) => onUpdateSettings({ videoType: e.target.value as VideoType })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="vlog">YouTube Vlog</option>
                  <option value="tutorial">Tutorial</option>
                  <option value="podcast">Podcast</option>
                  <option value="short_form">Short-Form / Reels / TikTok</option>
                  <option value="ad">Ad / Promo</option>
                  <option value="gaming">Gaming</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Editing Style</span>
                <select
                  value={settings.editingStyle}
                  onChange={(e) =>
                    onUpdateSettings({ editingStyle: e.target.value as EditingStyle })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="fast_paced">Fast-Paced</option>
                  <option value="cinematic">Cinematic</option>
                  <option value="minimal">Minimal</option>
                  <option value="hype">Hype / Meme</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Aspect Ratio</span>
                <select
                  value={settings.aspectRatio}
                  onChange={(e) => onUpdateSettings({ aspectRatio: e.target.value as AspectRatio })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="16:9">16:9 Landscape (1920x1080)</option>
                  <option value="9:16">9:16 Vertical (1080x1920)</option>
                  <option value="1:1">1:1 Square (1080x1080)</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Target FPS</span>
                <select
                  value={settings.fps}
                  onChange={(e) =>
                    onUpdateSettings({ fps: Number(e.target.value) as TargetFps })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value={24}>24 fps</option>
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Subtitle Style</span>
                <select
                  value={settings.subtitleStyle}
                  onChange={(e) =>
                    onUpdateSettings({ subtitleStyle: e.target.value as SubtitleStyle })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="karaoke">Karaoke Word-by-Word</option>
                  <option value="classic_bottom">Classic Bottom</option>
                  <option value="bold_center">Bold Center</option>
                </select>
              </label>
            </div>

            {/* Language & RTL Section */}
            <div className="pt-4 border-t border-white/10 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Languages className="w-4 h-4 text-teal-400" />
                <span>Language, Arabic Fonts &amp; RTL Configuration</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Subtitle Language
                  </span>
                  <select
                    value={settings.subtitleLanguageOption}
                    onChange={(e) =>
                      handleSubtitleLanguageChange(e.target.value as SubtitleLanguageOption)
                    }
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    <option value="auto">Auto-detect</option>
                    <option value="ar-EG">Arabic (Egyptian)</option>
                    <option value="ar-MSA">Arabic (Modern Standard)</option>
                    <option value="en">English</option>
                    <option value="other">Other</option>
                  </select>
                </label>

                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Arabic Subtitle Font
                  </span>
                  <select
                    value={settings.arabicFont}
                    onChange={(e) =>
                      onUpdateSettings({ arabicFont: e.target.value as ArabicFontOption })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    <option value="Cairo">Cairo (Default · Arabic subset)</option>
                    <option value="Tajawal">Tajawal (Arabic subset)</option>
                    <option value="NotoNaskhArabic">Noto Naskh Arabic (Arabic subset)</option>
                    <option value="system">System Arabic Fallback</option>
                  </select>
                </label>

                <div className="flex flex-col justify-end">
                  <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 cursor-pointer">
                    <span className="text-xs font-medium text-slate-200">
                      RTL Layout (`isRtl`)
                    </span>
                    <input
                      type="checkbox"
                      checked={settings.isRtl}
                      onChange={(e) => onUpdateSettings({ isRtl: e.target.checked })}
                      className="accent-teal-500 w-4 h-4"
                    />
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Whisper Language (Stored for Stage 2/3)
                  </span>
                  <input
                    type="text"
                    value={settings.whisperLanguage}
                    onChange={(e) => onUpdateSettings({ whisperLanguage: e.target.value })}
                    placeholder="e.g. arabic, english"
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                  <span className="block mt-1.5 text-xs text-slate-400">
                    Multilingual Whisper models (e.g. <code className="text-amber-300">whisper-small</code> / <code className="text-amber-300">whisper-base</code>) must be used for Arabic—never <code className="text-slate-300">.en</code> models.
                  </span>
                </label>

                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Target Remotion Version (Pinned in Export)
                  </span>
                  <input
                    type="text"
                    value={settings.remotionVersion}
                    onChange={(e) => onUpdateSettings({ remotionVersion: e.target.value })}
                    placeholder="4.0.547"
                    className={`w-full px-3 py-2 rounded-lg bg-[#0B0D11] border text-sm font-mono text-slate-100 focus:outline-none ${
                      remotionValid
                        ? 'border-white/10 focus:border-amber-500'
                        : 'border-red-500/70 focus:border-red-400'
                    }`}
                  />
                  <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-400">
                      Check the latest with: <code className="text-teal-300">npm view remotion version</code>
                    </span>
                    {!remotionValid && (
                      <span className="text-red-400 font-medium">Must match 4.x.y</span>
                    )}
                  </div>
                </label>
              </div>
            </div>

            {/* Enabled Modules & Instructions */}
            <div className="pt-4 border-t border-white/10 space-y-4">
              <div className="text-xs font-medium text-slate-300">Active Pipeline Modules</div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                {(
                  [
                    ['autoCuts', 'Auto-Cuts'],
                    ['subtitles', 'Subtitles'],
                    ['vfx', 'VFX'],
                    ['sfx', 'SFX'],
                    ['motionGraphics', 'Motion Graphics'],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-xs text-slate-200 cursor-pointer hover:border-white/20"
                  >
                    <input
                      type="checkbox"
                      checked={settings.modules[key]}
                      onChange={(e) =>
                        onUpdateSettings({
                          modules: { ...settings.modules, [key]: e.target.checked },
                        })
                      }
                      className="accent-amber-500 w-3.5 h-3.5"
                    />
                    <span className="whitespace-nowrap">{label}</span>
                  </label>
                ))}
              </div>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">
                  Editing Instructions (Optional)
                </span>
                <textarea
                  rows={2}
                  dir="auto"
                  value={settings.customInstructions}
                  onChange={(e) => onUpdateSettings({ customInstructions: e.target.value })}
                  placeholder="e.g. Remove silences longer than 0.7s, keep the jokes, never split Arabic conjunctions..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </label>
            </div>
          </div>

          {/* Right Column: Model Selector + Free Stack Panel */}
          <div className="lg:col-span-4 space-y-6">
            <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-semibold text-slate-100">
                Analysis Model (Stage 2 Ready)
              </h3>
              <select
                value={settings.model}
                onChange={(e) =>
                  onUpdateSettings({ model: e.target.value as AnalysisModel })
                }
                className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
              >
                <option value="gemini-2.5-flash">gemini-2.5-flash (Default)</option>
                <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</option>
                <option value="gemini-2.5-pro">gemini-2.5-pro</option>
              </select>
              {settings.model === 'gemini-2.5-pro' ? (
                <div className="flex items-start gap-2 text-xs text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-lg p-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Note: <code className="font-mono">gemini-2.5-pro</code> may not be available or may have tight daily limits on the Gemini API free tier.
                  </span>
                </div>
              ) : (
                <p className="text-xs text-slate-400">
                  AI chat and patch refinement calls use <code className="text-teal-300">gemini-2.5-flash-lite</code> with sliced EDL context.
                </p>
              )}
            </div>

            <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <ShieldAlert className="w-4 h-4 text-amber-400" />
                <span>Free Stack &amp; Licensing</span>
              </div>

              <ul className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-slate-100">Remotion Free License:</strong> Free for individuals and teams up to 3 people. Renders locally via Node + FFmpeg (no Remotion Lambda or cloud render services).
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-slate-100">Gemini API Free Tier:</strong> Configured for <code className="font-mono">gemini-2.5-flash</code> / <code className="font-mono">flash-lite</code> with <code className="font-mono">LOW</code> media resolution.
                  </span>
                </li>
                <li className="flex items-start gap-2 text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    <strong>Do not enable billing</strong> on your Google Cloud project if you want to stay strictly within the free tier.
                  </span>
                </li>
              </ul>

              <div className="pt-3 border-t border-white/10 text-xs text-slate-400 leading-relaxed">
                Privacy notice: Free-tier Gemini content may be used to improve Google products.
              </div>
            </div>
          </div>
        </div>

        {/* Editable Prompt Templates */}
        <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Editable Gemini Prompt Templates
              </h2>
              <p className="text-xs text-slate-400">
                Inspect and tune prompts in Stage 1 ahead of connecting the Stage 2 analysis pipeline.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 p-1 bg-[#0B0D11] rounded-lg border border-white/10">
                {(
                  [
                    ['video', 'Video Chunk'],
                    ['transcript', 'Transcript-Only'],
                    ['patch', 'Patch Refine'],
                  ] as const
                ).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActivePromptTab(tab)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      activePromptTab === tab
                        ? 'bg-[#1A1E28] text-amber-400'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() =>
                  onUpdatePrompts({
                    videoChunk: DEFAULT_VIDEO_CHUNK_PROMPT,
                    transcriptOnly: DEFAULT_TRANSCRIPT_ONLY_PROMPT,
                    patchRefine: DEFAULT_PATCH_REFINE_PROMPT,
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs text-slate-300 border border-white/10 hover:bg-white/5 whitespace-nowrap cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset Prompts
              </button>
            </div>
          </div>

          <textarea
            rows={8}
            value={
              activePromptTab === 'video'
                ? prompts.videoChunk
                : activePromptTab === 'transcript'
                  ? prompts.transcriptOnly
                  : prompts.patchRefine
            }
            onChange={(e) => {
              const val = e.target.value;
              if (activePromptTab === 'video') {
                onUpdatePrompts({ ...prompts, videoChunk: val });
              } else if (activePromptTab === 'transcript') {
                onUpdatePrompts({ ...prompts, transcriptOnly: val });
              } else {
                onUpdatePrompts({ ...prompts, patchRefine: val });
              }
            }}
            className="w-full px-3.5 py-3 rounded-lg bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-200 leading-relaxed focus:outline-none focus:border-amber-500"
          />
        </div>
      </div>
    </div>
  );
};
