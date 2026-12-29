// The dashboard and the packaged extension use the same labels and icons.
// Combined partial mutes are an outcome, never an additional rule option.
export const actionNames = {
  block: 'Block', mute: 'Mute', 'mute-reposts': 'Mute reposts', 'mute-quotes': 'Mute quote posts',
};

export function actionName(value) {
  return value === 'mute-reposts-quotes' ? 'Mute reposts and quote posts' : actionNames[value ?? 'block'];
}

export function actionLabel(value = 'block') {
  return actionName(value) + (value === 'block' ? ' (public)' : ' (private)');
}

const paths = {
  block: 'M12 2a10 10 0 1 0 .01 0M5 5l14 14',
  mute: 'M3 9h4l5-4v14l-5-4H3z M16 9l6 6m0-6-6 6',
  'mute-reposts': 'M3 10V8a2 2 0 0 1 2-2h15m-4-4 4 4-4 4M21 14v2a2 2 0 0 1-2 2H4m4-4-4 4 4 4',
  'mute-quotes': 'M4 13V6h6v7l-4 5m-2-5h6M14 13V6h6v7l-4 5m-2-5h6',
  'mute-reposts-quotes': 'M3 9h4l5-4v14l-5-4H3z M16 9l6 6m0-6-6 6',
};

export function badge(value = 'block', label) {
  const span = document.createElement('span');
  span.className = 'action-badge';
  span.dataset.action = value;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[value]);
  svg.append(path);
  span.append(svg, label ?? (value === 'block' ? 'Public block' : actionName(value)));
  span.title = actionLabel(value);
  return span;
}

export const muteStates = {
  external: 'Existing mute', owned: 'Managed by Automod', pending: 'Unconfirmed', held: 'On hold',
};
