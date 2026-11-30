import React, { useEffect, useMemo, useState } from 'react';
import { CodeExportView } from './components/CodeExportView';
import { SetupWorkspace } from './components/SetupWorkspace';
import { TimelineEditor } from './components/TimelineEditor';
import { TopBar, type StudioView } from './components/TopBar';
import { SAMPLE_PROJECTS } from './data/sampleProjects';
import {
  DEFAULT_PATCH_REFINE_PROMPT,
  DEFAULT_TRANSCRIPT_ONLY_PROMPT,
  DEFAULT_VIDEO_CHUNK_PROMPT,
} from './prompts/edlPrompts';
import type { EditDecisionList, ProjectSettings } from './types/edl';
import { downloadRemotionProjectZip, generateRemotionProject } from './utils/remotionGenerator';
import { computeTimelineMapping, isValidRemotionVersion } from './utils/time';

export default function App() {
  const initialSample = SAMPLE_PROJECTS.en;

  const [activeView, setActiveView] = useState<StudioView>('setup');
  const [settings, setSettings] = useState<ProjectSettings>(initialSample.settings);
  const [edl, setEdl] = useState<EditDecisionList>(initialSample.edl);
  const [videoDuration, setVideoDuration] = useState<number>(initialSample.durationSeconds);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFileName, setVideoFileName] = useState<string | null>(null);

  const [prompts, setPrompts] = useState({
    videoChunk: DEFAULT_VIDEO_CHUNK_PROMPT,
    transcriptOnly: DEFAULT_TRANSCRIPT_ONLY_PROMPT,
    patchRefine: DEFAULT_PATCH_REFINE_PROMPT,
  });

  useEffect(() => {
    return () => {
      if (videoUrl) {
        URL.revokeObjectURL(videoUrl);
      }
    };
  }, [videoUrl]);

  const mapping = useMemo(
    () => computeTimelineMapping(videoDuration, edl.cuts, settings.fps),
    [videoDuration, edl.cuts, settings.fps]
  );

  const canExport = isValidRemotionVersion(settings.remotionVersion);

  const handleUpdateSettings = (patch: Partial<ProjectSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  };

  const handleLoadSample = (key: 'en' | 'ar') => {
    const sample = SAMPLE_PROJECTS[key];
    setSettings((prev) => ({
      ...sample.settings,
      remotionVersion: isValidRemotionVersion(prev.remotionVersion)
        ? prev.remotionVersion
        : sample.settings.remotionVersion,
    }));
    setEdl(sample.edl);
    setVideoDuration(sample.durationSeconds);
  };

  const handleVideoSelected = (file: File, objectUrl: string, duration: number) => {
    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
    }
    setVideoUrl(objectUrl);
    setVideoFileName(file.name);
    setVideoDuration(duration);
    setSettings((prev) => ({ ...prev, videoFileName: file.name }));
  };

  const handleDownloadZip = async (overrideFiles?: Record<string, string>) => {
    if (!canExport) return;
    const files =
      overrideFiles ?? generateRemotionProject(settings, edl, videoDuration).files;
    await downloadRemotionProjectZip(settings.projectName, files);
  };

  return (
    <div dir="ltr" className="h-screen w-screen flex flex-col bg-[#0B0D11] text-slate-100 overflow-hidden">
      <TopBar
        activeView={activeView}
        onSelectView={setActiveView}
        onDownloadZip={() => handleDownloadZip()}
        canExport={canExport}
      />

      {activeView === 'setup' && (
        <SetupWorkspace
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onLoadSample={handleLoadSample}
          onVideoSelected={handleVideoSelected}
          videoFileName={videoFileName}
          videoDuration={videoDuration}
          hasVideoUrl={Boolean(videoUrl)}
          onOpenTimeline={() => setActiveView('timeline')}
          prompts={prompts}
          onUpdatePrompts={setPrompts}
        />
      )}

      {activeView === 'timeline' && (
        <TimelineEditor
          settings={settings}
          edl={edl}
          videoDuration={videoDuration}
          videoUrl={videoUrl}
          videoFileName={videoFileName}
          mapping={mapping}
          onUpdateEdl={setEdl}
          onVideoSelected={handleVideoSelected}
        />
      )}

      {activeView === 'export' && (
        <CodeExportView
          settings={settings}
          edl={edl}
          videoDuration={videoDuration}
          onDownloadZip={(files) => handleDownloadZip(files)}
        />
      )}
    </div>
  );
}
