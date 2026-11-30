/**
 * Editable Gemini prompts for AutoCut Studio.
 * Prompts live in one place and are exposed in the Prompt Tuner UI on the Setup screen.
 * Stage 2 instructs Gemini to return word-level `transcript` timestamps ONLY (subtitles are grouped locally).
 */

export const ARABIC_LANGUAGE_GUIDANCE = `ARABIC & MIXED-LANGUAGE RULES
- If speech is Egyptian Arabic (ar-EG), transcribe the exact Egyptian dialect words as spoken (e.g. "عشان", "دلوقتي", "النهاردة", "ازاي", "هنتكلم") — NEVER translate or rewrite Egyptian dialect into Modern Standard Arabic (MSA).
- Keep English technical words, product names, and acronyms inside Arabic sentences in Latin script (e.g. "Workflow", "4K", "Timeline", "Render", "Remotion").
- Preserve spoken and written numbers exactly as used (Arabic-Indic ٢، ٣، ٢٠٢٦ or Western digits).
- Include these Arabic filler words in the "filler" cut reason when clearly non-semantic hesitation: يعني، ايه، اه، كده، طيب، يعني ايه، بقى.
- NEVER cut or trim a comedic pause or dramatic beat that sets up a punchline.`;

export const DEFAULT_VIDEO_CHUNK_PROMPT = `Analyze this video segment and return the EDL as JSON.

CONTEXT
- Video type: {{VIDEO_TYPE}}
- Editing style: {{STYLE}}
- Target aspect ratio: {{ASPECT}}   FPS: {{FPS}}
- Subtitle language: {{SUB_LANG}}   Subtitle style: {{SUB_STYLE}}
- Enabled modules: {{ENABLED_MODULES}}  (only fill the arrays for enabled modules; return [] for the rest)
- Chunk range: {{CHUNK_START}}s to {{CHUNK_END}}s (absolute original time in seconds)
- Summary of previous chunks (for continuity): {{PREV_SUMMARY}}
- User instructions: {{USER_INSTRUCTIONS}}
{{ARABIC_GUIDANCE}}

TASKS
1. TRANSCRIPT: Transcribe all speech with accurate word-level timestamps ("words": [{ "word", "start", "end" }]) and speaker labels where possible. Do NOT output caption chunks — the client groups word timestamps into captions locally.
2. SCENES: Split into scenes by topic or visual change. Give each a one-line description and an energy score from 1 to 10.
3. CUTS: List segments to REMOVE, with a reason: silence (> 0.6s), filler, false_start, repeated_take, mistake, dead_air, off_topic. Keep natural pauses of up to 0.4s for pacing. Never remove a pause that sets up a punchline.
4. HIGHLIGHTS: Mark key moments (joke, reveal, key_point, punchline, emotional_peak, call_to_action) with an importance score from 1 to 10.
5. VFX: Place effects only on highlights or scene transitions. Allowed effects ONLY: zoom_in, punch_in, zoom_out, shake, glitch, flash, blur_transition, color_grade, vignette, rgb_split.
   - Density limits: fast_paced = 1 effect per 6-10s, cinematic = 1 per 20s, minimal = 1 per 45s, hype = 1 per 3-5s.
   - Pair every effect with the reason it was chosen.
6. SFX: Place sound effects on transitions, text appearances, and emphasis hits. Sync them to the exact timestamp of the visual event they accompany. Do not place SFX over speech peaks in a way that would mask words, and keep volume at 0.15 to 0.5.
7. MOTION GRAPHICS: Titles, lower thirds, callouts, emoji pops, progress bars, and keyword highlights. Give exact text, a position inside the safe area, and a duration of 1.5 to 5 seconds. Never cover the subtitle zone.
8. CHUNK SUMMARY: Write 2-3 sentences describing what happened, to be passed to the next chunk.

Use absolute original-video timestamps in seconds within [{{CHUNK_START}}, {{CHUNK_END}}]. Return JSON only.`;

export const DEFAULT_TRANSCRIPT_ONLY_PROMPT = `Analyze this speech-only transcript window and return the EDL as JSON.

CONTEXT
- Video type: {{VIDEO_TYPE}}
- Editing style: {{STYLE}}
- Target aspect ratio: {{ASPECT}}   FPS: {{FPS}}
- Language: {{SUB_LANG}}
- Window range: {{CHUNK_START}}s to {{CHUNK_END}}s (absolute original time)
- Summary of previous chunks: {{PREV_SUMMARY}}
- User instructions: {{USER_INSTRUCTIONS}}
{{ARABIC_GUIDANCE}}

TRANSCRIPT LINES (absolute timestamps in seconds)
{{TRANSCRIPT_LINES}}

TASKS
- Use the exact absolute timestamps provided in [seconds] brackets.
- Return semantic cuts only (false_start, repeated_take, mistake, off_topic) — silence cuts are derived locally.
- Return scenes, highlights, vfx, sfx, motionGraphics, and chunkSummary.
- Return JSON only.`;

export const DEFAULT_PATCH_REFINE_PROMPT = `Apply the user's requested edit to the provided EDL slice and return JSON patch operations.
Return an array of patch operations with { op: "add" | "update" | "remove", track, id, item }.
Tracks allowed: "cuts", "subtitles", "vfx", "sfx", "motionGraphics", "scenes", "highlights".
Only modify or add items inside the provided time slice. Return JSON only.`;
