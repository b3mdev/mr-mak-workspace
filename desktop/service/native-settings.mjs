import { randomUUID } from 'node:crypto';

class NativePreference {
  constructor(type, initial, send, changed) {
    this.type = type; this.value = initial; this.send = send; this.changed = changed;
    this.pending = new Map();
  }
  receive(event) {
    if (event.type !== this.type) return;
    this.value = {
      available: event.available === true,
      ...this.read(event),
      ...(event.error ? { error: String(event.error) } : {}),
    };
    this.changed(this.value);
    const pending = this.pending.get(event.requestId);
    if (pending) {
      clearTimeout(pending.timer); this.pending.delete(event.requestId);
      event.error ? pending.reject(new Error(event.error)) : pending.resolve(this.value);
    }
  }
  request(patch, errors) {
    if (!this.value.available) throw new Error(errors.unavailable);
    if (this.pending.size) throw new Error(errors.pending);
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(errors.timeout)); }, 5000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.send({ ...patch, type: this.type, requestId });
    });
  }
  close() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer); pending.reject(new Error('Bento Workspace is closing.'));
    }
    this.pending.clear();
  }
}

export class NativeSettings extends NativePreference {
  constructor(send, changed) { super('native-settings', { available: false, winKey: false }, send, changed); }
  read(event) { return { winKey: event.winKey === true }; }
  set(winKey) {
    if (typeof winKey !== 'boolean') throw new Error('Choose whether the shortcut should show Bento Workspace.');
    return this.request({ winKey }, {
      unavailable: 'The optional system shortcut is not available.',
      pending: 'A shortcut change is already in progress.',
      timeout: 'The native desktop did not confirm the change. Check the shortcut setting again.',
    });
  }
}

export class DesktopSidebar extends NativePreference {
  constructor(send, changed) {
    super('desktop-sidebar', { available: false, enabled: false, side: 'left', docked: false }, send, changed);
  }
  read(event) {
    return { enabled: event.enabled === true, side: event.side === 'right' ? 'right' : 'left', docked: event.docked === true };
  }
  set({ enabled, side }) {
    if (typeof enabled !== 'boolean' || !['left', 'right'].includes(side)) throw new Error('sidebar.changeFailed');
    return this.request({ enabled, side }, {
      unavailable: 'sidebar.unavailable',
      pending: 'sidebar.changeFailed',
      timeout: 'sidebar.changeFailed',
    });
  }
}
