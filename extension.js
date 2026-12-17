import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const WM_CLASS = 'xnote';
const SAVE_DEBOUNCE_MS = 250;
const SETTLE_MS = 500;
const REVEAL_FALLBACK_MS = 1500;
const PAD_CACHE_US = 250000;
const TAG = '\ue000';

function reportError(message, error) {
    if (!error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
        console.error(message, error);
}

function readTextAsync(path, decoder, cancellable) {
    return new Promise(resolve => {
        const file = Gio.File.new_for_path(path);
        file.load_contents_async(cancellable, (src, res) => {
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                resolve(ok ? {text: decoder.decode(bytes), failed: false} : {text: null, failed: true});
            } catch (e) {
                resolve({text: null, failed: !e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)});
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
                } catch (e) {
                    resolve(e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ? [] : null);
                    return;
                }
                const names = [];
                const closeAndResolve = result => {
                    const cancelled = Boolean(cancellable?.is_cancelled());
                    enumerator.close_async(GLib.PRIORITY_DEFAULT, null, (cSrc, cRes) => {
                        try {
                            cSrc.close_finish(cRes);
                        } catch (e) {
                            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CLOSED))
                                reportError('xnote-placement: could not close config directory', e);
                        }
                        if (!cancelled)
                            resolve(cancellable?.is_cancelled() ? [] : result);
                    });
                    if (cancelled)
                        resolve([]);
                };
                const next = () => {
                    enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable, (eSrc, eRes) => {
                        let infos;
                        try {
                            infos = eSrc.next_files_finish(eRes);
                        } catch {
                            closeAndResolve(null);
                            return;
                        }
                        if (!infos.length) {
                            closeAndResolve(names);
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

function titleOf(content) {
    return content.split('\n')[0]
        .split(TAG)
        .filter((_, i) => i % 2 === 0)
        .map(s => s.replace(/\ue001([\ue001\ue002])/g, (_, c) => c === '\ue001' ? c : TAG))
        .join('')
        .replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '');
}

function snapInstanceOf(sandboxedAppId) {
    const match = /^(xnote(?:_[a-z0-9]{1,10})?)_xnote$/.exec(sandboxedAppId ?? '');
    return match ? match[1] : null;
}

export default class XNotePlacementExtension extends Extension {
    enable() {
        this._configDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'xnote']);
        this._storePath = GLib.build_filenamev([GLib.get_user_state_dir(), 'xnote-placement', 'geometry.json']);
        this._stateDir = Gio.File.new_for_path(this._storePath).get_parent();
        this._stateDirPrepared = false;
        this._ioCancellable = new Gio.Cancellable();
        this._decoder = new TextDecoder();
        this._encoder = new TextEncoder();
        this._store = {};
        this._saveChain = Promise.resolve();

        this._claimed = new Map();
        this._tracked = new Map();
        this._padCaches = new Map();
        this._laters = global.compositor.get_laters();
        this._laterIds = new Set();
        this._timeoutIds = [];
        this._saveTimeoutId = 0;
        this._settleTimers = new Map();
        this._revealTimers = new Map();
        this._earlyConcealed = new Set();

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._onWindowCreated(win));
        this._grabOpEndId = global.display.connect('grab-op-end', (_display, win) => {
            if (this._tracked?.get(win)?.settled)
                this._saveNow(win);
        });

        const existingWindows = global.get_window_actors().map(actor => actor.meta_window);
        const cancellable = this._ioCancellable;
        this._adoptChain = this._initStore(existingWindows, cancellable);
    }

    disable() {
        if (this._createdId) {
            global.display.disconnect(this._createdId);
            this._createdId = null;
        }
        if (this._grabOpEndId) {
            global.display.disconnect(this._grabOpEndId);
            this._grabOpEndId = null;
        }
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
                this._restoreActor(win);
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
        this._claimed?.clear();
        this._claimed = null;
        this._padCaches?.clear();
        this._padCaches = null;
        this._adoptChain = null;
        this._saveChain = null;
        this._store = null;
        this._decoder = null;
        this._encoder = null;
        this._stateDirPrepared = false;
        this._stateDir = null;
        this._storePath = null;
        this._configDir = null;
    }

    _isActive(cancellable) {
        return Boolean(cancellable) && this._ioCancellable === cancellable && !cancellable.is_cancelled();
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

    async _initStore(existingWindows, cancellable) {
        try {
            await this._prepareStateStorage(cancellable);
        } catch (e) {
            reportError('xnote-placement: could not prepare state directory', e);
        }
        if (!this._isActive(cancellable))
            return;
        const loaded = await this._loadStore(cancellable);
        if (!this._isActive(cancellable))
            return;
        this._store = {...loaded, ...this._store};
        for (const exactOnly of [true, false]) {
            for (const win of existingWindows) {
                if (!this._isActive(cancellable))
                    return;
                try {
                    await this._adopt(win, true, cancellable, exactOnly);
                } catch (e) {
                    reportError('xnote-placement: could not adopt window', e);
                }
            }
        }
    }

    async _prepareStateStorage(cancellable) {
        const stateDir = this._stateDir;
        const storePath = this._storePath;
        await ensureDirectoryAsync(stateDir, cancellable);
        if (!this._isActive(cancellable))
            return;
        const dirInfo = new Gio.FileInfo();
        dirInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o700);
        await setAttributesAsync(stateDir, dirInfo, cancellable);
        if (!this._isActive(cancellable))
            return;
        const store = Gio.File.new_for_path(storePath);
        const fileInfo = new Gio.FileInfo();
        fileInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o600);
        try {
            await setAttributesAsync(store, fileInfo, cancellable);
        } catch (e) {
            if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        if (this._isActive(cancellable))
            this._stateDirPrepared = true;
    }

    async _loadStore(cancellable) {
        const {text} = await readTextAsync(this._storePath, this._decoder, cancellable);
        if (!text || !this._isActive(cancellable))
            return {};
        try {
            const parsed = JSON.parse(text);
            return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
        } catch (e) {
            reportError('xnote-placement: geometry store is corrupt, starting empty', e);
            return {};
        }
    }

    _saveStore() {
        const cancellable = this._ioCancellable;
        if (!this._isActive(cancellable) || !this._store || !this._storePath)
            return;
        const storePath = this._storePath;
        const bytes = this._encoder.encode(`${JSON.stringify(this._store, null, 1)}\n`);
        this._saveChain = this._saveChain.then(async () => {
            if (!this._isActive(cancellable))
                return;
            if (!this._stateDirPrepared)
                await this._prepareStateStorage(cancellable);
            if (!this._isActive(cancellable))
                return;
            const store = Gio.File.new_for_path(storePath);
            try {
                await replaceBytesAsync(store, bytes, cancellable);
            } catch (e) {
                if (!e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) || !this._isActive(cancellable))
                    throw e;
                this._stateDirPrepared = false;
                await this._prepareStateStorage(cancellable);
                if (!this._isActive(cancellable))
                    return;
                await replaceBytesAsync(store, bytes, cancellable);
            }
            if (!this._isActive(cancellable))
                return;
            const fileInfo = new Gio.FileInfo();
            fileInfo.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, 0o600);
            await setAttributesAsync(store, fileInfo, cancellable);
        }).catch(e => {
            reportError('xnote-placement: could not save geometry', e);
        });
    }

    async _readPads({dir, prefix}, cancellable) {
        const decoder = this._decoder;
        if (!dir || !decoder || !this._isActive(cancellable))
            return {pads: [], complete: false};
        const names = await listNamesAsync(Gio.File.new_for_path(dir), cancellable);
        if (!names || !this._isActive(cancellable))
            return {pads: [], complete: false};
        const infoNames = names.filter(name => name.startsWith('info-') && !name.endsWith('~'));
        let complete = true;
        const results = await Promise.all(infoNames.map(async name => {
            if (!this._isActive(cancellable))
                return null;
            const info = await readTextAsync(GLib.build_filenamev([dir, name]), decoder, cancellable);
            if (info.failed)
                complete = false;
            const text = info.text;
            if (!text || !this._isActive(cancellable))
                return null;

            const line = text.split('\n').find(l => l.startsWith('content '));
            if (!line)
                return null;
            const contentName = line.slice('content '.length).trim();
            if (!contentName.startsWith('content-') || contentName.includes('/'))
                return null;

            const content = await readTextAsync(GLib.build_filenamev([dir, contentName]), decoder, cancellable);
            if (content.failed)
                complete = false;
            if (content.failed || !this._isActive(cancellable))
                return null;
            return {id: `${prefix}${name}`, title: titleOf(content.text ?? ''), hidden: /^hidden 1$/m.test(text)};
        }));
        if (!this._isActive(cancellable))
            return {pads: [], complete: false};
        const pads = results.filter(Boolean);
        pads.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return {pads, complete};
    }

    async _pads(folder, cancellable, force = false) {
        if (!this._isActive(cancellable))
            return {pads: [], complete: false};
        let cache = this._padCaches.get(folder.dir);
        if (!cache) {
            cache = {read: null, at: 0, load: null};
            this._padCaches.set(folder.dir, cache);
        }
        const now = GLib.get_monotonic_time();
        if (!force && cache.read && now - cache.at < PAD_CACHE_US)
            return cache.read;
        if (!force && cache.load)
            return cache.load;
        const load = this._readPads(folder, cancellable);
        cache.load = load;
        try {
            const read = await load;
            if (cache.load === load && this._isActive(cancellable)) {
                cache.read = read;
                cache.at = GLib.get_monotonic_time();
            }
            return read;
        } finally {
            if (cache.load === load)
                cache.load = null;
        }
    }

    _noteFolder(instance) {
        if (!instance)
            return {dir: this._configDir, prefix: ''};
        return {
            dir: GLib.build_filenamev([GLib.get_home_dir(), 'snap', instance, 'current', '.config', 'xnote']),
            prefix: `${instance}/`,
        };
    }

    _noteFoldersFor(win) {
        const instance = snapInstanceOf(win.get_sandboxed_app_id?.());
        if (instance)
            return [this._noteFolder(instance)];
        return [this._noteFolder(null), this._noteFolder('xnote')];
    }

    _freePads(title, pads) {
        return pads.filter(p => !p.hidden && p.title === title && !this._claimed.has(p.id));
    }

    _padInPlace(win, free) {
        const {x, y} = win.get_frame_rect();
        const workspace = win.get_workspace()?.index();
        const here = free.find(p => {
            const g = this._store[p.id];
            return g && Number.isFinite(g.x) && Number.isFinite(g.y) &&
                g.x === x && g.y === y && g.workspace === workspace;
        });
        return here?.id ?? null;
    }

    _matchPad(win, title, existing, pads) {
        const free = this._freePads(title, pads);
        return (existing ? this._padInPlace(win, free) : null) ?? free[0]?.id ?? null;
    }

    async _lookIn(folder, win, title, existing, exactOnly, cancellable) {
        let read = null;
        for (const force of [false, true]) {
            if (force && existing && read.complete)
                break;
            read = await this._pads(folder, cancellable, force);
            if (!this._isActive(cancellable))
                return {id: null, read};
            const id = exactOnly
                ? this._padInPlace(win, this._freePads(title, read.pads))
                : this._matchPad(win, title, existing, read.pads);
            if (id)
                return {id, read};
        }
        return {id: null, read};
    }

    async _identify(win, existing, cancellable, exactOnly = false) {
        const title = win.get_title() ?? '';
        const [folder, fallback] = this._noteFoldersFor(win);
        const own = await this._lookIn(folder, win, title, existing, exactOnly, cancellable);
        if (own.id || !fallback || !own.read.complete || own.read.pads.length > 0 || !this._isActive(cancellable))
            return own.id;
        return (await this._lookIn(fallback, win, title, existing, exactOnly, cancellable)).id;
    }

    _monitorKeys() {
        const keys = [];
        for (const logical of global.backend.get_monitor_manager().get_logical_monitors()) {
            const m = logical.get_monitors()[0];
            keys[logical.get_number()] = m
                ? `${m.get_serial() || ''}|${m.get_connector() || ''}`
                : null;
        }
        return keys;
    }

    _monitorIndexFor(key) {
        if (!key)
            return null;
        const idx = this._monitorKeys().indexOf(key);
        return idx >= 0 ? idx : null;
    }

    _restoreActor(win) {
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        actor.opacity = 255;
        if (!win.minimized && (win.is_on_all_workspaces() ||
            win.get_workspace() === global.workspace_manager.get_active_workspace()))
            actor.show();
        else
            actor.hide();
    }

    _clearAttention(win) {
        if (win.demands_attention)
            win.unset_demands_attention();
    }

    _hideNewWindow(win) {
        if (win.get_wm_class() !== WM_CLASS || win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        actor.remove_all_transitions();
        actor.opacity = 0;
        actor.hide();
        this._earlyConcealed.add(win);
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
        const cancellable = this._ioCancellable;
        if (!this._isActive(cancellable))
            return;
        this._adoptChain = this._adoptChain.then(async () => {
            if (!this._isActive(cancellable))
                return;
            await this._adopt(win, false, cancellable);
            if (!this._isActive(cancellable))
                return;
            const entry = this._tracked.get(win);
            const wasConcealed = this._earlyConcealed.delete(win);
            if (wasConcealed && (!entry || !entry.concealed))
                this._restoreActor(win);
        }).catch(e => {
            reportError('xnote-placement: could not adopt window', e);
            if (this._isActive(cancellable) && this._earlyConcealed.delete(win))
                this._restoreActor(win);
        });
    }

    async _adopt(win, existing, cancellable, exactOnly = false) {
        if (!win || !this._isActive(cancellable) || win.get_wm_class() !== WM_CLASS || this._tracked.has(win))
            return;
        if (win.get_window_type() !== Meta.WindowType.NORMAL || !win.get_compositor_private())
            return;

        const padId = await this._identify(win, existing, cancellable, exactOnly);
        if (!padId || !this._isActive(cancellable) || this._tracked.has(win) || !win.get_compositor_private())
            return;

        const rect = win.get_frame_rect();
        const g = this._store[padId];
        const onMonitor = !g || this._monitorIndexFor(g.monitor) !== null;
        const inPlace = !g || (Number.isFinite(g.x) && Number.isFinite(g.y) &&
            g.x === rect.x && g.y === rect.y &&
            g.workspace === win.get_workspace()?.index());
        const settled = existing && rect.width > 0 && rect.height > 0 && onMonitor && inPlace;
        this._claimed.set(padId, win);
        this._tracked.set(win, {padId, handlerIds: [], settled, concealed: false});

        if (!settled) {
            if (g && onMonitor)
                this._conceal(win);
            this._applyPlacement(win, padId);
            this._clearAttention(win);
        }

        this._tracked.get(win).handlerIds = [
            win.connect('position-changed', () => {
                const entry = this._tracked?.get(win);
                if (!entry)
                    return;
                if (entry.settled) {
                    this._reveal(win);
                    this._queueSave(win);
                } else {
                    const saved = this._store[padId];
                    const hasMonitor = !saved || this._monitorIndexFor(saved.monitor) !== null;
                    if (!entry.concealed && saved && hasMonitor)
                        this._conceal(win);
                    if (hasMonitor)
                        this._beginSettle(win);
                    this._applyPlacement(win, padId);
                }
            }),
            win.connect('size-changed', () => {
                const entry = this._tracked?.get(win);
                if (!entry)
                    return;
                if (entry.settled) {
                    this._queueSave(win);
                } else {
                    const saved = this._store[padId];
                    if (!saved || this._monitorIndexFor(saved.monitor) !== null)
                        this._beginSettle(win);
                    this._applyPlacement(win, padId);
                }
            }),
            win.connect('workspace-changed', () => {
                if (this._tracked?.get(win)?.settled)
                    this._saveNow(win);
            }),
            win.connect('notify::demands-attention', () => {
                if (!this._tracked?.get(win)?.settled)
                    this._clearAttention(win);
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
        actor.remove_all_transitions();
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
        this._restoreActor(win);
    }

    _isPlaced(win, padId) {
        const g = this._store[padId];
        if (!g)
            return true;
        if (!Number.isFinite(g.x) || !Number.isFinite(g.y))
            return false;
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
        if (!entry.settled)
            this._clearAttention(win);
        if (this._isPlaced(win, padId))
            this._reveal(win);
    }

    _applyPlacement(win, padId) {
        const g = this._store[padId];
        if (!g)
            return;

        if (Number.isInteger(g.workspace)) {
            const wm = global.workspace_manager;
            const idx = Math.min(g.workspace, wm.get_n_workspaces() - 1);
            if (idx >= 0 && win.get_workspace()?.index() !== idx)
                win.change_workspace_by_index(idx, false);
        }
        if (!this._tracked?.get(win)?.settled)
            this._clearAttention(win);

        if (!Number.isFinite(g.x) || !Number.isFinite(g.y))
            return;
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

    _recordGeometry(win) {
        const entry = this._tracked?.get(win);
        if (!entry)
            return false;

        const workspace = win.get_workspace();
        if (!workspace)
            return false;
        const monitor = this._monitorKeys()[win.get_monitor()];
        if (!monitor)
            return false;
        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return false;
        this._store[entry.padId] = {
            x: rect.x, y: rect.y,
            width: rect.width, height: rect.height,
            monitor,
            workspace: workspace.index(),
        };
        return true;
    }

    _queueSave(win) {
        if (!this._recordGeometry(win))
            return;

        if (this._saveTimeoutId) {
            this._removeTimeout(this._saveTimeoutId);
            this._saveTimeoutId = 0;
        }
        this._saveTimeoutId = this._addTimeout(SAVE_DEBOUNCE_MS, () => {
            this._saveTimeoutId = 0;
            this._saveStore();
        });
    }

    _saveNow(win) {
        if (!this._recordGeometry(win))
            return;

        if (this._saveTimeoutId) {
            this._removeTimeout(this._saveTimeoutId);
            this._saveTimeoutId = 0;
        }
        this._saveStore();
    }

    _untrack(win, flush) {
        const entry = this._tracked?.get(win);
        if (!entry)
            return;
        if (entry.concealed) {
            entry.concealed = false;
            if (!flush)
                this._restoreActor(win);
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
