import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const WM_CLASS = 'xnote';
const SAVE_DEBOUNCE_MS = 750;
const SETTLE_MS = 500;
const REVEAL_FALLBACK_MS = 1500;
const PAD_CACHE_US = 250000;
const TAG = '\ue000';

function readTextAsync(path, cancellable) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(path);
        file.load_contents_async(cancellable, (src, res) => {
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                resolve(ok ? new TextDecoder().decode(bytes) : null);
            } catch {
                resolve(null);
            }
        });
    });
}

function makeDirectoryAsync(dir, cancellable) {
    return new Promise((resolve, reject) => {
        dir.make_directory_async(GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
            try {
                src.make_directory_finish(res);
                resolve();
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    resolve();
                else
                    reject(e);
            }
        });
    });
}

async function ensureDirectoryAsync(dir, cancellable) {
    const parent = dir.get_parent();
    if (parent) {
        try {
            await makeDirectoryAsync(dir, cancellable);
            return;
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        await ensureDirectoryAsync(parent, cancellable);
    }
    await makeDirectoryAsync(dir, cancellable);
}

function setAttributesAsync(file, info, cancellable) {
    return new Promise((resolve, reject) => {
        file.set_attributes_async(
            info,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    src.set_attributes_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function listNamesAsync(dir, cancellable) {
    return new Promise(resolve => {
        dir.enumerate_children_async(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                let enumerator;
                try {
                    enumerator = src.enumerate_children_finish(res);
                } catch {
                    resolve([]);
                    return;
                }
                const names = [];
                const next = () => {
                    enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable, (eSrc, eRes) => {
                        let infos;
                        try {
                            infos = eSrc.next_files_finish(eRes);
                        } catch {
                            eSrc.close_async(GLib.PRIORITY_DEFAULT, null, () => resolve(names));
                            return;
                        }
                        if (!infos.length) {
                            eSrc.close_async(GLib.PRIORITY_DEFAULT, null, () => resolve(names));
                            return;
                        }
                        for (const info of infos)
                            names.push(info.get_name());
                        next();
                    });
                };
                next();
            });
    });
}

function replaceBytesAsync(file, bytes, cancellable) {
    return new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(
            new GLib.Bytes(bytes),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION | Gio.FileCreateFlags.PRIVATE,
            cancellable,
            (src, res) => {
                try {
                    src.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

async function writeStoreBytesAsync(storePath, bytes, cancellable) {
    const store = Gio.File.new_for_path(storePath);
    await replaceBytesAsync(store, bytes, cancellable);
    const fileInfo = new Gio.FileInfo();
    fileInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o600);
    await setAttributesAsync(store, fileInfo, cancellable);
}

async function flushStoreAsync(storePath, stateDir, bytes) {
    try {
        if (stateDir) {
            await ensureDirectoryAsync(stateDir, null);
            const dirInfo = new Gio.FileInfo();
            dirInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o700);
            await setAttributesAsync(stateDir, dirInfo, null);
        }
        await writeStoreBytesAsync(storePath, bytes, null);
    } catch (e) {
        console.error('xnote-placement: could not save geometry', e);
    }
}

function titleOf(content) {
    return content.split('\n')[0]
        .split(TAG)
        .filter((_, i) => i % 2 === 0)
        .map(s => s.replace(/\ue001([\ue001\ue002])/g, (_, c) => c === '\ue001' ? c : TAG))
        .join('')
        .replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '');
}

export default class XNotePlacementExtension extends Extension {
    enable() {
        this._configDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'xnote']);
        this._storePath = GLib.build_filenamev([GLib.get_user_state_dir(), 'xnote-placement', 'geometry.json']);
        this._stateDir = Gio.File.new_for_path(this._storePath).get_parent();
        this._stateDirPrepared = false;
        this._ioCancellable = new Gio.Cancellable();
        this._store = {};
        this._dirty = false;
        this._saveGen = 0;
        this._saveChain = Promise.resolve();

        this._claimed = new Map();
        this._tracked = new Map();
        this._padCache = null;
        this._padCacheAt = 0;
        this._padsLoad = null;
        this._monitorKeysCache = null;
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
            this._monitorKeysCache = null;
        });
        this._laters = global.compositor.get_laters();
        this._laterIds = new Set();
        this._timeoutIds = [];
        this._saveTimeoutId = 0;
        this._settleTimers = new Map();
        this._revealTimers = new Map();
        this._earlyConcealed = new Set();

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._onWindowCreated(win));

        const existingWindows = global.get_window_actors().map(actor => actor.meta_window);
        this._adoptChain = this._initStore(existingWindows);
    }

    disable() {
        const pendingSavePath = this._dirty && this._store && this._storePath ? this._storePath : null;
        const pendingSaveBytes = pendingSavePath
            ? new TextEncoder().encode(`${JSON.stringify(this._store, null, 1)}\n`)
            : null;
        const pendingStateDir = pendingSavePath && !this._stateDirPrepared ? this._stateDir : null;

        if (this._createdId) {
            global.display.disconnect(this._createdId);
            this._createdId = null;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }
        this._monitorKeysCache = null;
        if (this._laterIds) {
            for (const id of this._laterIds)
                this._laters.remove(id);
            this._laterIds.clear();
            this._laterIds = null;
        }
        this._laters = null;
        if (this._timeoutIds) {
            for (const id of this._timeoutIds)
                GLib.Source.remove(id);
            this._timeoutIds = null;
        }
        this._saveTimeoutId = 0;
        this._settleTimers?.clear();
        this._settleTimers = null;
        this._revealTimers?.clear();
        this._revealTimers = null;
        if (this._earlyConcealed) {
            for (const win of [...this._earlyConcealed])
                this._restoreNewWindow(win);
            this._earlyConcealed.clear();
            this._earlyConcealed = null;
        }
        this._ioCancellable?.cancel();
        this._ioCancellable = null;
        if (this._tracked) {
            for (const win of [...this._tracked.keys()])
                this._untrack(win, false);
            this._tracked = null;
        }
        this._claimed = null;
        this._padCache = null;
        this._padCacheAt = 0;
        this._padsLoad = null;
        this._adoptChain = null;
        this._saveChain = null;
        this._dirty = false;
        this._saveGen = 0;
        this._store = null;
        this._stateDirPrepared = false;
        this._stateDir = null;
        this._storePath = null;
        this._configDir = null;

        if (pendingSavePath)
            flushStoreAsync(pendingSavePath, pendingStateDir, pendingSaveBytes);
    }

    _addTimeout(ms, callback) {
        let id = 0;
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._dropTimeoutId(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeoutIds.push(id);
        return id;
    }

    _dropTimeoutId(id) {
        const idx = this._timeoutIds?.indexOf(id) ?? -1;
        if (idx >= 0)
            this._timeoutIds.splice(idx, 1);
    }

    _removeTimeout(id) {
        if (!id)
            return;
        const idx = this._timeoutIds?.indexOf(id) ?? -1;
        if (idx < 0)
            return;
        this._timeoutIds.splice(idx, 1);
        GLib.Source.remove(id);
    }

    async _initStore(existingWindows) {
        const cancellable = this._ioCancellable;
        try {
            await this._prepareStateStorage(cancellable);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.error('xnote-placement: could not prepare state directory', e);
        }
        if (!this._tracked || cancellable?.is_cancelled())
            return;
        const loaded = await this._loadStore(cancellable);
        if (!this._tracked || cancellable?.is_cancelled())
            return;
        this._store = {...loaded, ...this._store};
        for (const win of existingWindows) {
            if (!this._tracked || cancellable?.is_cancelled())
                return;
            await this._adopt(win, true);
        }
    }

    async _prepareStateStorage(cancellable) {
        await ensureDirectoryAsync(this._stateDir, cancellable);
        const dirInfo = new Gio.FileInfo();
        dirInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o700);
        await setAttributesAsync(this._stateDir, dirInfo, cancellable);
        const store = Gio.File.new_for_path(this._storePath);
        const fileInfo = new Gio.FileInfo();
        fileInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o600);
        try {
            await setAttributesAsync(store, fileInfo, cancellable);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        if (this._tracked && !cancellable?.is_cancelled())
            this._stateDirPrepared = true;
    }

    async _loadStore(cancellable) {
        const text = await readTextAsync(this._storePath, cancellable);
        if (!text)
            return {};
        try {
            const parsed = JSON.parse(text);
            return typeof parsed === 'object' && parsed !== null ? parsed : {};
        } catch (e) {
            console.error('xnote-placement: geometry store is corrupt, starting empty', e);
            return {};
        }
    }

    _saveStore() {
        if (!this._store || !this._storePath)
            return;
        const cancellable = this._ioCancellable;
        const storePath = this._storePath;
        const bytes = new TextEncoder().encode(`${JSON.stringify(this._store, null, 1)}\n`);
        const gen = ++this._saveGen;
        this._dirty = true;
        this._saveChain = this._saveChain.then(async () => {
            if (!this._tracked || cancellable?.is_cancelled())
                return;
            if (!this._stateDirPrepared)
                await this._prepareStateStorage(cancellable);
            if (!this._tracked || cancellable?.is_cancelled())
                return;
            await writeStoreBytesAsync(storePath, bytes, cancellable);
            if (this._tracked && this._saveGen === gen)
                this._dirty = false;
        }).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.error('xnote-placement: could not save geometry', e);
        });
    }

    async _readPads(cancellable) {
        const configDir = this._configDir;
        if (!configDir)
            return [];
        const names = await listNamesAsync(Gio.File.new_for_path(configDir), cancellable);
        if (!this._tracked || cancellable?.is_cancelled())
            return [];
        const infoNames = names.filter(name => name.startsWith('info-') && !name.endsWith('~'));
        const results = await Promise.all(infoNames.map(async name => {
            const text = await readTextAsync(GLib.build_filenamev([configDir, name]), cancellable);
            if (!text)
                return null;

            const line = text.split('\n').find(l => l.startsWith('content '));
            if (!line)
                return null;
            const contentName = line.slice('content '.length).trim();
            if (!contentName.startsWith('content-') || contentName.includes('/'))
                return null;

            const content = (await readTextAsync(GLib.build_filenamev([configDir, contentName]), cancellable)) ?? '';
            return {id: name, title: titleOf(content), hidden: /^hidden 1$/m.test(text)};
        }));
        const pads = results.filter(Boolean);
        pads.sort((a, b) => a.hidden - b.hidden || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return pads;
    }

    async _pads(force = false) {
        const now = GLib.get_monotonic_time();
        if (!force && this._padCache && now - this._padCacheAt < PAD_CACHE_US)
            return this._padCache;
        if (!force && this._padsLoad)
            return this._padsLoad;
        const cancellable = this._ioCancellable;
        const load = this._readPads(cancellable);
        this._padsLoad = load;
        const pads = await load;
        if (this._padsLoad === load)
            this._padsLoad = null;
        if (this._tracked && !cancellable?.is_cancelled()) {
            this._padCache = pads;
            this._padCacheAt = GLib.get_monotonic_time();
        }
        return pads;
    }

    _matchPad(win, title, existing, pads) {
        const free = pads.filter(p => !p.hidden && p.title === title && !this._claimed.has(p.id));
        if (existing) {
            const {x, y} = win.get_frame_rect();
            const workspace = win.get_workspace()?.index();
            const here = free.find(p => {
                const g = this._store[p.id];
                return g && g.x === x && g.y === y && g.workspace === workspace;
            });
            if (here)
                return here.id;
        }
        return free[0]?.id ?? null;
    }

    async _identify(win, existing) {
        const title = win.get_title() ?? '';
        let pads = await this._pads();
        if (!this._tracked)
            return null;
        const id = this._matchPad(win, title, existing, pads);
        if (id)
            return id;
        pads = await this._pads(true);
        if (!this._tracked)
            return null;
        return this._matchPad(win, title, existing, pads);
    }

    _monitorKeys() {
        if (this._monitorKeysCache)
            return this._monitorKeysCache;
        const keys = [];
        for (const logical of global.backend.get_monitor_manager().get_logical_monitors()) {
            const m = logical.get_monitors()[0];
            keys[logical.get_number()] = m
                ? `${m.get_serial() || ''}|${m.get_connector() || ''}`
                : null;
        }
        this._monitorKeysCache = keys;
        return keys;
    }

    _monitorIndexFor(key) {
        const idx = this._monitorKeys().indexOf(key);
        return idx >= 0 ? idx : null;
    }

    _hideNewWindow(win) {
        try {
            if (win.get_wm_class() !== WM_CLASS || win.get_window_type() !== Meta.WindowType.NORMAL)
                return;
            const actor = win.get_compositor_private();
            if (!actor)
                return;
            actor.remove_all_transitions();
            actor.opacity = 0;
            actor.hide();
            this._earlyConcealed.add(win);
        } catch {
        }
    }

    _restoreNewWindow(win) {
        try {
            const actor = win.get_compositor_private();
            if (!actor)
                return;
            actor.opacity = 255;
            if (win.is_on_all_workspaces() ||
                (win.get_workspace() === global.workspace_manager.get_active_workspace() && !win.minimized))
                actor.show();
            else
                actor.hide();
        } catch {
        }
    }

    _onWindowCreated(win) {
        if (!win || win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const wmClass = win.get_wm_class();
        if (wmClass && wmClass !== WM_CLASS)
            return;
        this._hideNewWindow(win);
        let id = 0;
        id = this._laters.add(Meta.LaterType.IDLE, () => {
            this._laterIds?.delete(id);
            if (this._tracked)
                this._enqueueAdopt(win);
            return GLib.SOURCE_REMOVE;
        });
        this._laterIds.add(id);
    }

    _enqueueAdopt(win) {
        this._adoptChain = this._adoptChain.then(async () => {
            if (!this._tracked)
                return;
            await this._adopt(win, false);
            if (!this._tracked)
                return;
            const entry = this._tracked.get(win);
            const wasConcealed = this._earlyConcealed.delete(win);
            if (wasConcealed && (!entry || !entry.concealed))
                this._restoreNewWindow(win);
        }).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.error('xnote-placement: could not adopt window', e);
            if (this._tracked && this._earlyConcealed.delete(win))
                this._restoreNewWindow(win);
        });
    }

    async _adopt(win, existing = false) {
        if (!win || !this._tracked || win.get_wm_class() !== WM_CLASS || this._tracked.has(win))
            return;
        if (win.get_window_type() !== Meta.WindowType.NORMAL || !win.get_compositor_private())
            return;

        const padId = await this._identify(win, existing);
        if (!padId || !this._tracked || this._tracked.has(win) || !win.get_compositor_private())
            return;

        const rect = win.get_frame_rect();
        const g = this._store[padId];
        const onMonitor = !g || this._monitorIndexFor(g.monitor) !== null;
        const inPlace = !g || (g.x === rect.x && g.y === rect.y &&
            g.workspace === win.get_workspace()?.index());
        const settled = existing && rect.width > 0 && rect.height > 0 && onMonitor && inPlace;
        this._claimed.set(padId, win);
        this._tracked.set(win, {padId, handlerIds: [], settled, concealed: false});

        if (!settled && g)
            this._conceal(win);
        this._applyPlacement(win, padId);
        if (win.demands_attention)
            win.unset_demands_attention?.();

        this._tracked.get(win).handlerIds = [
            win.connect('position-changed', () => {
                const entry = this._tracked?.get(win);
                if (!entry)
                    return;
                if (entry.settled) {
                    this._reveal(win);
                    this._queueSave(win);
                } else {
                    if (!entry.concealed)
                        this._conceal(win);
                    this._beginSettle(win);
                    this._applyPlacement(win, padId);
                    this._revealIfPlaced(win, padId);
                }
            }),
            win.connect('size-changed', () => {
                this._beginSettle(win);
                this._applyPlacement(win, padId);
                this._revealIfPlaced(win, padId);
                if (this._tracked?.get(win)?.settled)
                    this._queueSave(win);
            }),
            win.connect('workspace-changed', () => {
                if (this._tracked?.get(win)?.settled)
                    this._queueSave(win);
            }),
            win.connect('notify::demands-attention', () => {
                if (!this._tracked?.get(win)?.settled && win.demands_attention)
                    win.unset_demands_attention?.();
            }),
            win.connect('unmanaged', () => this._untrack(win, true)),
        ];
        if (onMonitor)
            this._beginSettle(win);
    }

    _beginSettle(win) {
        const entry = this._tracked?.get(win);
        if (!entry || this._settleTimers.has(win) || entry.settled)
            return;
        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return;

        const id = this._addTimeout(SETTLE_MS, () => {
            this._settleTimers?.delete(win);
            const e = this._tracked?.get(win);
            if (e) {
                e.settled = true;
                this._reveal(win);
                this._queueSave(win);
            }
        });
        this._settleTimers.set(win, id);
    }

    _conceal(win) {
        const entry = this._tracked?.get(win);
        if (!entry || entry.concealed)
            return;
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        actor.remove_all_transitions?.();
        actor.opacity = 0;
        actor.hide();
        entry.concealed = true;
        if (!this._revealTimers.has(win)) {
            const id = this._addTimeout(REVEAL_FALLBACK_MS, () => {
                this._revealTimers?.delete(win);
                if (this._tracked?.has(win))
                    this._reveal(win);
            });
            this._revealTimers.set(win, id);
        }
    }

    _reveal(win) {
        const entry = this._tracked?.get(win);
        if (!entry)
            return;
        const revealId = this._revealTimers?.get(win);
        if (revealId) {
            this._revealTimers.delete(win);
            this._removeTimeout(revealId);
        }
        if (!entry.concealed)
            return;
        entry.concealed = false;
        const actor = win.get_compositor_private();
        if (actor) {
            actor.opacity = 255;
            if (win.is_on_all_workspaces() ||
                (win.get_workspace() === global.workspace_manager.get_active_workspace() && !win.minimized))
                actor.show();
            else
                actor.hide();
        }
    }

    _isPlaced(win, padId) {
        const g = this._store[padId];
        if (!g)
            return true;
        if (Number.isInteger(g.workspace) && win.get_workspace()?.index() !== g.workspace) {
            const idx = Math.min(g.workspace, global.workspace_manager.get_n_workspaces() - 1);
            if (idx >= 0 && win.get_workspace()?.index() !== idx)
                return false;
        }
        const monitor = this._monitorIndexFor(g.monitor);
        if (monitor === null)
            return false;
        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return false;
        const area = win.get_work_area_for_monitor(monitor);
        const x = Math.max(area.x, Math.min(g.x, area.x + area.width - rect.width));
        const y = Math.max(area.y, Math.min(g.y, area.y + area.height - rect.height));
        return rect.x === x && rect.y === y;
    }

    _revealIfPlaced(win, padId) {
        const entry = this._tracked?.get(win);
        if (!entry?.concealed)
            return;
        if (!entry.settled && win.demands_attention)
            win.unset_demands_attention?.();
        if (this._isPlaced(win, padId))
            this._reveal(win);
    }

    _applyPlacement(win, padId) {
        if (!this._tracked?.get(win)?.settled && win.demands_attention)
            win.unset_demands_attention?.();
        const g = this._store[padId];
        if (!g)
            return;

        if (Number.isInteger(g.workspace)) {
            const wm = global.workspace_manager;
            const idx = Math.min(g.workspace, wm.get_n_workspaces() - 1);
            if (idx >= 0 && win.get_workspace()?.index() !== idx)
                win.change_workspace_by_index(idx, false);
        }
        if (!this._tracked?.get(win)?.settled && win.demands_attention)
            win.unset_demands_attention?.();

        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return;

        const monitor = this._monitorIndexFor(g.monitor);
        if (monitor === null)
            return;

        const area = win.get_work_area_for_monitor(monitor);
        const x = Math.max(area.x, Math.min(g.x, area.x + area.width - rect.width));
        const y = Math.max(area.y, Math.min(g.y, area.y + area.height - rect.height));
        if (rect.x !== x || rect.y !== y)
            win.move_frame(true, x, y);
        this._revealIfPlaced(win, padId);
    }

    _queueSave(win) {
        const entry = this._tracked?.get(win);
        if (!entry)
            return;

        const workspace = win.get_workspace();
        if (!workspace)
            return;
        const monitor = this._monitorKeys()[win.get_monitor()];
        if (!monitor)
            return;
        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return;
        this._store[entry.padId] = {
            x: rect.x, y: rect.y,
            width: rect.width, height: rect.height,
            monitor,
            workspace: workspace.index(),
        };
        this._dirty = true;

        if (this._saveTimeoutId) {
            this._removeTimeout(this._saveTimeoutId);
            this._saveTimeoutId = 0;
        }
        this._saveTimeoutId = this._addTimeout(SAVE_DEBOUNCE_MS, () => {
            this._saveTimeoutId = 0;
            this._saveStore();
        });
    }

    _untrack(win, flush) {
        const entry = this._tracked?.get(win);
        if (!entry)
            return;
        if (entry.concealed) {
            entry.concealed = false;
            try {
                const actor = win.get_compositor_private();
                if (actor) {
                    actor.opacity = 255;
                    if (win.is_on_all_workspaces() ||
                        (win.get_workspace() === global.workspace_manager.get_active_workspace() && !win.minimized))
                        actor.show();
                    else
                        actor.hide();
                }
            } catch {
            }
        }
        const revealId = this._revealTimers?.get(win);
        if (revealId) {
            this._revealTimers.delete(win);
            this._removeTimeout(revealId);
        }
        const settleId = this._settleTimers?.get(win);
        if (settleId) {
            this._settleTimers.delete(win);
            this._removeTimeout(settleId);
        }
        for (const id of entry.handlerIds)
            win.disconnect(id);
        this._claimed.delete(entry.padId);
        this._tracked.delete(win);

        if (flush && this._saveTimeoutId) {
            this._removeTimeout(this._saveTimeoutId);
            this._saveTimeoutId = 0;
            this._saveStore();
        }
    }
}
