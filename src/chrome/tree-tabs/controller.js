/* Wires everything together: listens to Zen's tab events, turns them into
 * tree edits, and re-renders. Event handlers and user actions are the only
 * code that changes links; rendering just reflects them.
 *
 * The instance is window.gZenTreeTabs (see tree-tabs.uc.js). */
"use strict";

const TAB_EVENTS = [
  "TabOpen",
  "TabClose",
  "TabMove",
  "TabSelect",
  "TabPinned",
  "TabGrouped",
  "TabUngrouped",
  "ZenSplitViewTabsSplit",
  "ZenTabRemovedFromSplit",
  "TabGroupRemoved",
  "SSTabRestoring",
];

class ZenTreeTabs {
  tree = new Tree();
  renderer = new Renderer(this.tree);
  store = new Store(() => this.scheduleFlush());
  dnd = new DragAndDrop(this.tree, () => this.scheduleFlush());

  #flushQueued = false;
  #pendingOpens = new Set();
  #pendingMoves = new Set();
  #pendingGrouped = new Set();
  #pendingRestored = new Set();
  #cleanups = [];
  #stopped = false;

  // ------------------------------------------------------------ lifecycle

  init() {
    document.documentElement.style.setProperty("--ztt-indent-step", `${INDENT_PX}px`);
    for (const type of TAB_EVENTS) {
      window.addEventListener(type, this);
    }
    window.addEventListener("mousedown", this, true);
    window.addEventListener("click", this, true);
    this.#cleanups.push(
      () => {
        for (const type of TAB_EVENTS) {
          window.removeEventListener(type, this);
        }
        window.removeEventListener("mousedown", this, true);
        window.removeEventListener("click", this, true);
      },
      this.dnd.attach(),
      createTreeMenu(this),
      createShortcuts(this)
    );

    for (const tab of gBrowser.tabs) {
      this.store.restore(tab);
    }
    // Windows that mirror ours (Zen window sync) hold the freshest state.
    for (const tab of gBrowser.tabs) {
      this.store.pull(tab);
    }
    this.rebuild();
  }

  uninit() {
    this.#stopped = true; // a flush still queued must not redecorate afterwards
    for (const cleanup of this.#cleanups.reverse()) {
      try {
        cleanup();
      } catch (e) {
        console.error(e);
      }
    }
    this.#cleanups = [];
    // Leave ztt-parent/ztt-collapsed alone: they are harmless without the
    // stylesheet and let a re-enabled mod pick the tree back up.
    this.renderer.clear();
    document.documentElement.style.removeProperty("--ztt-indent-step");
  }

  // --------------------------------------------------------------- events

  handleEvent(event) {
    const target = event.target;
    switch (event.type) {
      case "TabOpen":
        this.#pendingOpens.add(target);
        this.scheduleFlush();
        break;
      case "TabClose":
        this.#onTabClose(target);
        break;
      case "TabMove":
      case "TabUngrouped":
      case "ZenSplitViewTabsSplit":
      case "ZenTabRemovedFromSplit":
        if (!this.tree.internalMoves && !this.#isMirroredChange()) {
          this.#pendingMoves.add(target);
        }
        this.scheduleFlush();
        break;
      case "TabGrouped":
        this.#pendingGrouped.add(target);
        this.scheduleFlush();
        break;
      case "TabGroupRemoved":
        // The emptied group element can outlive the last tab move.
        setTimeout(() => this.scheduleFlush(), 0);
        break;
      case "TabSelect":
        if (this.nodeOf(target).hasAttribute(ATTR.hidden)) {
          this.#expandAncestors(this.nodeOf(target));
        }
        this.scheduleFlush(); // highlight the new active path
        break;
      case "TabPinned":
        this.tree.detach(target);
        this.scheduleFlush();
        break;
      case "SSTabRestoring":
        this.store.restore(target);
        this.#pendingRestored.add(target);
        this.scheduleFlush();
        break;
      case "mousedown":
      case "click":
        this.#onTwistyMouse(event);
        break;
    }
  }

  #onTabOpen(tab) {
    const tree = this.tree;
    let opener = tab.openerTab;
    if (opener?.hasAttribute("zen-glance-tab")) {
      opener = gZenGlanceManager.getTabOrGlanceParent(opener);
    }
    if (!opener || opener.closing || !tree.isNode(tab) || tab.hasAttribute(ATTR.parent)) {
      return;
    }
    const parent = tree.nodeOf(opener);
    if (!tree.isNode(parent) || parent.parentElement !== tab.parentElement) {
      return;
    }
    tree.setParent(tab, parent);
    tree.setCollapsedAttr(parent, false);
    // New children go to the end of the opener's subtree.
    const last = tree.descendantsOf(parent).filter(n => n !== tab).at(-1) ?? parent;
    if (tree.nextNode(last) !== tab) {
      tree.moveNodesAfter([tab], last);
    }
  }

  #onTabClose(tab) {
    const tree = this.tree;
    // Zen may already have dissolved the split group, so use the remembered mates.
    const others = (this.renderer.splitMates.get(tab) ?? []).filter(t => t.isConnected && !t.closing);
    if (others.length) {
      // The split group lives on: hand this tab's links over to another member.
      const heir = others[0];
      const isOutside = id => id && id !== tab.id && !others.some(t => t.id === id);
      const ownParentId = tab.getAttribute(ATTR.parent);
      const parentId = isOutside(ownParentId)
        ? ownParentId
        : (others.map(t => t.getAttribute(ATTR.parent)).find(isOutside) ?? null);
      const collapsed = tab.hasAttribute(ATTR.collapsed) || others.some(t => t.hasAttribute(ATTR.collapsed));
      for (const t of gBrowser.tabs) {
        if (t.getAttribute(ATTR.parent) === tab.id) {
          tree.setParent(t, heir);
        }
      }
      for (const member of others) {
        tree.setParentId(member, parentId);
        member.toggleAttribute(ATTR.collapsed, collapsed);
      }
    } else {
      tree.promoteChildren(tab);
    }
    this.scheduleFlush();
  }

  /** A node was moved by something other than us: keep its subtree with it and re-derive its parent. */
  #onNodeMoved(node) {
    const tree = this.tree;
    if (!tree.isNode(node)) {
      return;
    }
    let descendants = tree.descendantsOf(node);
    if (descendants.some(d => d.parentElement !== node.parentElement)) {
      // Moved to another space: it leaves its tree behind.
      tree.promoteChildren(node);
      tree.setCollapsedAttr(node, false);
      descendants = [];
    } else if (descendants.length) {
      tree.keepAfter(node, descendants);
    }

    if (this.dnd.intent?.nodes.has(node)) {
      return; // Parent set explicitly by the drop.
    }
    const next = tree.nextNode(descendants.at(-1) ?? node);
    const nextParent = next ? tree.parentOf(next) : null;
    const oldParent = tree.parentOf(node);
    let newParent = nextParent;
    if (oldParent && tree.isInsideSubtree(node, oldParent)) {
      // Still among its siblings: keep the parent, unless the next node needs
      // a deeper one to stay attached to its own parent.
      newParent = nextParent && tree.isAncestor(oldParent, nextParent) ? nextParent : oldParent;
    }
    if (newParent !== oldParent || (!newParent && tree.parentIdOf(node)) || !gBrowser.isTab(node)) {
      // For split groups this also gives every member the same parent, so
      // whichever tab survives the split keeps the group's place.
      tree.setParent(node, newParent);
    }
  }

  /**
   * Reopened tabs come back at their old index among all tabs, which scatters
   * a tree and can drop it inside another one. Puts every tree a reopened tab
   * belongs to back together, keeping its nodes' order.
   */
  #placeRestored(restored) {
    const tree = this.tree;
    const roots = new Set();
    for (const node of restored) {
      if (tree.isNode(node)) {
        roots.add(tree.rootOf(node));
      }
    }
    for (const root of [...roots].sort(inTabOrder)) {
      if (restored.has(root)) {
        this.#moveOutOfOtherTree(root);
      }
      const descendants = tree.descendantsInTreeOrder(root).filter(d => d.parentElement === root.parentElement);
      tree.keepAfter(root, descendants);
    }
  }

  /** If `root`'s tree sits between another tree's nodes, moves it to just after that tree. */
  #moveOutOfOtherTree(root) {
    const tree = this.tree;
    const own = new Set(tree.subtreeOf(root));
    const outside = step => {
      let el = step(root);
      while (el && own.has(el)) {
        el = step(el);
      }
      return el;
    };
    const prev = outside(n => tree.previousNode(n));
    const next = outside(n => tree.nextNode(n));
    if (!prev || !next) {
      return;
    }
    const host = tree.rootOf(prev);
    if (tree.isAncestor(host, next)) {
      tree.moveNodesAfter([root], tree.subtreeOf(host).at(-1));
    }
  }

  /**
   * Zen mirrors tab moves into every synced window. Those replayed moves are
   * already reflected by the tree state pushed from the window the user acts in.
   */
  #isMirroredChange() {
    const active = Services.focus.activeWindow;
    return !!active && active !== window && !!active.gZenTreeTabs;
  }

  #onTwistyMouse(event) {
    if (event.button !== 0) {
      return;
    }
    const tab = event.target.closest?.(`.tabbrowser-tab[${ATTR.twisty}]`);
    const icon = event.target.closest?.(".tab-icon-stack");
    if (!tab || !icon || !tab.contains(icon) || !isSidebarExpanded()) {
      return;
    }
    // Keep the tab from being selected or dragged.
    event.stopPropagation();
    event.preventDefault();
    if (event.type === "click") {
      this.toggleCollapsed(this.nodeOf(tab));
    }
  }

  // ---------------------------------------------------------------- flush

  scheduleFlush() {
    if (this.#flushQueued) {
      return;
    }
    this.#flushQueued = true;
    // After the current event (and Zen's own synchronous handling) completes.
    queueMicrotask(() => this.#flush());
  }

  #flush() {
    this.#flushQueued = false;
    if (this.#stopped) {
      return;
    }
    try {
      const opens = [...this.#pendingOpens];
      this.#pendingOpens.clear();
      for (const tab of opens) {
        // A reopened tab arrives with its saved links: read them before anything writes.
        this.store.restore(tab);
        this.store.pull(tab);
        this.#onTabOpen(tab);
      }

      const grouped = [...this.#pendingGrouped];
      this.#pendingGrouped.clear();
      for (const tab of grouped) {
        // Folders take tabs out of the tree; split views keep them in as a group node.
        if (tab.isConnected && tab.group && !this.tree.splitGroupOf(tab)) {
          this.tree.detach(tab);
        }
      }

      const moved = new Set();
      for (const el of this.#pendingMoves) {
        if (el.isConnected) {
          moved.add(gBrowser.isTab(el) ? this.nodeOf(el) : el);
        }
      }
      this.#pendingMoves.clear();
      for (const node of [...moved].sort(inTabOrder)) {
        this.#onNodeMoved(node);
      }

      const restored = new Set();
      for (const tab of this.#pendingRestored) {
        if (tab.isConnected && !tab.closing) {
          restored.add(this.nodeOf(tab));
        }
      }
      this.#pendingRestored.clear();
      this.#placeRestored(restored);
    } catch (e) {
      console.error("zen-tree-tabs: flush failed", e);
    }
    this.dnd.intent = null;
    this.rebuild();
  }

  /** Re-renders and saves. Never edits links. */
  rebuild() {
    this.renderer.render(this.nodeOf(gBrowser.selectedTab));
    this.store.persistAll();
  }

  // --------------------------------------------------------- user actions

  setCollapsed(node, collapsed) {
    const tree = this.tree;
    if (collapsed === tree.isCollapsed(node)) {
      return;
    }
    if (collapsed && tree.isAncestor(node, this.nodeOf(gBrowser.selectedTab))) {
      gBrowser.selectedTab = tree.leadOf(node);
    }
    tree.setCollapsedAttr(node, collapsed);
    this.rebuild();
  }

  toggleCollapsed(node) {
    this.setCollapsed(node, !this.tree.isCollapsed(node));
  }

  setAllCollapsed(collapsed) {
    const tree = this.tree;
    const selected = this.nodeOf(gBrowser.selectedTab);
    for (const node of tree.allNodes()) {
      if (node.hasAttribute(ATTR.hasChildren)) {
        if (collapsed && tree.isAncestor(node, selected) && !tree.parentOf(node)) {
          gBrowser.selectedTab = tree.leadOf(node);
        }
        tree.setCollapsedAttr(node, collapsed);
      }
    }
    this.rebuild();
  }

  #expandAncestors(node) {
    const tree = this.tree;
    for (let p = tree.parentOf(node), i = 0; p && i < MAX_DEPTH_WALK; p = tree.parentOf(p), i++) {
      tree.setCollapsedAttr(p, false);
    }
    this.rebuild();
  }

  /** "Nest Under Sibling Above": `node` becomes the last child of its previous sibling. */
  nestUnderSiblingAbove(node) {
    const tree = this.tree;
    const sibling = tree.isNode(node) && tree.previousSibling(node);
    if (!sibling) {
      return;
    }
    tree.setParent(node, sibling);
    tree.setCollapsedAttr(sibling, false);
    this.rebuild();
  }

  /** "Move Out of Parent": `node` (with its subtree) becomes its parent's next sibling. */
  moveOutOfParent(node) {
    const tree = this.tree;
    const parent = tree.isNode(node) && tree.parentOf(node);
    if (!parent) {
      return;
    }
    this.#moveSubtreeAfterTree(node, parent);
    tree.setParentId(node, tree.parentIdOf(parent));
    this.rebuild();
  }

  /** Make `node` (with its subtree) a top-level node right after its current tree. */
  detachFromTree(node) {
    const tree = this.tree;
    if (!tree.isNode(node) || !tree.parentOf(node)) {
      return;
    }
    this.#moveSubtreeAfterTree(node, tree.rootOf(node));
    tree.setParent(node, null);
    this.rebuild();
  }

  /** Moves `node`'s subtree right after the end of `ancestor`'s subtree. */
  #moveSubtreeAfterTree(node, ancestor) {
    const tree = this.tree;
    const subtree = tree.subtreeOf(node);
    const last = tree.descendantsOf(ancestor).filter(n => !subtree.includes(n)).at(-1) ?? ancestor;
    if (tree.nextNode(last) !== node) {
      tree.moveNodesAfter(subtree, last);
    }
  }

  closeTree(node) {
    gBrowser.removeTabs(this.tree.tabsOf(this.tree.subtreeOf(node)));
  }

  closeChildren(node) {
    gBrowser.removeTabs(this.tree.tabsOf(this.tree.descendantsOf(node)));
  }

  // ------------------------------------- public API (other windows, tools)

  nodeOf(tab) {
    return this.tree.nodeOf(tab);
  }

  descendantsOf(node) {
    return this.tree.descendantsOf(node);
  }

  /** Called by another window when the mirrored copy of `tab` changed. */
  receiveState(tab, value) {
    this.store.receive(tab, value);
  }

  stateOf(tab) {
    return this.store.stateOf(tab);
  }
}

this.ZenTreeTabs = ZenTreeTabs;
