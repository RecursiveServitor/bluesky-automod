// A full account mute is distinct from muting both kinds of reshare.
export const actions = ['block', 'mute', 'mute-reposts', 'mute-quotes'];
export const validAction = action => action === undefined || actions.includes(action);
export const selection = action => action === undefined ? {} : { action };
export const masks = { 'mute-reposts': 1, 'mute-quotes': 2, 'mute-reposts-quotes': 3, mute: 7 };
export function muteName(mask) {
  return Object.keys(masks).find(key => masks[key] === mask);
}

export function decision(refs) {
  let mask = 0;
  for (const ref of refs) {
    if (!ref.moderation || ref.moderation === 'block') return 'block';
    if (!Object.hasOwn(masks, ref.moderation)) throw new Error('Invalid moderation action.');
    mask |= masks[ref.moderation];
  }
  return muteName(mask) ?? 'block';
}
