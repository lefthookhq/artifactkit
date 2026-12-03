/** Example authoring contract, intentionally not a public package API. */
export interface Slide {
  id: string;
  section: string;
  title: string;
  summary: string;
  points: readonly string[];
  targetSeconds: number;
}
export interface PresentationDeck { id: string; title: string; slides: readonly Slide[] }
export interface SpeakerCue { step: number | null; text: string }
export interface PresenterSlide { notes: readonly SpeakerCue[]; ifAsked?: readonly string[] }
export type PresenterNotes = Readonly<Record<string, PresenterSlide>>;

/** Migration helper for the source deck's “[n] say this after reveal n” convention. */
export function parseCue(text: string): SpeakerCue {
  const match = /^\[(\d+)\]\s*/.exec(text);
  return { step: match ? Number(match[1]) : null, text: match ? text.slice(match[0].length) : text };
}

export function validateDeck(deck: PresentationDeck, notes?: PresenterNotes) {
  if (!/^[a-z][a-z0-9-]{0,79}$/.test(deck.id) || !deck.title.trim() || !deck.slides.length) throw new Error('Supply a deck ID, title and slides');
  const ids = new Set<string>();
  for (const slide of deck.slides) {
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(slide.id) || ids.has(slide.id)) throw new Error('Slide IDs must be unique stable slugs');
    ids.add(slide.id);
    if (!slide.title.trim() || !slide.section.trim() || !Number.isSafeInteger(slide.targetSeconds) || slide.targetSeconds <= 0) throw new Error('Each slide needs a title, section and positive duration target');
    for (const cue of notes?.[slide.id]?.notes ?? []) {
      if (cue.step !== null && (!Number.isSafeInteger(cue.step) || cue.step < 1 || cue.step > slide.points.length)) throw new Error(`Invalid speaker cue on ${slide.id}`);
    }
  }
  if (notes && Object.keys(notes).some(id => !ids.has(id))) throw new Error('Presenter notes refer to an unknown slide');
}

// Illustrative content, not customer history or product availability claims.
export const sampleDeck: PresentationDeck = {
  id: 'shared-work', title: 'A shared place for the work', slides: [
    { id: 'the-idea', section: 'Context', title: 'Keep the work. Change the agent.', summary: 'An illustrative presentation starter about passing work between tools.', targetSeconds: 60, points: ['One agent writes the first draft.', 'A person leaves feedback on the artifact.', 'Another agent picks up the same work.'] },
    { id: 'the-handoff', section: 'Approach', title: 'Pass the context with the content.', summary: 'A useful handoff makes the next decision easier to understand.', targetSeconds: 90, points: ['Keep a version of what was reviewed.', 'Keep the question attached to its context.', 'Make the next change explicit.'] },
    { id: 'the-conversation', section: 'Discussion', title: 'Leave room for the conversation.', summary: 'What would make this handoff useful in your team?', targetSeconds: 60, points: ['Which artifact would you share first?', 'Who needs to read it, and who can change it?'] },
  ],
};

// This object is consumed only by the local builder's private output path.
export const sampleNotes: PresenterNotes = {
  'the-idea': { notes: ['Introduce the example as a reusable starter.', '[1] Start with the draft.', '[2] Pause for the human review.', '[3] Emphasize that the next agent can be different.'].map(parseCue) },
  'the-handoff': { notes: ['Ask the audience to imagine their latest handoff.', '[1] Point out version history.', '[2] Explain why context matters.', '[3] Pause before moving to questions.'].map(parseCue), ifAsked: ['Discuss the host’s access policy before proposing a sharing workflow.'] },
  'the-conversation': { notes: ['Leave time for questions.', '[1] Ask for one concrete example.', '[2] Clarify readers and editors.'].map(parseCue) },
};
