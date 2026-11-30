/**
 * Ending styles for a video's final scene (V3-UI-09). A call to action is one choice among many and is never the default.
 *
 * One catalog drives everything that needs to know about endings: the Creative Studio selector (the server sends this list, the web does not
 * keep its own), the script prompt, the storyboard's closing-scene direction, the motion-planning request and the localization prompt, so they
 * cannot drift apart. Everything here is deterministic text; nothing in this file makes an AI request.
 */
export const ENDING_IDS = ['automatic', 'natural_closing', 'resolution', 'reflection', 'conclusion', 'final_reveal', 'cliffhanger', 'open_ending', 'takeaway', 'cinematic_outro', 'loop_ending', 'call_to_action'] as const;
export type EndingId = (typeof ENDING_IDS)[number];
export type ConcreteEnding = Exclude<EndingId, 'automatic'>;
export const isEnding = (v: unknown): v is EndingId => typeof v === 'string' && (ENDING_IDS as readonly string[]).includes(v);

interface EndingInfo {
  label: string;
  /** one line shown to the person */
  description: string;
  /** what the narration of the final section does */
  script: string;
  /** the closing scene's picture: composition, expression, atmosphere, lighting */
  visual: string;
  /** a camera move and transition for the closing scene, from the existing catalogs; the person's own choices always win */
  camera?: { movement: string; direction?: string; intensity: 'subtle' | 'medium' | 'strong' };
  transition?: string;
  /** how the final scene's motion plan should behave */
  motion: string;
}

export const ENDINGS: Record<EndingId, EndingInfo> = {
  automatic: {
    label: 'Automatic',
    description: 'Recommended. The ending that suits the topic and story: a natural close, never a promotional call to action unless you pick one.',
    script: 'Choose the ending that fits this topic, category and story (see the genre notes), and name it in "ending_style".',
    visual: '',
    motion: 'Let the final scene settle naturally.',
  },
  natural_closing: {
    label: 'Natural Closing',
    description: 'A calm, fitting last beat that simply closes the story without pushing anything.',
    script: 'End with a calm, fitting last beat that closes the story naturally. No summary of the whole video and no appeal to the viewer.',
    visual: 'A calm, settled final image that echoes the story; relaxed posture and a soft, even atmosphere.',
    camera: { movement: 'slow_reveal', intensity: 'subtle' }, transition: 'fade',
    motion: 'Natural settling of characters and surroundings; a slow, unhurried finish.',
  },
  resolution: {
    label: 'Resolution',
    description: 'The conflict or question is answered and the story comes to rest.',
    script: 'Resolve the central conflict or question so the story comes to rest, in one or two plain sentences.',
    visual: 'The resolved situation shown clearly; relieved or composed expressions; warm, stable light after the tension.',
    camera: { movement: 'dolly_out', intensity: 'subtle' }, transition: 'fade',
    motion: 'Natural settling of character and environmental movement as the tension releases.',
  },
  reflection: {
    label: 'Reflection',
    description: 'A quiet closing thought that lets the story linger.',
    script: 'End with a quiet reflective thought that lets the story linger. It may be a meaningful question about the story itself, not a question aimed at the viewer\'s engagement.',
    visual: 'A still, contemplative final image: a figure at rest or the empty place where the story happened; soft, low light and a hushed mood.',
    camera: { movement: 'pullback', intensity: 'subtle' }, transition: 'fade',
    motion: 'Gentle environmental movement and a gradual camera pullback.',
  },
  conclusion: {
    label: 'Conclusion',
    description: 'A clear wrap-up of what the video showed.',
    script: 'End with a clear, brief wrap-up of what the video showed, in the same voice as the rest. Do not just repeat earlier lines.',
    visual: 'A clear, uncluttered closing image that sums up the subject; steady composition and even lighting.',
    camera: { movement: 'static', intensity: 'subtle' }, transition: 'fade',
    motion: 'Minimal, steady motion that lets the final image read clearly.',
  },
  final_reveal: {
    label: 'Final Reveal',
    description: 'The last piece of the puzzle is shown at the very end.',
    script: 'Hold back the final detail and reveal it in the last section, then stop. The reveal must follow from the earlier facts and not be invented.',
    visual: 'The revealed subject placed centrally and emphasised, with the surroundings falling into shadow or soft focus; dramatic but controlled light.',
    camera: { movement: 'slow_reveal', intensity: 'medium' }, transition: 'cut',
    motion: 'A controlled reveal with emphasis on the subject, then stillness.',
  },
  cliffhanger: {
    label: 'Cliffhanger',
    description: 'The story stops at its most tense point, unresolved.',
    script: 'Stop at the most tense point, with the outcome deliberately unresolved. Do not explain or reassure.',
    visual: 'The charged moment held: tense expressions, something unseen about to happen; hard, uneasy light and deep shadow.',
    camera: { movement: 'dramatic_push_in', intensity: 'medium' }, transition: 'cut',
    motion: 'Rising tension and deliberate, unresolved motion that is still in progress at the end.',
  },
  open_ending: {
    label: 'Open Ending',
    description: 'The story closes but leaves room for the viewer\'s own interpretation.',
    script: 'Close the story but leave a thread open for the viewer\'s own interpretation. State no moral.',
    visual: 'An ambiguous final image with something left unexplained; atmospheric light and space around the subject.',
    camera: { movement: 'slow_reveal', intensity: 'subtle' }, transition: 'fade',
    motion: 'Slow, atmospheric movement that neither resolves nor stops abruptly.',
  },
  takeaway: {
    label: 'Takeaway',
    description: 'One practical or memorable point to remember.',
    script: 'End with the single most useful or memorable point to remember, stated plainly. It is not an appeal to like, follow or share.',
    visual: 'A simple closing image that carries the point; a clean composition and an encouraging, bright light.',
    camera: { movement: 'static', intensity: 'subtle' }, transition: 'fade',
    motion: 'Light, purposeful motion that settles on the key subject.',
  },
  cinematic_outro: {
    label: 'Cinematic Outro',
    description: 'A short atmospheric final shot that fades out.',
    script: 'Keep the narration to one short line, or none, and let the final shot carry the feeling.',
    visual: 'A wide, atmospheric final shot with depth and light; the world continues without the characters.',
    camera: { movement: 'pullback', intensity: 'medium' }, transition: 'fade',
    motion: 'Atmospheric movement and a gradual fade.',
  },
  loop_ending: {
    label: 'Loop Ending',
    description: 'The last moment connects back to the opening so the video can repeat seamlessly.',
    script: 'Finish on a line that connects back to the opening line or image, so the video loops naturally when it repeats.',
    visual: 'A final frame that mirrors the opening scene\'s composition, light and subject placement.',
    camera: { movement: 'static', intensity: 'subtle' }, transition: 'fade',
    motion: 'A final framing and motion that connect naturally to the opening scene.',
  },
  call_to_action: {
    label: 'Call to Action',
    description: 'A short, direct invitation to the viewer, for example to follow, comment or share.',
    script: 'End with one short, direct call to action that fits the channel (for example to follow, comment or share), in the same voice as the rest.',
    visual: 'A clean closing frame that leaves room for the invitation; no social media icons or overlays unless the creator asks for them.',
    camera: { movement: 'static', intensity: 'subtle' }, transition: 'fade',
    motion: 'Calm, steady motion that keeps attention on the closing line.',
  },
};

/** Creative guidance for "Automatic" by content category. These are suggestions to the writer, not rules. */
export const GENRE_NOTES: { match: RegExp; id: ConcreteEnding[]; why: string }[] = [
  { match: /folk|myth|legend|tale|supernatural/i, id: ['reflection', 'open_ending', 'final_reveal'], why: 'folklore suits a mysterious reflection, an open ending or a final reveal' },
  { match: /horror|haunt|ghost|creep|scary|dark/i, id: ['cliffhanger', 'final_reveal', 'cinematic_outro'], why: 'horror suits an unsettling revelation, a cliffhanger or an atmospheric closing' },
  { match: /documentar|true|crime|science|nature|geograph/i, id: ['conclusion', 'reflection', 'takeaway'], why: 'documentary content suits a conclusion, a reflection or a meaningful takeaway' },
  { match: /educat|learn|how|explain|tutorial|fact|tips/i, id: ['takeaway', 'conclusion'], why: 'educational content suits a summary or a practical takeaway' },
  { match: /histor|ancient|war|empire|biograph|period/i, id: ['resolution', 'reflection'], why: 'historical content suits a resolution, a legacy or a historical reflection' },
  { match: /mystery|unsolved|puzzle|conspiracy|enigma/i, id: ['final_reveal', 'open_ending'], why: 'a mystery suits a final reveal or an unresolved question' },
  { match: /cinema|film|drama|emotion|romance|story/i, id: ['resolution', 'cinematic_outro'], why: 'cinematic storytelling suits an emotional resolution or a cinematic outro' },
  { match: /short|viral|quick|loop/i, id: ['natural_closing', 'loop_ending'], why: 'short-form storytelling suits a memorable closing or a seamless loop' },
];

/** The ending to use when the writer did not name one for "Automatic": from the category (and topic words), never a call to action. */
export function resolveEnding(style: EndingId | undefined, category?: string | null, topic?: string | null): ConcreteEnding {
  if (style && style !== 'automatic') return style;
  const text = `${category ?? ''} ${topic ?? ''}`;
  const hit = GENRE_NOTES.find((g) => g.match.test(text));
  return hit ? hit.id[0] : 'natural_closing';
}

/** Lines for the script prompt: what the last section must do, what it must not, and (for Automatic) how to choose. */
export function endingPrompt(style: EndingId, category?: string | null, topic?: string | null): string[] {
  const e = ENDINGS[style];
  const lines = [
    '- Close the video with a "closing" section (the last section). It ends the story the way the topic and narrative call for; it is not an advertisement.',
    `- Ending style: ${e.label}. ${e.script}`,
    '- The closing keeps the same tone, genre and voice as the earlier sections, continues from them, and avoids generic or repeated closing lines.',
  ];
  if (style === 'automatic') {
    const text = `${category ?? ''} ${topic ?? ''}`;
    const notes = GENRE_NOTES.filter((g) => g.match.test(text)).map((g) => g.why);
    lines.push(`  Genre notes (suggestions, not rules): ${notes.length ? notes.join('; ') : 'pick the quiet, natural ending that fits the story best'}.`);
  }
  if (style !== 'call_to_action') {
    lines.push('- Do NOT write a call to action unless the creator\'s notes ask for one: no "like and subscribe", "follow for more", "comment below", "share this video" or "turn on notifications". A meaningful question about the story itself is allowed.');
  }
  return lines;
}

/** The "ending_style" the writer is asked to return (only meaningful for Automatic). */
export const endingJsonHint = (style: EndingId) => (style === 'automatic' ? '"ending_style":"<one of: ' + ENDING_IDS.filter((x) => x !== 'automatic').join('|') + '>",' : '');

/** Promotional phrases that do not belong in a closing unless a call to action was asked for. */
const PROMO = /\b(like (?:and|&) subscribe|smash (?:the )?like|hit (?:the )?(?:like|subscribe)|follow (?:me |us )?for more|follow (?:me|us|the channel)|subscribe(?: to (?:the |my |our )?channel)?|comment (?:below|your)|leave a comment|share (?:this|the) (?:video|story)|turn on (?:the )?notifications|ring the bell|check out the link)\b/i;
export const promoPhrase = (text: string): string | null => text.match(PROMO)?.[0] ?? null;

/** Closing-scene direction for the storyboard: extra picture words, and a camera move and transition when nothing else chose them. */
export function closingDirection(style: EndingId | undefined, category?: string | null, topic?: string | null) {
  const id = resolveEnding(style, category, topic);
  const e = ENDINGS[id];
  return { id, label: e.label, visual: e.visual, camera: e.camera, transition: e.transition };
}

/** One sentence for the motion-planning request about how the final scene should move. */
export const endingMotion = (style: EndingId | undefined, category?: string | null, topic?: string | null) => {
  const id = resolveEnding(style, category, topic);
  return `the final scene is a ${ENDINGS[id].label.toLowerCase()} ending: ${ENDINGS[id].motion}`;
};

/** Lines for the localization prompt, so an adapted script keeps its intended ending. */
export function endingLocalizationLine(style: EndingId | undefined, lastKind: string | undefined): string {
  const closing = lastKind === 'cta' ? 'The last section is a call to action: keep it one, adapted so it sounds natural.' : 'The last section is a closing, not a call to action: keep its ending intent and do not add a call to action, subscribe or follow request.';
  return `- ${closing}${style && style !== 'automatic' ? ` Intended ending style: ${ENDINGS[style].label}.` : ''}`;
}
