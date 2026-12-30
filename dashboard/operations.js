// A read belongs to the region it updates. Superseded responses (including
// failures) cannot change that region or finish a newer request.
const reads = new WeakMap();
const errors = new WeakMap();
const commands = new Set();
let interaction = 0;
for (const event of ['pointerdown', 'keydown', 'focusin', 'input', 'wheel']) {
  document.addEventListener(event, () => interaction++, true);
}

export function focusGuard() {
  const started = interaction;
  return () => interaction === started;
}

export function reading(region) {
  return reads.has(region);
}

export function invalidate(region) {
  reads.delete(region);
  region.removeAttribute('aria-busy');
  errors.get(region)?.remove();
  errors.delete(region);
}

export async function readPanel(region, request, render, errorArea = region, retry) {
  const current = focusGuard();
  reads.set(region, current);
  region.setAttribute('aria-busy', 'true');
  try {
    const data = await request();
    if (reads.get(region) !== current || !region.isConnected) return;
    render(data, current);
    errors.get(region)?.remove();
    errors.delete(region);
    return true;
  } catch (error) {
    if (reads.get(region) !== current || !region.isConnected) return;
    const message = errors.get(region) ?? document.createElement('p');
    message.className = 'notice error';
    message.setAttribute('role', 'alert');
    message.textContent = error.message;
    if (retry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button subtle';
      button.textContent = 'Try again';
      button.onclick = retry;
      message.append(' ', button);
    }
    errors.set(region, message);
    if (!message.isConnected) errorArea.prepend(message);
  } finally {
    if (reads.get(region) === current) {
      reads.delete(region);
      region.removeAttribute('aria-busy');
    }
  }
}

export function writing(key) {
  return commands.has(key);
}

// Both existing and newly rendered controls derive their state from the same
// operation. A command never scans or disables unrelated editor fields.
export function bind(control, key) {
  control.dataset.command = key;
  control.disabled = commands.has(key);
  control.toggleAttribute('data-pending', control.disabled);
  return control;
}

function update(key) {
  for (const control of document.querySelectorAll('[data-command="' + CSS.escape(key) + '"]')) {
    bind(control, key);
  }
}

export async function write(key, work) {
  if (commands.has(key)) throw new Error('This action is already in progress.');
  commands.add(key);
  update(key);
  try {
    await work();
  } finally {
    commands.delete(key);
    update(key);
  }
}
