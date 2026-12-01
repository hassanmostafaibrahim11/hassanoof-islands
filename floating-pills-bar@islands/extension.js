// Floating Pills Top Bar — GNOME Shell 50
//
// * Restyles the top bar into three floating "pills" (left / center / right)
// * Hides the bar while a window is maximized on the primary monitor.
//   Touch the top edge of the screen to reveal it; while it is shown the
//   maximized window slides down together with the bar (same animation).
// * Also tucks the bar away while a window is being dragged toward the top.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// ---- tweakables -----------------------------------------------------------
const ANIM_MS = 300;          // show / hide animation
const POLL_MS = 250;          // how often we check the pointer left the bar
const HOT_ZONE_PX = 1;        // height of the invisible reveal strip
const PILL_INSET_Y = 1.7;       // vertical gap (top and bottom) between the panel edge and a pill
const PILL_MARGIN_X = 3;      // gap between the screen's left/right edge and the outer pills
const PILL_PAD_X = 6;         // extra horizontal padding around pill content
const PILL_COLOR = [0.22, 0.08, 0.38, 0.20];   // r, g, b, a
const PILL_BORDER = [1, 1, 1, 0.06];
const PILL_RADIUS = 8;        // corner radius of every pill's rounded ends
const HOVER_TOLERANCE_PX = 6; // pointer may be this far below the bar and still "on" it
// How a maximized window makes room for the bar while it is shown:
// 'shift'  : the whole window slides down below the screen edge, then back up
// 'squeeze': top edge slides down with the bar, bottom edge stays put (window is compressed)
// 'resize' : the window is really resized below the bar (client redraw may lag)
const PUSH_MODE = 'shift';
const DRAG_NEAR_PX = 110;     // while dragging a window, hide the bar when the pointer is this close to the top
const DRAG_POLL_MS = 40;
const SETTLE_MS = 900;        // ignore a freshly opened window for this long
// ---------------------------------------------------------------------------

function isMaximized(win) {
    try {
        if (typeof win.is_maximized === 'function')
            return win.is_maximized();
    } catch (_e) { /* fall through */ }
    try {
        if (typeof win.get_maximized === 'function')
            return win.get_maximized() === Meta.MaximizeFlags.BOTH;
    } catch (_e) { /* fall through */ }
    return !!(win.maximized_horizontally && win.maximized_vertically);
}

// Draw one pill: 'left' (rounded start, pointed end), 'right' (pointed start,
// rounded end) or 'center' (rounded rectangle).
function drawPill(area, shape) {
    const cr = area.get_context();
    const [w, h] = area.get_surface_size();
    const d = h / 2;   // depth of the pointed end

    cr.setSourceRGBA(0, 0, 0, 0);
    cr.paint();

    const r = Math.min(PILL_RADIUS, h / 2);
    cr.newSubPath();
    if (shape === 'left') {
        // rounded start, pointed end
        cr.moveTo(r, 0);
        cr.lineTo(w - d, 0);
        cr.lineTo(w, h / 2);
        cr.lineTo(w - d, h);
        cr.lineTo(r, h);
        cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
        cr.lineTo(0, r);
        cr.arc(r, r, r, Math.PI, 3 * Math.PI / 2);
        cr.closePath();
    } else if (shape === 'right') {
        // pointed start, rounded end
        cr.moveTo(d, 0);
        cr.lineTo(w - r, 0);
        cr.arc(w - r, r, r, -Math.PI / 2, 0);
        cr.lineTo(w, h - r);
        cr.arc(w - r, h - r, r, 0, Math.PI / 2);
        cr.lineTo(d, h);
        cr.lineTo(0, h / 2);
        cr.closePath();
    } else {
        cr.arc(w - r, r, r, -Math.PI / 2, 0);
        cr.arc(w - r, h - r, r, 0, Math.PI / 2);
        cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
        cr.arc(r, r, r, Math.PI, 3 * Math.PI / 2);
        cr.closePath();
    }

    cr.setSourceRGBA(...PILL_COLOR);
    cr.fillPreserve();
    cr.setSourceRGBA(...PILL_BORDER);
    cr.setLineWidth(1);
    cr.stroke();
    cr.$dispose();
}

function isNormalWindow(win) {
    return !!win && win.get_window_type() === Meta.WindowType.NORMAL;
}

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------
export default class FloatingPillsBar extends Extension {
    enable() {
        this._enabled = true;
        this._conns = [];
        this._shifted = new Set();
        this._sweepId = 0;
        this._dragging = false;
        this._dragNear = false;
        this._dragPollId = 0;
        this._shown = null;     // unknown until first _update()
        this._lastHitTitle = undefined;
        this._mapTimes = new Map();
        this._mapIds = new Set();
        this._struts = null;
        this._hover = false;
        this._hasMax = false;
        this._pollId = 0;
        this._idleId = 0;
        this._syncId = 0;

        const panel = Main.panel;
        this._panelBox = Main.layoutManager.panelBox;

        panel.add_style_class_name('fp-panel');

        // --- pill backgrounds (a separate layer just below the panel) ------
        this._layer = new St.Widget({name: 'fp-pill-layer', reactive: false});
        this._shapes = ['left', 'center', 'right'];
        this._pills = this._shapes.map(shape => {
            const pill = new St.DrawingArea({reactive: false});
            pill.connect('repaint', area => drawPill(area, shape));
            this._layer.add_child(pill);
            return pill;
        });
        Main.uiGroup.insert_child_below(this._layer, this._panelBox);

        // --- invisible reveal strip at the top edge ------------------------
        this._hot = new St.Widget({name: 'fp-hotzone', reactive: true, visible: false});
        Main.layoutManager.addChrome(this._hot, {affectsStruts: false, trackFullscreen: true});
        this._connect(this._hot, 'enter-event', () => {
            this._onHotEnter();
            return Clutter.EVENT_PROPAGATE;
        });

        // --- pill geometry follows the panel boxes -------------------------
        for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
            this._connect(box, 'notify::allocation', () => this._queueSync());
            this._connect(box, 'child-added', () => this._queueSync());
            this._connect(box, 'child-removed', () => this._queueSync());
        }
        this._connect(panel, 'notify::allocation', () => this._queueSync());
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._relayout();
            this._queueUpdate();
        });

        // --- maximize tracking --------------------------------------------
        const wm = global.window_manager;
        for (const sig of ['size-changed', 'minimize', 'unminimize',
            'destroy', 'switch-workspace'])
            this._connect(wm, sig, () => this._queueUpdate());
        // New windows are ignored until they have settled (avoids fighting
        // the shell's map animation / the app's first configure).
        this._connect(wm, 'map', (_wm, actor) => {
            const win = actor && actor.meta_window;
            if (win)
                this._mapTimes.set(win, GLib.get_monotonic_time() / 1000);
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS + 100, () => {
                this._mapIds.delete(id);
                this._queueUpdate();
                return GLib.SOURCE_REMOVE;
            });
            this._mapIds.add(id);
        });
        this._connect(global.display, 'notify::focus-window', () => this._queueUpdate());
        this._connect(global.display, 'window-entered-monitor', () => this._queueUpdate());
        this._connect(global.display, 'window-left-monitor', () => this._queueUpdate());
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._queueUpdate());

        this._connect(global.display, 'grab-op-begin', (_d, _win, op) => this._onGrabBegin(op));
        this._connect(global.display, 'grab-op-end', () => this._onGrabEnd());

        this._connect(Main.overview, 'showing', () => this._update());
        this._connect(Main.overview, 'hiding', () => this._update());
        this._connect(Main.overview, 'hidden', () => this._update());

        this._relayout();
        this._update();
        this._queueSync();
    }

    disable() {
        this._enabled = false;

        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        for (const id of this._mapIds)
            GLib.source_remove(id);
        this._mapIds.clear();
        this._mapTimes.clear();
        if (this._frozenId) {
            GLib.source_remove(this._frozenId);
            this._frozenId = 0;
        }

        for (const [obj, id] of this._conns) {
            try { obj.disconnect(id); } catch (_e) { /* already gone */ }
        }
        this._conns = [];

        if (this._dragPollId) {
            GLib.source_remove(this._dragPollId);
            this._dragPollId = 0;
        }
        if (this._sweepId) {
            GLib.source_remove(this._sweepId);
            this._sweepId = 0;
        }

        for (const actor of this._shifted)
            this._resetActor(actor, false);
        this._shifted.clear();

        // Restore panel.
        this._panelBox.remove_all_transitions();
        this._panelBox.translation_y = 0;
        this._panelBox.opacity = 255;
        this._panelBox.show();
        this._setStruts(true, true);
        Main.panel.remove_style_class_name('fp-panel');

        if (this._hot) {
            Main.layoutManager.removeChrome(this._hot);
            this._hot.destroy();
            this._hot = null;
        }
        if (this._layer) {
            this._layer.destroy();
            this._layer = null;
            this._pills = null;
        }

        this._panelBox = null;
    }

    // ---- helpers ---------------------------------------------------------
    _connect(obj, name, fn) {
        this._conns.push([obj, obj.connect(name, fn)]);
    }

    _primaryMonitor() {
        return Main.layoutManager.primaryMonitor;
    }

    _relayout() {
        const mon = this._primaryMonitor();
        if (!mon || !this._layer)
            return;
        this._layer.set_position(mon.x, mon.y);
        this._layer.set_size(mon.width, Math.max(this._panelBox.height, 1));
        this._hot.set_position(mon.x, mon.y);
        this._hot.set_size(mon.width, HOT_ZONE_PX);
    }

    // ---- pills -----------------------------------------------------------
    _queueSync() {
        if (this._syncId || !this._enabled)
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._syncId = 0;
            try {
                this._syncPills();
            } catch (e) {
                console.error(`floating-pills-bar: pill sync failed: ${e}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncPills() {
        if (!this._enabled || !this._layer || !this._panelBox.visible)
            return;

        const panel = Main.panel;
        const boxes = [panel._leftBox, panel._centerBox, panel._rightBox];
        const [layerX] = this._layer.get_transformed_position();
        const h = Math.max(panel.height - PILL_INSET_Y * 2, 0);

        boxes.forEach((box, i) => {
            let x1 = Infinity;
            let x2 = -Infinity;
            for (const child of box.get_children()) {
                if (!child.visible)
                    continue;
                const [w] = child.get_transformed_size();
                if (w <= 1)
                    continue;
                const [cx] = child.get_transformed_position();
                x1 = Math.min(x1, cx);
                x2 = Math.max(x2, cx + w);
            }

            const pill = this._pills[i];
            if (!(x2 > x1)) {
                pill.hide();
                return;
            }

            const d = h / 2;
            const layerW = this._layer.width;
            const shape = this._shapes[i];
            let px1 = x1 - layerX - PILL_PAD_X;
            let px2 = x2 - layerX + PILL_PAD_X;
            if (shape === 'left') {
                px1 = PILL_MARGIN_X;    // small gap from the screen edge
                px2 += d;               // room for the pointed end
            } else if (shape === 'right') {
                px1 -= d;
                px2 = layerW - PILL_MARGIN_X;
            }

            pill.show();
            pill.set_position(Math.round(px1), PILL_INSET_Y);
            pill.set_size(Math.round(px2 - px1), Math.round(h));
            pill.queue_repaint();
        });
    }

    // ---- auto-hide logic -------------------------------------------------
    _queueUpdate() {
        if (this._idleId || !this._enabled)
            return;
        // coalesce bursts of window signals into one update
        this._idleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._idleId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _computeHasMaximized() {
        const ws = global.workspace_manager.get_active_workspace();
        const mon = Main.layoutManager.primaryIndex;
        const hit = ws.list_windows().find(w => this._isRealMaximized(w, mon));
        const title = hit ? `${hit.get_wm_class()} / ${hit.get_title()}` : null;
        if (title !== this._lastHitTitle) {
            this._lastHitTitle = title;
            console.log(`floating-pills-bar: maximized window = ${title}`);
        }
        return !!hit;
    }

    // A window only counts if it is really maximized AND really visible on
    // screen (ignores ghost / unmapped / hidden / desktop-widget windows).
    _isRealMaximized(w, mon) {
        if (!w || w.minimized || !isNormalWindow(w) || w.get_monitor() !== mon)
            return false;
        const t = this._mapTimes.get(w);
        if (t !== undefined && GLib.get_monotonic_time() / 1000 - t < SETTLE_MS)
            return false;
        try {
            if (typeof w.is_skip_taskbar === 'function' && w.is_skip_taskbar())
                return false;
            if (typeof w.showing_on_its_workspace === 'function' &&
                !w.showing_on_its_workspace())
                return false;
            const actor = w.get_compositor_private();
            if (!actor || !actor.visible || actor.opacity === 0 || !actor.mapped)
                return false;
            // Rule: any window touching the top edge of the screen (or sitting
            // flush under the bar's reserved strip) hides the bar.
            const r = w.get_frame_rect();
            const m = Main.layoutManager.monitors[mon];
            if (!m)
                return false;
            const touchesTop = r.y <= m.y + this._panelBox.height + 2;
            if (!touchesTop && !isMaximized(w))
                return false;
        } catch (_e) {
            return false;
        }
        return true;
    }

    _menuOpen() {
        const mm = Main.panel.menuManager;
        return !!(mm && mm.activeMenu);
    }

    _update() {
        if (!this._enabled || this._inUpdate)
            return;
        // loop breaker: if state flips too often, freeze for a moment
        const now = GLib.get_monotonic_time() / 1000;
        this._flips = (this._flips || []).filter(t => now - t < 1000);
        if (this._flips.length > 8) {
            if (!this._frozenId) {
                this._frozenId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                    this._frozenId = 0;
                    this._flips = [];
                    this._queueUpdate();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }
        this._inUpdate = true;
        const t0 = GLib.get_monotonic_time();
        try {
            const prevMax = this._hasMax;
            this._hasMax = this._computeHasMaximized();
            if (prevMax !== this._hasMax)
                this._flips.push(now);

            const overview = Main.overview.visible;
            const dragHide = this._dragging && this._dragNear;
            const show = overview ||
                (!dragHide && (!this._hasMax || this._hover || this._menuOpen()));

            if (PUSH_MODE === 'resize') {
                // Struts follow the bar: windows are really resized.
                this._setStruts(!this._hasMax || show);
                this._applyShown(show);
            } else {
                // No struts while a window is maximized; the window is slid
                // down in sync with the bar instead.
                this._setStruts(!this._hasMax);
                this._applyShown(show);
                this._applyShift(show && this._hasMax && !overview);
            }
        } catch (e) {
            console.error(`floating-pills-bar: update failed: ${e}`);
        } finally {
            this._inUpdate = false;
            const ms = (GLib.get_monotonic_time() - t0) / 1000;
            if (ms > 30)
                console.warn(`floating-pills-bar: slow update ${ms.toFixed(0)}ms`);
        }
    }

    _setStruts(on, force = false) {
        if (!force && this._struts === on)
            return;
        this._struts = on;
        const lm = Main.layoutManager;
        lm.untrackChrome(lm.panelBox);
        lm.trackChrome(lm.panelBox, {affectsStruts: on, trackFullscreen: true});
    }

    _applyShown(show) {
        if (this._shown === show)
            return;
        const first = this._shown === null;
        this._shown = show;

        const targets = [this._panelBox, this._layer];
        const dur = first ? 0 : ANIM_MS;

        if (show) {
            this._hot.hide();
            for (const t of targets) {
                t.show();
                t.ease({
                    translation_y: 0,
                    opacity: 255,
                    duration: dur,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            this._queueSync();
        } else {
            const dist = -(this._panelBox.height + 2);
            for (const t of targets) {
                t.ease({
                    translation_y: dist,
                    opacity: 0,
                    duration: dur,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (this._enabled && this._shown === false) {
                            t.hide();
                            this._hot.show();
                        }
                    },
                });
            }
        }
    }

    // Make room for the bar over maximized windows, in sync with the bar.
    _resetActor(actor, animate, mode) {
        try {
            if (animate) {
                actor.ease({
                    translation_y: 0,
                    scale_y: 1,
                    duration: ANIM_MS,
                    mode,
                    onComplete: () => {
                        actor.translation_y = 0;
                        actor.scale_y = 1;
                    },
                });
            } else {
                actor.remove_all_transitions();
                actor.translation_y = 0;
                actor.scale_y = 1;
            }
        } catch (_e) { /* actor destroyed */ }
    }

    _applyShift(on) {
        if (on) {
            const ws0 = global.workspace_manager.get_active_workspace();
            const mon0 = Main.layoutManager.primaryIndex;
            const cur = global.get_window_actors().filter(a => {
                const w = a.meta_window;
                return w && w.located_on_workspace(ws0) && this._isRealMaximized(w, mon0);
            });
            if (this._shiftOn && cur.length === this._shifted.size &&
                cur.every(a => this._shifted.has(a)))
                return;     // already shifted, nothing to restart
        } else if (!this._shiftOn && this._shifted.size === 0) {
            return;
        }
        this._shiftOn = on;
        const mode = on ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_IN_QUAD;

        if (on) {
            const dy = this._panelBox.height;
            const ws = global.workspace_manager.get_active_workspace();
            const mon = Main.layoutManager.primaryIndex;
            const wanted = new Set();

            for (const actor of global.get_window_actors()) {
                const w = actor.meta_window;
                if (!w || !w.located_on_workspace(ws) || !this._isRealMaximized(w, mon))
                    continue;
                wanted.add(actor);

                const props = {translation_y: dy, duration: ANIM_MS, mode};
                if (PUSH_MODE === 'squeeze') {
                    // Top edge goes down by dy, bottom edge stays where it is.
                    actor.set_pivot_point(0, 0);
                    props.scale_y = Math.max((actor.height - dy) / actor.height, 0.5);
                }
                actor.ease(props);
            }

            // Windows that are no longer maximized go straight back.
            for (const actor of this._shifted) {
                if (!wanted.has(actor))
                    this._resetActor(actor, false);
            }
            this._shifted = wanted;
        } else {
            for (const actor of this._shifted)
                this._resetActor(actor, true, mode);
            this._shifted.clear();
            this._queueSweep();
        }
    }

    // Safety net: once the bar is away, make sure no window is left displaced,
    // so every maximized window covers the whole screen again.
    _queueSweep() {
        if (this._sweepId)
            return;
        this._sweepId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANIM_MS + 80, () => {
            this._sweepId = 0;
            if (!this._enabled || this._shifted.size > 0)
                return GLib.SOURCE_REMOVE;
            for (const actor of global.get_window_actors()) {
                if (actor.translation_y !== 0 || actor.scale_y !== 1)
                    this._resetActor(actor, false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- window dragging -------------------------------------------------
    _onGrabBegin(op) {
        const moving = op === Meta.GrabOp.MOVING ||
            op === Meta.GrabOp.MOVING_UNCONSTRAINED ||
            op === Meta.GrabOp.KEYBOARD_MOVING;
        if (!moving)
            return;
        this._dragging = true;
        this._dragNear = false;
        if (this._dragPollId)
            return;
        this._dragPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DRAG_POLL_MS, () => {
            if (!this._dragging) {
                this._dragPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const mon = this._primaryMonitor();
            const [x, y] = global.get_pointer();
            const near = !!mon && x >= mon.x && x < mon.x + mon.width &&
                y - mon.y < DRAG_NEAR_PX;
            if (near !== this._dragNear) {
                this._dragNear = near;
                this._update();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onGrabEnd() {
        if (!this._dragging)
            return;
        this._dragging = false;
        this._dragNear = false;
        this._update();
        this._queueUpdate();
    }

    // ---- hover handling --------------------------------------------------
    _onHotEnter() {
        // Ignore while dragging something (e.g. dragging a window to the top
        // edge to maximize it).
        const [, , mods] = global.get_pointer();
        if (mods & Clutter.ModifierType.BUTTON1_MASK)
            return;

        this._hover = true;
        this._update();
        this._startPoll();
    }

    _pointerOnBar() {
        const [x, y] = global.get_pointer();
        const mon = this._primaryMonitor();
        if (!mon)
            return false;
        return x >= mon.x && x < mon.x + mon.width &&
            y >= mon.y && y <= mon.y + this._panelBox.height + HOVER_TOLERANCE_PX;
    }

    _startPoll() {
        if (this._pollId)
            return;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            if (this._pointerOnBar() || this._menuOpen())
                return GLib.SOURCE_CONTINUE;
            this._pollId = 0;
            this._hover = false;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }
}
