/* Persistence and window sync. Each tab's links are saved in Zen's session
 * data (survives restarts and add-on updates) and pushed to the mirrored copy
 * of the tab in Zen's other synced windows, matched by tab id. */
"use strict";

class Store {
  /** tab -> last persisted state string, to only write/broadcast changes. */
  #saved = new WeakMap();
  /** Id a tab was saved under -> its id now, for tabs that came back with a new one. */
  #renamed = new Map();
  /** Reopened tab Zen hasn't given its new id yet -> the id it was saved under. */
  #awaitingId = new WeakMap();
  #onRemoteChange;

  /** @param onRemoteChange called when links changed outside a user action (another window, a reopened tab). */
  constructor(onRemoteChange) {
    this.#onRemoteChange = onRemoteChange;
  }

  /**
   * Serialized links of a tab. It includes the tab's own id: a reopened tab
   * gets a new one, and the saved id is how its children find it again.
   */
  stateOf(tab) {
    const parent = tab.getAttribute(ATTR.parent);
    const collapsed = tab.hasAttribute(ATTR.collapsed);
    return JSON.stringify({ id: tab.id || null, parent: parent || null, collapsed });
  }

  #applyState(tab, value) {
    let state = {};
    try {
      state = value ? JSON.parse(value) : {};
    } catch {}
    if (state.id && !tab.id) {
      this.#awaitingId.set(tab, state.id);
    }
    this.#noteRenamed(tab, state.id);
    const parent = state.parent && (this.#renamed.get(state.parent) ?? state.parent);
    if (parent) {
      tab.setAttribute(ATTR.parent, parent);
    } else {
      tab.removeAttribute(ATTR.parent);
    }
    tab.toggleAttribute(ATTR.collapsed, !!state.collapsed);
  }

  /** A tab saved as `savedId` now has another id: repoint the links to it. */
  #noteRenamed(tab, savedId) {
    if (!savedId || !tab.id || savedId === tab.id || document.getElementById(savedId)) {
      return false;
    }
    this.#renamed.set(savedId, tab.id);
    for (const t of gBrowser.tabs) {
      if (t.getAttribute(ATTR.parent) === savedId) {
        t.setAttribute(ATTR.parent, tab.id);
      }
    }
    return true;
  }

  /** Reads a tab's links back from the session. */
  restore(tab) {
    const value = SessionStore.getCustomTabValue(tab, STORE_KEY) || "";
    this.#applyState(tab, value);
    this.#saved.set(tab, value);
  }

  /** Saves and broadcasts every tab whose links changed. */
  persistAll() {
    for (const tab of gBrowser.tabs) {
      this.#persist(tab);
    }
  }

  #persist(tab) {
    if (!this.#saved.has(tab)) {
      return; // not read yet (its TabOpen is still queued): writing now would wipe its saved links
    }
    if (this.#awaitingId.has(tab)) {
      if (!tab.id) {
        return; // the saved id is how its children find it, so keep it until the new one arrives
      }
      const savedId = this.#awaitingId.get(tab);
      this.#awaitingId.delete(tab);
      if (this.#noteRenamed(tab, savedId)) {
        this.#onRemoteChange(); // links changed after this render: draw them
      }
    }
    const value = this.stateOf(tab);
    if (this.#saved.get(tab) === value) {
      return;
    }
    this.#saved.set(tab, value);
    if (tab.closing) {
      return;
    }
    SessionStore.setCustomTabValue(tab, STORE_KEY, value);
    for (const mirror of this.#mirrorsOf(tab)) {
      mirror.ownerDocument.defaultView.gZenTreeTabs.receiveState(mirror, value);
    }
  }

  /** Copies a tab's links from its mirror in another window, if any. */
  pull(tab) {
    for (const mirror of this.#mirrorsOf(tab)) {
      this.#applyState(tab, mirror.ownerDocument.defaultView.gZenTreeTabs.stateOf(mirror));
      return;
    }
  }

  /** Another window changed the mirrored copy of `tab`. */
  receive(tab, value) {
    if (this.stateOf(tab) !== value) {
      this.#applyState(tab, value);
      this.#onRemoteChange();
    }
  }

  *#mirrorsOf(tab) {
    if (!tab.id) {
      return;
    }
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      if (win === window || !win.gZenTreeTabs || win.closed) {
        continue;
      }
      const mirror = win.document.getElementById(tab.id);
      if (mirror && win.gBrowser.isTab(mirror)) {
        yield mirror;
      }
    }
  }
}
