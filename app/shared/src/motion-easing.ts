export const MOTION_EASINGS = ['linear', 'smooth', 'easeIn', 'easeOut', 'step'] as const;
export type MotionEasing = (typeof MOTION_EASINGS)[number];

// Errors written by earlier versions after the motion reply was already saved.
export const isLegacyEasingError = (message: unknown) => typeof message === 'string'
  && /^(Unknown easing|Invalid IK(?: chain)? key easing|Easing is smooth or linear)\.$/.test(message);
export const isMotionResponseStage = (stage: string) => /^llm:[1-9]\d*:motion$/.test(stage);
