import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

let instance;
let saved;
const client = `imports.gi.versions.Gtk='4.0';
const {Gtk,GLib}=imports.gi;
GLib.set_prgname('xnote'); Gtk.init();
const window=new Gtk.Window({title:'Runtime Note'});
window.set_default_size(240,160); window.present();
new GLib.MainLoop(null,false).run();`;

export async function exercise(extension, {wait, expect, phase}) {
    instance = extension;
    const config = GLib.build_filenamev([GLib.get_user_config_dir(), 'xnote']);
    GLib.mkdir_with_parents(config, 0o700);
    GLib.file_set_contents(`${config}/info-runtime`, 'content content-runtime\nhidden 0\n');
    GLib.file_set_contents(`${config}/content-runtime`, 'Runtime Note');
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    launcher.setenv('WAYLAND_DISPLAY', GLib.getenv('WAYLAND_DISPLAY') || 'wayland-0', true);
    const process = launcher.spawnv(['gjs', '-c', client]);
    const until = async (check, description) => {
        for (let i = 0; i < 100; i++) {
            const value = check();
            if (value)
                return value;
            await wait(100);
        }
        throw new Error(`Timed out waiting for ${description}`);
    };
    const geometry = (id = 'info-runtime') => {
        if (!GLib.file_test(extension._storePath, GLib.FileTest.EXISTS))
            return null;
        const [, bytes] = GLib.file_get_contents(extension._storePath);
        return JSON.parse(new TextDecoder().decode(bytes))[id];
    };
    try {
        await until(() => extension._tracked.size === 1, 'a tracked real note');
        const [window] = extension._tracked.keys();
        await until(() => window.get_compositor_private()?.mapped &&
            extension._tracked.get(window)?.settled, 'the mapped note to finish initial placement');
        if (phase === 'reenabled') {
            await until(() => {
                const actual = window.get_frame_rect();
                return actual.x === saved.x && actual.y === saved.y;
            }, 'the recreated note to restore its persisted position');
        }
        const target = phase === 'reenabled' ? {x: 180, y: 200} : {x: 90, y: 120};
        window.move_frame(true, target.x, target.y);
        await until(() => {
            const actual = window.get_frame_rect();
            const stored = geometry();
            return actual.x === target.x && actual.y === target.y &&
                stored?.x === actual.x && stored?.y === actual.y &&
                stored?.workspace === window.get_workspace().index();
        }, 'the actual moved note geometry to reach disk');
        saved = geometry();
        const file = Gio.File.new_for_path(extension._storePath);
        expect((file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode') & 0o777) === 0o600, 'Geometry storage is not private');
        if (phase === 'initial') {
            GLib.file_set_contents(`${config}/info-hidden-empty`, 'content content-hidden-empty\nhidden 1\n');
            GLib.file_set_contents(`${config}/content-hidden-empty`, '');
            const hiddenRecord = {x: 420, y: 180, width: 450, height: 500, monitor: saved.monitor, workspace: 1};
            extension._store['info-hidden-empty'] = {...hiddenRecord};
            extension._saveStore();
            const emptyClient = `imports.gi.versions.Gtk='4.0';
const {Gtk,GLib}=imports.gi;
GLib.set_prgname('xnote'); Gtk.init();
const window=new Gtk.Window({title:''});
window.set_default_size(300,300); window.present();
new GLib.MainLoop(null,false).run();`;
            const emptyProc = launcher.spawnv(['gjs', '-c', emptyClient]);
            try {
                await until(() => global.get_window_actors().some(a =>
                    a.meta_window?.get_wm_class() === 'xnote' &&
                    (a.meta_window.get_title() ?? '') === '' &&
                    a.mapped), 'a newly mapped empty note');
                await wait(700);
                expect(!extension._claimed.has('info-hidden-empty'), 'New empty note hijacked a hidden empty pad');
                const [, bytes] = GLib.file_get_contents(extension._storePath);
                const after = JSON.parse(new TextDecoder().decode(bytes))['info-hidden-empty'];
                expect(after?.width === hiddenRecord.width && after?.height === hiddenRecord.height && after?.workspace === hiddenRecord.workspace,
                    'Hidden empty pad geometry was overwritten by a new note');
            } finally {
                emptyProc.force_exit();
                await new Promise(resolve => emptyProc.wait_async(null, (source, result) => {
                    source.wait_finish(result);
                    resolve();
                }));
                GLib.unlink(`${config}/info-hidden-empty`);
                GLib.unlink(`${config}/content-hidden-empty`);
                delete extension._store['info-hidden-empty'];
                extension._saveStore();
            }

            const home = GLib.get_home_dir();
            const snapDir = instanceName => GLib.build_filenamev([home, 'snap', instanceName, 'current', '.config', 'xnote']);
            const foldersFor = id => JSON.stringify(extension._noteFoldersFor({get_sandboxed_app_id: () => id}));
            const native = {dir: config, prefix: ''};
            const snap = instanceName => ({dir: snapDir(instanceName), prefix: `${instanceName}/`});
            expect(foldersFor('xnote_xnote') === JSON.stringify([snap('xnote')]),
                'A Snap note window is not matched against the Snap note folder');
            expect(foldersFor('xnote_work_xnote') === JSON.stringify([snap('xnote_work')]),
                'A parallel Snap install is not matched against its own note folder');
            expect(foldersFor(null) === JSON.stringify([native, snap('xnote')]),
                'An unsandboxed note window does not try its own folder before the Snap folder');
            expect(foldersFor('xnote_cloud-backup') === foldersFor(null) && foldersFor('firefox_firefox') === foldersFor(null),
                'Another sandboxed app id was taken for the XNote Snap');
            expect(JSON.stringify(extension._noteFoldersFor({})) === foldersFor(null),
                'A window without a sandboxed app id is not matched like an unsandboxed one');

            const snapRoot = GLib.build_filenamev([home, 'snap', 'xnote']);
            const snapData = GLib.build_filenamev([snapRoot, 'x1', '.config', 'xnote']);
            GLib.mkdir_with_parents(snapData, 0o700);
            Gio.File.new_for_path(GLib.build_filenamev([snapRoot, 'current'])).make_symbolic_link('x1', null);
            const noteFiles = (dir, name, text) => {
                GLib.file_set_contents(`${dir}/info-${name}`, `content content-${name}\nhidden 0\n`);
                GLib.file_set_contents(`${dir}/content-${name}`, text);
            };
            const removeNoteFiles = (dir, name) => {
                GLib.unlink(`${dir}/info-${name}`);
                GLib.unlink(`${dir}/content-${name}`);
            };
            const stop = async proc => {
                proc.force_exit();
                await new Promise(resolve => proc.wait_async(null, (source, result) => {
                    source.wait_finish(result);
                    resolve();
                }));
            };
            const at = (win, x, y) => win.get_frame_rect().x === x && win.get_frame_rect().y === y;

            // Mutter reads a Snap window's label from AppArmor, which an unconfined
            // test client does not have, so the test labels its window itself.
            noteFiles(snapData, 'runtime', 'Snap Runtime Note');
            const snapPids = new Set();
            const labelId = global.display.connect('window-created', (_display, win) => {
                if (snapPids.has(win.get_pid()))
                    win.get_sandboxed_app_id = () => 'xnote_xnote';
            });
            const snapProc = launcher.spawnv(['gjs', '-c', client.replace("title:'Runtime Note'", "title:'Snap Runtime Note'")]);
            snapPids.add(Number(snapProc.get_identifier()));
            try {
                const snapWindow = await until(() => [...extension._tracked]
                    .find(([, entry]) => entry.padId === 'xnote/info-runtime')?.[0],
                'a Snap note copied from the native folder to be tracked while the original is open');
                expect(snapWindow.get_sandboxed_app_id() === 'xnote_xnote', 'The Snap test window was not labelled');
                await until(() => extension._tracked.get(snapWindow)?.settled, 'the Snap note to finish initial placement');
                snapWindow.move_frame(true, 300, 260);
                await until(() => {
                    const stored = geometry('xnote/info-runtime');
                    return at(snapWindow, 300, 260) && stored?.x === 300 && stored?.y === 260;
                }, 'the Snap note geometry to reach disk');
                expect(JSON.stringify(geometry('info-runtime')) === JSON.stringify(saved),
                    'Moving a copied Snap note changed the original note\'s saved geometry');
            } finally {
                global.display.disconnect(labelId);
                await stop(snapProc);
                await until(() => ![...extension._tracked.values()].some(entry => entry.padId === 'xnote/info-runtime'),
                    'the Snap note to release tracking');
                removeNoteFiles(snapData, 'runtime');
                delete extension._store['xnote/info-runtime'];
                extension._saveStore();
            }

            const fakeWindow = (title, x, y, sandboxedAppId = null) => ({
                get_title: () => title,
                get_frame_rect: () => ({x, y, width: 240, height: 160}),
                get_workspace: () => ({index: () => 0}),
                get_sandboxed_app_id: () => sandboxedAppId,
            });
            const record = (x, y) => ({x, y, width: 240, height: 160, monitor: saved.monitor, workspace: 0});
            noteFiles(config, 'shared', 'Shared Note');
            noteFiles(snapData, 'shared', 'Shared Note');
            noteFiles(snapData, 'only', 'Snap Only Note');
            extension._store['info-shared'] = record(40, 60);
            extension._store['xnote/info-shared'] = record(500, 320);
            const realConfigDir = extension._configDir;
            const unreadableConfigDir = GLib.build_filenamev([home, 'not-a-folder']);
            GLib.file_set_contents(unreadableConfigDir, '');
            const lockedKinds = ['info', 'content'];
            const lockedDir = kind => GLib.build_filenamev([home, `locked-${kind}`, 'xnote']);
            const lockedFiles = lockedKinds.map(kind => {
                GLib.mkdir_with_parents(lockedDir(kind), 0o700);
                noteFiles(lockedDir(kind), 'shared', 'Shared Note');
                return Gio.File.new_for_path(`${lockedDir(kind)}/${kind}-shared`);
            });
            const setLockedMode = mode => lockedFiles.forEach(file =>
                file.set_attribute_uint32('unix::mode', mode, Gio.FileQueryInfoFlags.NONE, null));
            const reads = new Map();
            const readPads = extension._readPads;
            extension._readPads = function (folder, cancellable) {
                reads.set(folder.dir, (reads.get(folder.dir) ?? 0) + 1);
                return readPads.call(this, folder, cancellable);
            };
            const fresh = () => {
                extension._padCaches.clear();
                reads.clear();
            };
            try {
                const cancellable = extension._ioCancellable;
                const identify = (win, existing, exactOnly = false) =>
                    extension._identify(win, existing, cancellable, exactOnly);
                const snapAt = (x, y) => fakeWindow('Shared Note', x, y, 'xnote_xnote');
                const nativeAt = (x, y) => fakeWindow('Shared Note', x, y);
                fresh();
                expect(await identify(snapAt(40, 60), true, true) === null,
                    'A Snap window sitting where the native note was saved took the native note by position');
                expect(await identify(snapAt(40, 60), true) === 'xnote/info-shared' &&
                    await identify(snapAt(500, 320), true, true) === 'xnote/info-shared',
                'A Snap window was not matched to its own note');
                expect(await identify(nativeAt(500, 320), true, true) === null,
                    'An unlabelled window sitting where the Snap note was saved took the Snap note by position');
                expect(await identify(nativeAt(500, 320), true) === 'info-shared' &&
                    await identify(nativeAt(500, 320), false) === 'info-shared',
                'An unlabelled window was not matched to the native note of its title');
                expect(await identify(fakeWindow('Snap Only Note', 0, 0), false) === null,
                    'An unlabelled window was matched in the Snap folder while the native folder holds notes');

                extension._configDir = GLib.build_filenamev([home, 'no-native-notes', 'xnote']);
                fresh();
                expect(await identify(fakeWindow('Snap Only Note', 0, 0), false) === 'xnote/info-only',
                    'An unlabelled window was not matched in the Snap folder when there are no native notes');
                extension._configDir = unreadableConfigDir;
                fresh();
                expect(await identify(fakeWindow('Snap Only Note', 0, 0), true) === null,
                    'An unreadable native folder was taken for an empty one');
                expect(reads.get(unreadableConfigDir) === 2,
                    `An open note read an unreadable native folder ${reads.get(unreadableConfigDir) ?? 0} times, not twice`);

                setLockedMode(0);
                const unreadable = lockedFiles.every(file => {
                    try {
                        file.load_contents(null);
                        return false;
                    } catch {
                        return true;
                    }
                });
                if (unreadable) {
                    for (const kind of lockedKinds) {
                        extension._configDir = lockedDir(kind);
                        fresh();
                        expect(await identify(nativeAt(40, 60), true) === null,
                            `A note folder whose only note has an unreadable ${kind} file was taken for an empty one`);
                        expect(reads.get(lockedDir(kind)) === 2,
                            `An open note read a folder with an unreadable ${kind} file ${reads.get(lockedDir(kind)) ?? 0} times, not twice`);
                    }
                    noteFiles(lockedDir('content'), 'healthy', 'Healthy Note');
                    fresh();
                    expect(await identify(fakeWindow('Healthy Note', 0, 0), true) === 'info-healthy' &&
                        await identify(fakeWindow('Healthy Note', 0, 0), false) === 'info-healthy',
                    'An unreadable note file stopped a readable note in the same folder from being matched');
                    expect(await identify(fakeWindow('', 0, 0), false) === null,
                        'A note whose content cannot be read was taken for an empty note');
                    removeNoteFiles(lockedDir('content'), 'healthy');
                } else {
                    console.log('RUNTIME-ACCEPTANCE skipped the unreadable note file checks: the files stay readable here');
                }
                setLockedMode(0o600);
                for (const kind of lockedKinds) {
                    extension._configDir = lockedDir(kind);
                    expect(await identify(nativeAt(40, 60), true) === 'info-shared',
                        `A note folder whose ${kind} file could not be read was remembered after it became readable`);
                }
                extension._configDir = realConfigDir;

                for (const sandboxedAppId of [null, 'xnote_xnote']) {
                    fresh();
                    for (const exactOnly of [true, false]) {
                        for (let i = 0; i < 5; i++) {
                            await identify(fakeWindow('Shared Note', 700 + i, 500, sandboxedAppId), true, exactOnly);
                            await identify(fakeWindow('Missing Note', 700 + i, 500, sandboxedAppId), true, exactOnly);
                        }
                    }
                    const own = sandboxedAppId ? snapDir('xnote') : config;
                    const other = sandboxedAppId ? config : snapDir('xnote');
                    expect((reads.get(own) ?? 0) <= 2 && !reads.has(other),
                        `Twenty lookups for open ${sandboxedAppId ? 'Snap' : 'unlabelled'} notes read their folder ${reads.get(own) ?? 0} times and the other ${reads.get(other) ?? 0}`);
                }
                fresh();
                await identify(fakeWindow('Missing Note', 0, 0), true);
                const before = reads.get(config) ?? 0;
                await identify(fakeWindow('Missing Note', 0, 0), false);
                expect((reads.get(config) ?? 0) > before,
                    'A newly opened note missing from the cached native folder did not re-read it');
            } finally {
                extension._configDir = realConfigDir;
                delete extension._readPads;
                GLib.unlink(unreadableConfigDir);
                setLockedMode(0o600);
                for (const kind of lockedKinds)
                    removeNoteFiles(lockedDir(kind), 'shared');
                removeNoteFiles(config, 'shared');
                removeNoteFiles(snapData, 'shared');
                removeNoteFiles(snapData, 'only');
                delete extension._store['info-shared'];
                delete extension._store['xnote/info-shared'];
                extension._saveStore();
                extension._padCaches.clear();
            }

            noteFiles(config, 'twin-a', 'Twin Note');
            noteFiles(config, 'twin-b', 'Twin Note');
            const twinClient = client.replace("title:'Runtime Note'", "title:'Twin Note'");
            const twinWindow = id => [...extension._tracked].find(([, entry]) => entry.padId === id)?.[0];
            const twinProcs = [launcher.spawnv(['gjs', '-c', twinClient])];
            try {
                const first = await until(() => twinWindow('info-twin-a'), 'the first twin note to take the first note of its title');
                twinProcs.push(launcher.spawnv(['gjs', '-c', twinClient]));
                const second = await until(() => twinWindow('info-twin-b'), 'the second twin note to take the second note of its title');
                await until(() => extension._tracked.get(first)?.settled && extension._tracked.get(second)?.settled,
                    'both twin notes to finish initial placement');
                first.move_frame(true, 40, 60);
                second.move_frame(true, 500, 320);
                await until(() => geometry('info-twin-a')?.x === 40 && geometry('info-twin-a')?.y === 60 &&
                    geometry('info-twin-b')?.x === 500 && geometry('info-twin-b')?.y === 320,
                'both twin note positions to reach disk');
                for (const displacedFirst of [true, false]) {
                    extension.disable();
                    try {
                        second.move_frame(true, 620, 380);
                        (displacedFirst ? first : second).raise();
                        await until(() => {
                            const stack = global.get_window_actors().map(actor => actor.meta_window);
                            return (stack.indexOf(second) < stack.indexOf(first)) === displacedFirst && at(second, 620, 380);
                        }, 'the displaced twin note and the stacking order for the unlock');
                    } finally {
                        extension.enable();
                    }
                    await until(() => extension._tracked.get(first) && extension._tracked.get(second),
                        'both twin notes to be adopted again');
                    const when = displacedFirst ? 'first' : 'second';
                    expect(extension._tracked.get(first).padId === 'info-twin-a' &&
                        extension._tracked.get(second).padId === 'info-twin-b',
                    `Two same-titled notes swapped records at unlock when the displaced one was adopted ${when}`);
                    await until(() => at(second, 500, 320), 'the displaced twin note to return to its saved place');
                    expect(at(first, 40, 60), `The twin note in place was moved at unlock (displaced one adopted ${when})`);
                }
            } finally {
                for (const proc of twinProcs)
                    await stop(proc);
                await until(() => ![...extension._tracked.values()].some(entry => entry.padId.startsWith('info-twin-')),
                    'the twin notes to release tracking');
                removeNoteFiles(config, 'twin-a');
                removeNoteFiles(config, 'twin-b');
                delete extension._store['info-twin-a'];
                delete extension._store['info-twin-b'];
                extension._saveStore();
            }
        }
        console.log(`RUNTIME-ACCEPTANCE placement: ${phase} saved ${JSON.stringify(saved)}`);
    } finally {
        process.force_exit();
        await new Promise(resolve => process.wait_async(null, (source, result) => {
            source.wait_finish(result);
            resolve();
        }));
        await until(() => extension._tracked.size === 0, 'the actual client to unmap and release tracking');
    }
}

export async function disabled({expect}) {
    expect(instance._tracked === null && instance._laterIds === null &&
        instance._timeoutIds === null && instance._ioCancellable === null &&
        instance._grabOpEndId === null,
    'Disabling retained window handlers, timeouts, or compositor callbacks');
}
