/** Replace this recording's text, never append cumulative recognition snapshots. */
export function replaceVoiceTranscript(draft: string, previous: string, next: string): string {
  if (!next.trim()) return draft;
  if (!previous) return draft + (draft && !/\s$/.test(draft) ? '\n' : '') + next;
  // If the user changed the dictated text, preserve their edit instead of guessing.
  if (!draft.endsWith(previous)) return draft;
  return draft.slice(0, draft.length - previous.length) + next;
}
