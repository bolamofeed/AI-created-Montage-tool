/**
 * Editable Gemini prompts for AutoCut Studio.
 * Stage 1 exposes these templates in the Settings panel so creators can inspect and tune them
 * before Stage 2 connects the live Gemini API pipeline.
 */

export const DEFAULT_VIDEO_CHUNK_PROMPT = `Analyze this video segment and return the EDL as JSON.

CONTEXT
- Video type: {{VIDEO_TYPE}}
- Editing style: {{STYLE}}
- Target aspect ratio: {{ASPECT}}   FPS: {{FPS}}
- Subtitle language: {{SUB_LANG}}   Subtitle style: {{SUB_STYLE}}
- Enabled modules: {{ENABLED_MODULES}}  (only fill the arrays for enabled modules; return [] for the rest)
- Chunk range: {{CHUNK_START}}s to {{CHUNK_END}}s (absolute original time)
- Summary of previous chunks (for continuity): {{PREV_SUMMARY}}
- User instructions: {{USER_INSTRUCTIONS}}

TASKS
1. TRANSCRIPT: Transcribe all speech with word-level timestamps and speaker labels where possible. Preserve Arabic/English mixed words and Arabic-Indic or Western digits exactly as spoken/written.
2. SCENES: Split into scenes by topic or visual change. Give each a one-line description and an energy score from 1 to 10.
3. CUTS: List segments to REMOVE, with a reason: silence (> 0.6s), filler (um/uh/like/يعني/ايه), false_start, repeated_take, mistake, dead_air, off_topic. Keep natural pauses of up to 0.4s for pacing. Never remove a pause that sets up a punchline.
4. HIGHLIGHTS: Mark key moments (joke, reveal, key_point, punchline, emotional_peak, call_to_action) with an importance score from 1 to 10.
5. SUBTITLES: Group words into caption chunks.
   - Maximum 2 lines, maximum 42 characters per line (maximum 3 words per chunk for short-form styles).
   - Never split a phrase awkwardly (e.g. between an English article/preposition and its noun, or an Arabic conjunction/preposition like و، في، من، على، إلى، عن، ب، ل and its following word).
   - Mark emphasized words (stressed, important, funny) with emphasis: true.
   - Each chunk lasts between 0.8s and 4s.
6. VFX: Place effects only on highlights or scene transitions.
   - Density limits: fast-paced = 1 effect per 6-10s, cinematic = 1 per 20s, minimal = 1 per 45s, hype = 1 per 3-5s.
   - Pair every effect with the reason it was chosen.
7. SFX: Place sound effects on transitions, text appearances, and emphasis hits. Sync them to the exact frame time of the visual event they accompany. Do not place SFX over speech peaks in a way that would mask words, and keep volume at 0.15 to 0.5 relative to speech.
8. MOTION GRAPHICS: Titles, lower thirds, callouts, emoji pops, progress bars, and keyword highlights. Give exact text, a position inside the safe area, and a duration of 1.5 to 5 seconds. Never cover the subtitle zone.
9. CHUNK SUMMARY: Write 2-3 sentences describing what happened, to be passed to the next chunk.

Return JSON only.`;

export const DEFAULT_TRANSCRIPT_ONLY_PROMPT = `Analyze this speech-only transcript window and return the EDL as JSON.

CONTEXT
- Video type: {{VIDEO_TYPE}}
- Editing style: {{STYLE}}
- Target aspect ratio: {{ASPECT}}   FPS: {{FPS}}
- Language: {{SUB_LANG}}
- Window range: {{CHUNK_START}}s to {{CHUNK_END}}s (absolute original time)
- Summary of previous chunks: {{PREV_SUMMARY}}
- User instructions: {{USER_INSTRUCTIONS}}

TRANSCRIPT LINES (absolute timestamps in seconds)
{{TRANSCRIPT_LINES}}

TASKS
- Use the exact absolute timestamps provided in [seconds] brackets.
- Return semantic cuts only (false_start, repeated_take, mistake, off_topic) — silence cuts are derived locally.
- Return scenes, highlights, vfx, sfx, motionGraphics, and chunkSummary.
- Return JSON only.`;

export const DEFAULT_PATCH_REFINE_PROMPT = `Apply the user's requested edit to the provided EDL slice and return JSON patch operations.
Return an array of patch operations with { op: "add" | "update" | "remove", track, id, item }.
Only modify items inside the provided slice.`;
