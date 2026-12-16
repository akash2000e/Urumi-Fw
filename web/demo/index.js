import { MachineState, MachineContext, Selection, NO_LAYER, names } from 'urumi-host/packets';
import { loadConfig, encodeConfig, saveConfig } from 'urumi-host/config';
import { loadSvg, buildJob } from 'urumi-host/toolpath';
import {
    Link, JobSource, CommandError, ConfigTransferError,
} from 'urumi-host/link';
import { WebSerialTransport } from 'urumi-host/transport/webserial';

const BAUD_RATE = 115200;

const connectBtn    = document.getElementById('connect');
const disconnectBtn = document.getElementById('disconnect');
const cmdIn         = document.getElementById('cmd');
const desyncsOut    = document.getElementById('desyncs');
const textLog       = document.getElementById('text-log');
const binLog        = document.getElementById('bin-log');
const statusGetBtn  = document.getElementById('status-get');
const statusPollBox = document.getElementById('status-poll');
const statusAtOut   = document.getElementById('status-at');
const statusErrOut  = document.getElementById('status-err');
const statusTable   = document.getElementById('status-table');
const jogKeysBox    = document.getElementById('jog-keys');
const jogSpeedIn    = document.getElementById('jog-speed');
const jogDirOut     = document.getElementById('jog-dir');
const selectBtnsDiv = document.getElementById('select-btns');
const selectedOut   = document.getElementById('selected');
const cfgFileIn     = document.getElementById('cfg-file');
const cfgPushBtn    = document.getElementById('cfg-push');
const cfgPullBtn    = document.getElementById('cfg-pull');
const cfgSaveBtn    = document.getElementById('cfg-save');
const cfgInfoOut    = document.getElementById('cfg-info');
const gotoBtns      = document.querySelectorAll('button.goto, button.goto-row');
const stopBtn       = document.getElementById('stop');
const wzeroBtns     = document.querySelectorAll('button.wzero');
const wclearBtns    = document.querySelectorAll('button.wclear');
const textCmdBtns   = document.querySelectorAll('button.text-cmd');
const homeHeadSel   = document.getElementById('home-head');
const mountHeadSel  = document.getElementById('mount-head');
const mountToolSel  = document.getElementById('mount-tool');
const svgFileIn     = document.getElementById('svg-file');
const layersDiv     = document.getElementById('layers');
const layersAllBtn  = document.getElementById('layers-all');
const layersNoneBtn = document.getElementById('layers-none');
const svgWarnOut    = document.getElementById('svg-warnings');
const previewCv     = document.getElementById('preview');
const jobFeedIn     = document.getElementById('job-feed');
const jobPIn        = document.getElementById('job-p');
const jobTIn        = document.getElementById('job-t');
const jobHeadSel    = document.getElementById('job-head');
const jobRunBtn     = document.getElementById('job-run');
const jobManualBox  = document.getElementById('job-manual');
const jobStartBtn   = document.getElementById('job-start');
const jobPauseBtn   = document.getElementById('job-pause');
const jobResumeBtn  = document.getElementById('job-resume');
const jobCancelBtn  = document.getElementById('job-cancel');
const jobAbortBtn   = document.getElementById('job-abort');
const jobSessionOut = document.getElementById('job-session');
const jobLayerOut   = document.getElementById('job-layer');
const jobInfoOut    = document.getElementById('job-info');

/** The Link, once connected — null otherwise. */
let link = null;

// ── log ───────────────────────────────────────────────────────────────────────

/** Local wall-clock time, HH:MM:SS.mmm. */
function now() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Append a line; returns its text node, so a caller can rewrite it in place. */
function log(pre, line) {
    const node = document.createTextNode(`${now()} ${line}\n`);
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 2;
    pre.append(node);
    if (atBottom) pre.scrollTop = pre.scrollHeight;
    return node;
}

const textOut = (line) => log(textLog, line);
const binOut  = (line) => log(binLog, line);

for (const [pre, name] of [[textLog, 'text'], [binLog, 'bin']]) {
    document.getElementById(`${name}-clear`).addEventListener('click', () => { pre.textContent = ''; });
    document.getElementById(`${name}-copy`).addEventListener('click', () => navigator.clipboard.writeText(pre.textContent));
}

// ── connection ────────────────────────────────────────────────────────────────

function setConnected(on) {
    connectBtn.disabled = on;
    disconnectBtn.disabled = !on;
    cmdIn.disabled = !on;
    statusGetBtn.disabled = !on;
    statusPollBox.disabled = !on;
    jogKeysBox.disabled = !on;
    for (const b of [...selectBtnsDiv.children, ...gotoBtns, ...wzeroBtns, ...wclearBtns, ...textCmdBtns, stopBtn]) b.disabled = !on;
    cfgPullBtn.disabled = !on;
    cfgPushBtn.disabled = !on || !pushBlob;
    setJobButtons();
    setMeshButtons();
    unalarmBtn.disabled = !on;
    if (on) cmdIn.focus();
    else {
        statusPollBox.checked = jogKeysBox.checked = false;
        // The old link's listener is dead: drop it, so poll() starts afresh on the next link.
        offStatus?.();
        offStatus = null;
    }
}

// requestPort() must run inside a click handler.
connectBtn.addEventListener('click', async () => {
    connectBtn.disabled = true;
    try {
        link = new Link(await WebSerialTransport.request(BAUD_RATE));
        textOut(`connected @ ${BAUD_RATE}`);
        setConnected(true);
        statusPollBox.checked = true;
        poll();
        await pullConfig();
    } catch (e) {
        textOut(`connect failed: ${e.message}`);
        connectBtn.disabled = false;
    }
});

disconnectBtn.addEventListener('click', async () => {
    jogStop();
    const l = link;
    link = null;
    setConnected(false);
    await l?.close();
    textOut('disconnected');
});

// ── console ───────────────────────────────────────────────────────────────────
// The console sends lines as typed, through Commands.send(): one reply each.
// `stop` goes out as Link.estop(), never behind a pending command, and shows no
// reply. The buttons call the methods, logged the same way through act().

/** Sent lines, oldest first; kept for the page's lifetime only. */
const history = [];
/** Index into history while stepping with ↑/↓; history.length = the draft. */
let histPos = 0;
let draft = '';

/** Send one line; returns the reply, "" on a timeout or no reply. */
async function submit(line) {
    if (!link || link.closed) {
        textOut('link closed');
        return '';
    }
    textOut(`→ ${line}`);
    const reply = await link.commands().send(line);
    textOut(line === 'stop' ? '← (no reply)' : reply ? `← ${reply}` : '← (timeout)');
    desyncsOut.textContent = link.stats().textDesyncs;
    if (line.startsWith('place ')) placeRefusal = reply === 'ok' ? '' : `${line}: ${reply || 'no reply'}`;
    return reply;
}

/**
 * Run one Commands method for a button, logged as the console logs a line.
 * True on ok; a refusal is logged, and remembered for the placement hint.
 */
async function act(label, fn) {
    if (!link || link.closed) {
        textOut('link closed');
        return false;
    }
    textOut(`→ ${label}`);
    try {
        const v = await fn(link.commands());
        textOut(v === undefined ? '← ok' : `← ok ${v}`);
        if (label.startsWith('place ')) placeRefusal = '';
        return true;
    } catch (e) {
        if (!(e instanceof CommandError)) throw e;
        textOut(`← ${e.reply || e.reason}`);
        if (label.startsWith('place ')) placeRefusal = `${label}: ${e.reason}`;
        return false;
    } finally {
        desyncsOut.textContent = link.stats().textDesyncs;
    }
}

cmdIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        const line = cmdIn.value.trim();
        if (!line) return;
        // The controller reads one command per line: several pasted together
        // reach it as one with stray arguments (`err bad_node`, `err usage`).
        if (line.split(/\s+/).filter((w) => COMMAND_WORDS.has(w)).length > 1) {
            textOut(`not sent: send one command per line (${line})`);
            return;
        }
        if (history.at(-1) !== line) history.push(line);
        histPos = history.length;
        cmdIn.value = '';
        submit(line);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        if (histPos === history.length) draft = cmdIn.value;
        histPos = Math.max(0, Math.min(history.length, histPos + (e.key === 'ArrowUp' ? -1 : 1)));
        cmdIn.value = histPos === history.length ? draft : history[histPos];
    }
});

stopBtn.addEventListener('click', () => submit('stop'));

/** Command words that never appear as another command's argument. */
const COMMAND_WORDS = new Set([
    'bus_include', 'bus_exclude', 'unalarm', 'unstop', 'home', 'goto', 'jog', 'select', 'get',
    'pingnode', 'nodestat', 'busstat', 'bltouch', 'probe_map', 'probe_end', 'leg', 'mount',
    'unmount', 'wzero', 'wclear', 'wset', 'axes_map', 'slot_map', 'setorigin', 'mesh',
]);

// ── unalarm all ───────────────────────────────────────────────────────────────
// After a power cycle the nodes wait in their bootloaders while the controller
// may still count them as running, so a plain `unalarm` can answer `unmapped`.
// Excluding and re-including each node restarts its application; `unalarm`
// then clears the fault. Nothing moves. Stops at the first reply that isn't ok.

const unalarmBtn   = document.getElementById('unalarm-all');
const unalarmNodes = document.getElementById('unalarm-nodes');
const unalarmOut   = document.getElementById('unalarm-out');

unalarmBtn.addEventListener('click', async () => {
    const ids = unalarmNodes.value.split(/[\s,]+/).filter(Boolean).map(Number);
    if (ids.length === 0 || ids.some((n) => !Number.isInteger(n) || n < 1 || n > 15)) {
        unalarmOut.textContent = 'nodes: ids 1–15, separated by spaces';
        return;
    }
    unalarmBtn.disabled = true;
    unalarmOut.textContent = 'running…';
    const lines = [...ids.flatMap((n) => [`bus_exclude ${n}`, `bus_include ${n}`]), 'unalarm'];
    try {
        for (const line of lines) {
            const reply = await submit(line);
            if (!reply.startsWith('ok')) {
                unalarmOut.textContent = `stopped at "${line}": ${reply || 'no reply'}`;
                return;
            }
        }
        const st = await submit('get status');
        unalarmOut.textContent = /^state=0\b/.test(st) && / down= /.test(st) ? 'done: IDLE, no node down' : `done, but: ${st}`;
    } finally {
        unalarmBtn.disabled = !link;
    }
});

// ── status ────────────────────────────────────────────────────────────────────
// Get status logs to the binary log; the poll only updates the table. During a
// job the table follows watchJob() instead, which also redraws the job line.

const hex = (n, w) => `0x${n.toString(16).padStart(w, '0')}`;

function statusRows(st) {
    return [
        ['state', st.stateName],
        ['context', names.context(st.context)],
        ['reason', st.reasonName || '-'],
        ['faults', `${hex(st.faults, 4)} ${st.faultNames}`],
        ['nodeEnabled', hex(st.nodeEnabled, 3)],
        ['nodeHomed', hex(st.nodeHomed, 3)],
        ['selection', names.selection(st.selection)],
        ['tools', st.tools?.join(', ') ?? '-'],
        ['wpos', st.wpos.map((v) => (Number.isNaN(v) ? '-' : v.toFixed(3))).join(', ')],
        ['bufCount', st.bufCount],
        ['layer/record', st.layer === NO_LAYER ? '-' : `${st.layer}/${st.record}`],
        ['flags', ['busy', 'placed', 'hostLost'].filter((k) => st[k]).join(' ') || '-'],
    ];
}

function showStatus(st) {
    statusAtOut.textContent = now();
    selectedOut.textContent = names.selection(st.selection);
    statusTable.replaceChildren(...statusRows(st).map(([k, v]) => {
        const tr = document.createElement('tr');
        for (const text of [k, v]) {
            const td = document.createElement('td');
            td.textContent = text;
            tr.append(td);
        }
        return tr;
    }));
}

/** The shown status as text, one key and value per line, as of its last sample. */
document.getElementById('status-copy').addEventListener('click', () => {
    const rows = [...statusTable.rows].map((tr) => [...tr.cells].map((td) => td.textContent).join('\t'));
    const err = statusErrOut.textContent ? ` ${statusErrOut.textContent}` : '';
    navigator.clipboard.writeText([`last\t${statusAtOut.textContent}${err}`, ...rows].join('\n'));
});

statusGetBtn.addEventListener('click', async () => {
    binOut('→ STATUS_REQ');
    try {
        const st = await link.freshStatus();
        showStatus(st);
        binOut(`← STATUS_RSP ${st.stateName} faults=${st.faultNames}`);
    } catch (e) {
        binOut(`← ${e.message}`);
    }
});

/** Stops the live status view; null while it is off. The link polls on its own. */
let offStatus = null;

function poll() {
    if (offStatus || !link) return;
    offStatus = link.onStatus((st) => {
        if (!statusPollBox.checked || session) {
            offStatus?.();
            offStatus = null;
            return;
        }
        showStatus(st);
        statusErrOut.textContent = '';
        setJobButtons();
    });
}

statusPollBox.addEventListener('change', () => { if (statusPollBox.checked) poll(); });

// ── jog ───────────────────────────────────────────────────────────────────────
// While the box is ticked, held keys run a continuous jog (Link.cjog), which
// repeats its packet inside the Pico's deadman. Releasing every key, unticking,
// losing focus or disconnecting stops it. A jog moves one axis set (XY, Z or
// A), so the set of the last key pressed wins; a new direction turns the jog.

// [x, y, z, a] direction per key.
const JOG_KEYS = {
    w: [0, 1, 0, 0], s: [0, -1, 0, 0], a: [-1, 0, 0, 0], d: [1, 0, 0, 0],
    r: [0, 0, 1, 0], f: [0, 0, -1, 0], q: [0, 0, 0, -1], e: [0, 0, 0, 1],
};

const setOf = (k) => JOG_KEYS[k][2] ? 'z' : JOG_KEYS[k][3] ? 'a' : 'xy';
const held = new Set();
let jogSet = 'xy';
/** The running jog, or null. */
let jog = null;
/** The last direction sent, so a key repeat sends nothing. */
let jogLogged = '';

function jogDir() {
    const d = [0, 0, 0, 0];
    for (const k of held) {
        if (setOf(k) !== jogSet) continue;
        for (let i = 0; i < 4; i++) d[i] += JOG_KEYS[k][i];
    }
    return d.map(Math.sign);
}

function logReply(r) {
    binOut(r.ok ? '← JOG_ACK' : r.reason == null ? '← (no jog reply)' : `← JOG_NACK ${names.nack(r.reason)}`);
}

async function jogSend() {
    const [x, y, z, a] = jogDir();
    const speed = Number(jogSpeedIn.value) || 1;
    const moving = x || y || z || a;
    jogDirOut.textContent = moving ? `jogging x ${x} y ${y} z ${z} a ${a}` : '';
    if (!link) return;
    if (!moving) return jogStop();
    const dir = `${x} ${y} ${z} ${a} ×${speed}`;
    if (dir === jogLogged && jog?.running) return;
    binOut(`→ CJOG ${dir}`);
    jogLogged = dir;
    try {
        if (jog?.running) {
            logReply(await jog.turn({ x, y, z, a }));
        } else {
            jog = link.cjog({ x, y, z, a }, { speed });
            logReply(await jog.started);
        }
    } catch (e) {
        binOut(`cjog: ${e.message}`);
    }
}

function jogStop() {
    held.clear();
    jogDirOut.textContent = '';
    if (!jog) return;
    jog.stop();
    jog = null;
    binOut('→ CJOG_STOP');
    jogLogged = '';
}

const typing = (t) => t instanceof HTMLInputElement && t.type !== 'checkbox' && t.type !== 'radio';

document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (!jogKeysBox.checked || !(k in JOG_KEYS) || typing(e.target)) return;
    e.preventDefault();
    if (e.repeat || held.has(k)) return;
    held.add(k);
    jogSet = setOf(k);
    jogSend();
});

document.addEventListener('keyup', (e) => {
    const k = e.key.toLowerCase();
    if (!held.delete(k)) return;
    if (held.size === 0) return jogStop();
    // Releasing the last key of the set falls back to a set still held.
    if (![...held].some((h) => setOf(h) === jogSet)) jogSet = setOf([...held].at(-1));
    jogSend();
});

jogKeysBox.addEventListener('change', () => { if (!jogKeysBox.checked) jogStop(); });
window.addEventListener('blur', jogStop);

// ── select ────────────────────────────────────────────────────────────────────
// `select` is a text command, so it goes through the console and its log. The
// shown selection follows an `ok` and every status sample.

/** One button per configured head, then anchor; anchor alone with no config. */
function buildSelectButtons(headCount) {
    const values = [...Array(headCount).keys()].map(String).concat('anchor');
    selectBtnsDiv.replaceChildren(...values.map((v) => {
        const b = document.createElement('button');
        b.className = 'select';
        b.value = b.textContent = v;
        b.disabled = !link;
        b.addEventListener('click', async () => {
            if (await act(`select ${v}`, (c) => c.select(v === 'anchor' ? 'anchor' : Number(v)))) {
                selectedOut.textContent = v === 'anchor' ? names.selection(Selection.ANCHOR) : v;
            }
        });
        return b;
    }));
    for (const sel of [jobHeadSel, homeHeadSel, mountHeadSel]) {
        sel.replaceChildren(...[...Array(headCount).keys()].map((h) => new Option(String(h), String(h))));
    }
}

buildSelectButtons(0);

// ── config ────────────────────────────────────────────────────────────────────
// A picked .json/.jsonc is loaded (parsed and validated) and encoded on pick;
// push sends that blob. A pull on connect and after each push sets the select
// buttons from the stored config's heads.

/** The picked file's encoded config, for its size — null until a file loads cleanly. */
let pushBlob = null;
/** The picked file's config — null until a file loads cleanly. */
let pushConfig = null;
/** The last pulled config, decoded — null when none is stored or pulled. */
let pulledConfig = null;

const kB = (n) => `${(n / 1024).toFixed(1)} kB`;

function cfgError(e) {
    return e instanceof ConfigTransferError && e.reason != null ? `CFG_NACK ${names.cfgNack(e.reason)}` : e.message;
}

cfgFileIn.addEventListener('change', async () => {
    pushBlob = null;
    cfgPushBtn.disabled = true;
    const file = cfgFileIn.files[0];
    if (!file) return;
    const loaded = loadConfig(await file.text());
    if (!loaded.ok) {
        cfgInfoOut.textContent = `${file.name}: rejected`;
        for (const err of loaded.errors) binOut(`config error: ${err}`);
        return;
    }
    for (const w of loaded.warnings) binOut(`config warning: ${w}`);
    pushBlob = encodeConfig(loaded.config);
    pushConfig = loaded.config;
    cfgInfoOut.textContent = `${file.name}: ${kB(pushBlob.length)}, ${loaded.config.machine.heads.length} head(s)`;
    cfgPushBtn.disabled = !link;
});

cfgPushBtn.addEventListener('click', async () => {
    binOut(`→ CFG_SET ${kB(pushBlob.length)}`);
    try {
        const r = await link.pushConfig(pushConfig);
        binOut(`← CFG_ACK crc=${hex(r.crc32 >>> 0, 8)}`);
    } catch (e) {
        binOut(`← ${cfgError(e)}`);
        return;
    }
    await pullConfig();
});

/** Pull the stored config and set the select buttons from it. */
async function pullConfig() {
    binOut('→ CFG_GET');
    try {
        pulledConfig = await link.pullConfig();
        binOut(pulledConfig ? `← CFG_DATA ${pulledConfig.machine.heads.length} head(s)` : '← CFG_DATA (none stored)');
    } catch (e) {
        pulledConfig = null;
        binOut(`← ${cfgError(e)}`);
    }
    cfgSaveBtn.disabled = !pulledConfig;
    buildSelectButtons(pulledConfig?.machine.heads.length ?? 0);
    mountToolSel.replaceChildren(...Object.entries(pulledConfig?.toolProfiles ?? {})
        .map(([name, t]) => new Option(name, String(t.id))));
    loadLayers();
    if (meshIn.xmin.value === '') meshBoundsFromConfig();
    setMeshButtons();
}

cfgPullBtn.addEventListener('click', pullConfig);

cfgSaveBtn.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([saveConfig(pulledConfig)], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'config.json' });
    a.click();
    URL.revokeObjectURL(url);
});

// ── goto ──────────────────────────────────────────────────────────────────────
// cmd.goto() with a target from the button; the jog speed is the scale. A
// button's value is the target as words (`park`, `m xy min max`, `w a 0`); a
// row's go button reads the inputs beside it, where an xy value may be min or
// max, that end of the soft range. Material top is work Z t, from the Job
// panel: work Z 0 is the bed.

const XY_VALUE = /^(min|max|[-+]?(\d+\.?\d*|\.\d+))$/;
const xyValue = (v) => (v === 'min' || v === 'max' ? v : Number(v));

/** `park`, or `<frame> xy <x> <y>`, or `<frame> z|a <v>`, as a GotoTarget. */
function gotoFromWords(words) {
    const [frame, axis, a, b] = words;
    if (axis === undefined) return { name: frame };
    return axis === 'xy' ? { frame, x: xyValue(a), y: xyValue(b) } : { frame, [axis]: Number(a) };
}

function gotoTarget(b) {
    if (b.classList.contains('goto-row')) {
        const vals = [...b.parentElement.querySelectorAll('input')].map((i) => i.value.trim());
        if (vals.includes('')) { textOut(`goto ${b.value}: value needed`); return null; }
        if (b.value.endsWith('xy') && !vals.every((v) => XY_VALUE.test(v))) {
            textOut(`goto ${b.value}: number, min or max`);
            return null;
        }
        return gotoFromWords([...b.value.split(' '), ...vals]);
    }
    if (b.value !== 'top') return gotoFromWords(b.value.split(' '));
    const t = Number(jobTIn.value);
    if (!(t > 0)) { textOut('material top: set t first'); return null; }
    return { frame: 'w', z: t };
}

for (const b of gotoBtns) {
    b.addEventListener('click', () => {
        const to = gotoTarget(b);
        if (!to) return;
        const speed = Number(jogSpeedIn.value) || 1;
        if (!('noscale' in b.dataset) && speed !== 1) to.scale = speed;
        act(`goto ${b.value === 'top' ? 'material top' : b.value}`, (c) => c.goto(to));
    });
}

for (const b of wzeroBtns) {
    const axes = b.value.split(' ').map((a) => (a === 'z_switch' ? 'zSwitch' : a));
    b.addEventListener('click', () => act(`wzero ${b.value}`, (c) => c.wzero(axes)));
}

for (const b of wclearBtns) {
    const axes = b.value ? b.value.split(' ') : [];
    b.addEventListener('click', () => act(`wclear ${b.value}`.trim(), (c) => c.wclear(axes)));
}

// ── home, tool and place ──────────────────────────────────────────────────────
// A button's value names the command and its form; its data-head / data-tool
// name the pickers its arguments come from.

/** The Commands call for a text-cmd button's value and picker arguments. */
function textCmd(value, args) {
    const [verb, form, x, y] = value.split(' ');
    const n = args.map(Number);
    switch (verb) {
        case 'home':
            if (form === 'xy') return (c) => c.home({ form: 'xy' });
            if (form === 'head') return (c) => c.home({ head: n[0] });
            return (c) => c.home();
        case 'mount': return (c) => c.mount(n[0], n[1]);
        case 'unmount': return (c) => c.unmount(n[0]);
        case 'place':
            if (form === 'go') return (c) => c.place('go', { x: x.slice(1), y: y.slice(1) });
            return (c) => c.place(form);
    }
    throw new Error(`no command for ${value}`);
}

for (const b of textCmdBtns) {
    b.addEventListener('click', () => {
        const args = [b.dataset.head, b.dataset.tool].filter(Boolean).map((id) => document.getElementById(id).value);
        if (args.includes('')) return textOut(`${b.value}: pull a config first`);
        act([b.value, ...args].join(' '), textCmd(b.value, args));
    });
}

// ── job ───────────────────────────────────────────────────────────────────────
// The picked SVG is split into tool layers against the pulled config's tools,
// again after each pull. The ticked layers run top to bottom as one job. Each
// layer's settings live on its row, by name, until a new SVG is picked; order,
// ticks and settings lock while a session runs.
//
// Start session sends preflight and holds for placement; the first Execute
// sends `place ok`. A finished job stays in JOB, dry, until Cancel or Abort.
//
// Pause, Cancel and Abort act on whatever job the machine has: through the
// session while one runs, so it expects the hold or the end, else directly.
// Resume and Execute need the session, which holds the packets.

/** The picked SVG's text — null until one is picked. */
let svgText = null;
/** The picked SVG's layers, by key; empty without an SVG or a config. */
let svgLayers = new Map();
/** Every layer seen in the picked SVG, in run order: { key, on, feed, p, head }. */
let rows = [];
/** The selected row's key — null with none. */
let selectedKey = null;
/** The running job session and its source — null outside a job. */
let session = null;
let source = null;
/** The running job's layers, by layer number: { key, total }. */
let jobLayers = [];
/** The last place command's refusal; whether `place set` stands is the status's `placed`. */
let placeRefusal = '';

const visibleRows = () => rows.filter((r) => svgLayers.has(r.key));
const selectedRow = () => rows.find((r) => r.key === selectedKey && svgLayers.has(r.key)) ?? null;

const runnable = (r) => svgLayers.get(r.key).problem === '';
const jobRows = () => visibleRows().filter((r) => r.on && runnable(r));

function loadLayers() {
    svgLayers = new Map();
    svgWarnOut.textContent = '';
    if (svgText && pulledConfig) {
        try {
            const loaded = loadSvg(svgText, pulledConfig);
            svgLayers = new Map(loaded.layers.map((l) => [l.key, l]));
            svgWarnOut.textContent = loaded.warnings.join('\n');
        } catch (e) {
            svgWarnOut.textContent = `svg: ${e.message}`;
        }
    } else if (svgText) {
        svgWarnOut.textContent = 'pull a config to list the layers';
    }
    for (const key of svgLayers.keys()) {
        if (!rows.some((r) => r.key === key)) rows.push({ key, on: true, feed: '0', p: '', head: '0' });
    }
    if (!selectedRow()) selectedKey = (visibleRows().find(runnable) ?? visibleRows()[0])?.key ?? null;
    renderLayers();
}

svgFileIn.addEventListener('change', async () => {
    const file = svgFileIn.files[0];
    svgText = file ? await file.text() : null;
    rows = [];
    selectedKey = null;
    loadLayers();
});

/** A row's settings as the list shows them: what an empty or 0 value falls back to. */
const settingsText = (r) =>
    ` · feed: ${Number(r.feed) ? r.feed : 'default'} | p: ${r.p === '' ? 't' : r.p} | head: ${r.head}`;

function renderLayers() {
    layersDiv.replaceChildren(...visibleRows().map((r) => {
        const { problem } = svgLayers.get(r.key);
        const div = document.createElement('div');
        div.setAttribute('role', 'option');
        div.setAttribute('aria-selected', String(r.key === selectedKey));
        div.classList.toggle('selected', r.key === selectedKey);
        div.classList.toggle('unavailable', problem !== '');
        const box = Object.assign(document.createElement('input'), {
            type: 'checkbox', tabIndex: -1, checked: r.on && !problem, disabled: !!problem || !!session,
        });
        // On click, not change: the row's click below re-renders, and a removed box fires no change.
        box.addEventListener('click', () => { r.on = box.checked; });
        const settings = Object.assign(document.createElement('span'), { className: 'settings', textContent: settingsText(r) });
        div.append(box, ` ${r.key || '(no tool)'}`, settings, problem ? ` — ${problem}` : '');
        div.addEventListener('click', () => { selectedKey = r.key; layersDiv.focus(); renderLayers(); });
        return div;
    }));
    layersDiv.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
    showLayerSettings();
    drawPreview();
    setJobButtons();
}

layersDiv.addEventListener('keydown', (e) => {
    const r = selectedRow();
    if (!r || session) return;
    if (e.key === ' ') {
        e.preventDefault();
        if (runnable(r)) r.on = !r.on;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const seen = visibleRows();
        const other = seen[seen.indexOf(r) + (e.key === 'ArrowUp' ? -1 : 1)];
        if (!other) return;
        const a = rows.indexOf(r), b = rows.indexOf(other);
        [rows[a], rows[b]] = [rows[b], rows[a]];
    } else {
        return;
    }
    renderLayers();
});

for (const [btn, on] of [[layersAllBtn, true], [layersNoneBtn, false]]) {
    btn.addEventListener('click', () => {
        for (const r of rows) r.on = on;
        renderLayers();
    });
}

function showLayerSettings() {
    const r = selectedRow();
    jobFeedIn.value = r?.feed ?? '0';
    jobPIn.value = r?.p ?? '';
    if (r) jobHeadSel.value = r.head;
}

for (const [input, field] of [[jobFeedIn, 'feed'], [jobPIn, 'p'], [jobHeadSel, 'head']]) {
    input.addEventListener(input === jobHeadSel ? 'change' : 'input', () => {
        const r = selectedRow();
        if (!r) return;
        r[field] = input.value;
        layersDiv.querySelector('.selected .settings').textContent = settingsText(r);
    });
}

/** Every layer in grey, the selected one in black, fitted to the canvas, Y up. */
function drawPreview() {
    const ctx = previewCv.getContext('2d');
    ctx.clearRect(0, 0, previewCv.width, previewCv.height);
    const all = [...svgLayers.values()].flatMap((l) => l.paths);
    const pts = all.flatMap((sp) => sp.curves.flatMap((c) => [c.p0, c.p1, c.p2, c.p3]));
    if (pts.length === 0) return;
    const minX = Math.min(...pts.map((p) => p.x)), maxX = Math.max(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y)), maxY = Math.max(...pts.map((p) => p.y));
    const pad = 8;
    const s = Math.min((previewCv.width - 2 * pad) / (maxX - minX || 1), (previewCv.height - 2 * pad) / (maxY - minY || 1));
    const tx = (p) => [pad + (p.x - minX) * s, previewCv.height - pad - (p.y - minY) * s];
    // The selected layer last, so grey never draws over it.
    const order = [...svgLayers].sort(([a], [b]) => (a === selectedKey) - (b === selectedKey));
    for (const [key, { paths }] of order) {
        ctx.strokeStyle = key === selectedKey ? '#000' : '#ccc';
        ctx.beginPath();
        for (const sp of paths) {
            ctx.moveTo(...tx(sp.curves[0].p0));
            for (const c of sp.curves) ctx.bezierCurveTo(...tx(c.p1), ...tx(c.p2), ...tx(c.p3));
            if (sp.closed) ctx.closePath();
        }
        ctx.stroke();
    }
}

function setJobButtons() {
    const on = !!link && !link.closed;
    const locked = !!session;
    jobStartBtn.disabled = !on || locked || jobRows().length === 0;
    for (const el of [layersAllBtn, layersNoneBtn]) el.disabled = locked || rows.length === 0;
    for (const el of [jobFeedIn, jobPIn, jobHeadSel]) el.disabled = locked || !selectedRow();
    for (const el of [jobTIn, svgFileIn]) el.disabled = locked;
    jobRunBtn.textContent = jobManualBox.checked ? 'Execute next' : 'Execute';
    jobRunBtn.disabled = !session || !(session.hold === 'place' || session.hold === 'release');
    for (const b of [jobPauseBtn, jobCancelBtn, jobAbortBtn]) b.disabled = !on;
    jobResumeBtn.disabled = !on || !session;
    // A job held on the machine with no session: Start session with the same
    // layers reattaches; Cancel or Abort closes it; Pause is refused.
    const st = link?.status;
    const orphan = on && !session && st?.context === MachineContext.JOB && st.hostLost === true;
    if (orphan) jobPauseBtn.disabled = true;
    if (!session) jobSessionOut.textContent = orphan ? 'none (a job is held on the machine: Start session with its layers reattaches, Cancel or Abort closes it)' : 'none';
}

/** The job's layers for JobSource and their names, or why it can't run. */
function jobFromRows() {
    const rs = jobRows();
    const job = buildJob(svgText, pulledConfig, {
        thickness: Number(jobTIn.value) || 0,
        layers: rs.map((r) => ({
            key: r.key,
            head: Number(r.head),
            feed: Number(r.feed) || 0,
            ...(r.p !== '' && { depth: Number(r.p) }),
        })),
    });
    if (!job.ok) return { error: job.errors.join('; ') };
    return { layers: job.layers, names: job.layers.map((l, i) => ({ key: rs[i].key, total: l.records.length })) };
}

function placeHint() {
    const step = link?.status?.placed ? 'placed, Execute to start' : 'jog the dot to the job\'s xmin ymin, then place set';
    return placeRefusal ? `${step} (${placeRefusal})` : step;
}

const HOLD_HINTS = {
    tool: 'mount and zero, then Resume',
    paused: 'Resume to go on',
    refused: 'header refused, Resume to retry',
    silent: 'no replies, resending',
    release: 'Execute next',
};
// The controller's refusal text says what to do; a tool hold is then resumed.
function holdHint(held) {
    if (held === 'place') return placeHint();
    const text = session?.holdText;
    if (!text) return HOLD_HINTS[held];
    return held === 'tool' ? `${text}, then Resume` : text;
}

/** The layer and record the machine is on; done once everything is acked and the ring is dry. */
function showJob() {
    if (!session) return;
    const s = session.stats();
    const st = link?.status;
    const inJob = st?.context === MachineContext.JOB;
    const layer = inJob && st.layer !== NO_LAYER ? jobLayers[st.layer] : null;
    const done = session.done;
    jobLayerOut.textContent = (layer ? `${layer.key} (${st.layer + 1} of ${jobLayers.length}), record ${done ? layer.total : Math.min(st.record, layer.total)}/${layer.total}` : 'none')
        + (session.hold ? ` — ${session.hold}: ${holdHint(session.hold)}` : '')
        + (done ? ' — done, closing' : '');
    jobInfoOut.textContent = `sent ${s.sent} acked ${s.acked} nacks ${s.nacks} retries ${s.retries}`;
}

/** Redraw the status and the job line on each of the session's samples; log each change of hold. */
async function watchJob() {
    let held = null;
    let heldText = '';
    while (session && link && !link.closed) {
        showStatus(await link.freshStatus().catch(() => link.status));
        showJob();
        setJobButtons();
        if (session && (session.hold !== held || session.holdText !== heldText)) {
            held = session.hold;
            heldText = session.holdText;
            binOut(held ? `held: ${held} — ${holdHint(held)}` : 'running');
        }
    }
}

jobStartBtn.addEventListener('click', async () => {
    jobStartBtn.disabled = true;
    const job = jobFromRows();
    if (job.error) {
        binOut(`job: ${job.error}`);
        return setJobButtons();
    }
    try {
        source = new JobSource(job.layers, { manual: jobManualBox.checked });
        session = link.session(source, { closeWhenDone: true });
    } catch (e) {
        session = source = null;
        binOut(`job: ${e.message}`);
        return setJobButtons();
    }
    jobLayers = job.names;
    placeRefusal = '';
    jobSessionOut.textContent = `${jobLayers.length} layer(s), t ${Number(jobTIn.value) || 0}`;
    binOut(`→ JOB_HDR ${jobLayers.map((l) => `${l.key}:${l.total}`).join(' ')}`);
    renderLayers();
    watchJob();
    let r;
    try {
        r = await session.run();
    } catch (e) {
        binOut(`job: ${e.message}, the job stays open on the machine`);
        session = source = null;
        jobSessionOut.textContent = 'none';
        jobLayerOut.textContent = 'none';
        return;
    }
    const ok = r.ok;
    showJob();
    const why = r.fatal?.by === 'host' ? r.fatal.why : r.fatal ? `${names.nack(r.fatal.nack)}${r.fatal.text ? ` ${r.fatal.text}` : ''}` : '';
    binOut(`job ${ok ? 'ended' : `failed: ${why}`}`
        + ` — sent ${r.sent} acked ${r.acked} nacks ${r.nacks} retries ${r.retries}`);
    session = source = null;
    jobSessionOut.textContent = 'none';
    jobLayerOut.textContent = 'none';
    renderLayers();
    if (!ok) await reportAfterFailure();
    if (statusPollBox.checked) poll();
});

/** A failed session leaves the machine as it was: say whether a job is still open there. */
async function reportAfterFailure() {
    try {
        const st = await link.freshStatus();
        showStatus(st);
        const open = st.context === MachineContext.JOB;
        const line = open
            ? `machine still in the job (${st.reasonName || st.stateName}${st.hostLost ? ', host lost' : ''}), Cancel or Abort closes it`
            : `machine ${st.stateName}, faults ${st.faultNames}`;
        binOut(line);
        jobInfoOut.textContent = line;
    } catch (e) {
        binOut(`status after the failure: ${e.message}`);
    }
}

jobManualBox.addEventListener('change', () => {
    if (source) source.manual = jobManualBox.checked;
    setJobButtons();
});

jobRunBtn.addEventListener('click', async () => {
    if (!session) return;
    jobRunBtn.disabled = true;
    if (session.hold === 'place' && !(await act('place ok', (c) => c.place('ok')))) return setJobButtons();
    source?.release();
    setJobButtons();
});

for (const [btn, name, method] of [[jobPauseBtn, 'pause', 'pause'], [jobCancelBtn, 'cancel', 'close']]) {
    btn.addEventListener('click', async () => {
        if (!session) return act(name, (c) => c[name]());
        textOut(`→ ${name}`);
        textOut(`← ${await session[method]()}`);
    });
}

jobAbortBtn.addEventListener('click', () => {
    if (session) session.abort();
    else link?.abort();
    binOut('→ ABORT');
});

// The firmware checks again, and a refusal brings the hold back (logged by
// watchJob). A tool hold is left from TOOL_WAIT or PAUSED, not while the change moves.
jobResumeBtn.addEventListener('click', async () => {
    if (!session) return;
    const held = session.hold;
    const st = link?.status;
    const moving = held && st && st.state !== MachineState.JOB ? `, ${st.stateName}` : '';
    const node = binOut(`resume: ${held ? 'restarting from the resume point' : 'not held'}`);
    const ok = await session.resume();
    node.data = node.data.replace(/\n$/, ` — ${ok ? 'accepted' : `not taken${session?.hold ? ` (${session.hold}${moving})` : ''}`}\n`);
});

// ── bed mesh ──────────────────────────────────────────────────────────────────
// Stepped BLTouch probing over a grid, as text commands. The bed-level node's
// stream replies are unreliable (it runs on its internal oscillator), so this
// does not use `probe_map` / `leg probe`: it jogs Z a step at a time and reads
// the latched trigger with `nodestat`, which the link retries. A never moves,
// so the probe's cable never winds: home with `home xy` first.
//
// Each point: stow, `goto m xy` (parks Z), drop to the last trigger + retract,
// reset + deploy, coarse pass, up 1 mm, reset + deploy, fine pass, stow,
// retract. The BLTouch latches its alarm after a trigger, hence the reset
// before every deploy. Any refusal, fault or unarmed probe stops the run; no
// motion is retried. Stop mesh ends it after the current step. The result is
// only downloaded, never sent to the controller.

const meshIn = Object.fromEntries(['nx', 'ny', 'xmin', 'xmax', 'ymin', 'ymax', 'inset', 'node', 'retract',
    'floor', 'coarse', 'coarse-speed', 'fine', 'fine-speed', 'offx', 'offy']
    .map((k) => [k, document.getElementById(`mesh-${k}`)]));
const meshBoundsBtn = document.getElementById('mesh-bounds');
const meshStartBtn  = document.getElementById('mesh-start');
const meshStopBtn   = document.getElementById('mesh-stop');
const meshStateOut  = document.getElementById('mesh-state');
const meshSummary   = document.getElementById('mesh-summary');
const meshCsvBtn    = document.getElementById('mesh-csv');
const meshJsonBtn   = document.getElementById('mesh-json');
const meshTable     = document.getElementById('mesh-table');
const meshLog       = document.getElementById('mesh-log');

const meshOut = (line) => log(meshLog, line);

/** The last run: its grid and the trigger Z per point (NaN until probed) — null before any. */
let mesh = null;
let meshRunning = false;
let meshStopAsked = false;

class MeshStop extends Error {}

function setMeshButtons() {
    const on = !!link && !link.closed;
    meshStartBtn.disabled = !on || meshRunning;
    meshStopBtn.disabled = !meshRunning;
    meshBoundsBtn.disabled = !pulledConfig?.machine.workArea;
    for (const el of Object.values(meshIn)) el.disabled = meshRunning;
    const done = !!mesh && mesh.z.some((row) => row.some((z) => !Number.isNaN(z)));
    meshCsvBtn.disabled = meshJsonBtn.disabled = !done;
}

/** Bounds from the pulled config's work area, inset. */
function meshBoundsFromConfig() {
    const wa = pulledConfig?.machine.workArea;
    if (!wa) return;
    const inset = Number(meshIn.inset.value) || 0;
    const r = (v) => String(Math.round(v * 10) / 10);
    meshIn.xmin.value = r(wa.xMin + inset);
    meshIn.xmax.value = r(wa.xMax - inset);
    meshIn.ymin.value = r(wa.yMin + inset);
    meshIn.ymax.value = r(wa.yMax - inset);
}

meshBoundsBtn.addEventListener('click', meshBoundsFromConfig);

/** One line to the controller, logged to the mesh log; the reply, "" on a timeout. */
async function meshSend(line, quiet = false) {
    if (!link || link.closed) throw new MeshStop('link closed');
    const reply = await link.commands().send(line);
    if (!quiet) meshOut(`→ ${line}  ← ${reply || '(timeout)'}`);
    return reply;
}

/** A line that must answer `ok …` (or `node <id> ok`). */
async function meshOk(line) {
    let reply = await meshSend(line);
    // A probe command moves no axis, so a lost one is resent; motion never is.
    for (let i = 0; i < 3 && line.startsWith('bltouch') && /\btimeout\b|^$/.test(reply); i++) {
        reply = await meshSend(line);
    }
    if (!/^(ok\b|node \d+ ok\b)/.test(reply)) throw new MeshStop(`${line}: ${reply || 'no reply'}`);
    return reply;
}

/** `get state busy mpos homed` as an object; throws on a fault state. */
async function meshStatus() {
    const reply = await meshSend('get state busy mpos homed', true);
    const kv = Object.fromEntries(reply.split(/\s+/).map((w) => w.split('=')));
    const state = Number(kv.state);
    if (!(state === 0 || state === 7 || state === 8)) throw new MeshStop(`state ${kv.state ?? '?'}: ${reply || 'no reply'}`);
    const mpos = (kv.mpos ?? '').split(',').map(Number);
    return { state, busy: kv.busy === '1', z: mpos[2], homed: parseInt(kv.homed ?? '0', 16) };
}

/** Wait until nothing runs; the machine Z. */
async function meshIdle(timeoutMs = 180000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
        const st = await meshStatus();
        if (st.state === 0 && !st.busy) return st.z;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new MeshStop('timed out waiting for the move');
}

/** The probe node's nodestat, retried on a timeout (reads only). */
async function meshProbe(node) {
    let reply = '';
    for (let i = 0; i < 4; i++) {
        reply = await meshSend(`nodestat ${node}`, true);
        if (reply.includes('bltouch')) return { trig: / trig 1\b/.test(reply), armed: / armed 1\b/.test(reply), reply };
    }
    throw new MeshStop(`nodestat ${node}: ${reply || 'no reply'}`);
}

/** Reset the BLTouch's latched alarm, deploy, and require armed and untriggered. */
async function meshArm(node) {
    await meshOk(`bltouch ${node} reset`);
    await new Promise((r) => setTimeout(r, 1000));
    await meshOk(`bltouch ${node} deploy`);
    await new Promise((r) => setTimeout(r, 1200));
    const p = await meshProbe(node);
    if (p.trig || !p.armed) throw new MeshStop(`probe not ready: ${p.reply}`);
}

/** Step Z down until the probe triggers; the Z it triggered at. */
async function meshDescend(node, step, speed, maxMm, floor) {
    for (let moved = 0; moved < maxMm - 1e-9; moved += step) {
        if (meshStopAsked) throw new MeshStop('stopped');
        const st = await meshStatus();
        if (st.z - step < floor - 1e-6) throw new MeshStop(`floor ${floor} reached at Z ${st.z.toFixed(3)}`);
        await meshOk(`jog z -${step} ${speed}`);
        const z = await meshIdle(30000);
        const p = await meshProbe(node);
        if (p.trig) return z;
        if (!p.armed) throw new MeshStop(`probe disarmed: ${p.reply}`);
    }
    throw new MeshStop(`no trigger within ${maxMm} mm`);
}

/** The run's numbers from the inputs, or throws naming the first bad one. */
function meshParams() {
    const n = (k) => Number(meshIn[k].value);
    const p = {
        nx: n('nx'), ny: n('ny'), xmin: n('xmin'), xmax: n('xmax'), ymin: n('ymin'), ymax: n('ymax'),
        node: n('node'), retract: n('retract'), floor: n('floor'),
        coarse: n('coarse'), coarseSpeed: n('coarse-speed'), fine: n('fine'), fineSpeed: n('fine-speed'),
        offx: n('offx') || 0, offy: n('offy') || 0,
    };
    for (const k of ['nx', 'ny']) if (!Number.isInteger(p[k]) || p[k] < 2 || p[k] > 50) throw new Error(`points ${k.slice(1)}: 2 to 50`);
    for (const k of ['xmin', 'xmax', 'ymin', 'ymax']) if (meshIn[k].value === '' || !Number.isFinite(p[k])) throw new Error(`bounds: ${k} needed`);
    if (!(p.xmax > p.xmin) || !(p.ymax > p.ymin)) throw new Error('bounds: max must be above min');
    if (!(p.retract >= 1)) throw new Error('retract: at least 1 mm');
    if (!(p.floor < 0)) throw new Error('floor: must be below 0');
    if (!(p.coarse > 0) || !(p.fine > 0) || !(p.fine <= p.coarse)) throw new Error('steps: fine must be above 0 and at most coarse');
    if (!(p.coarseSpeed > 0) || !(p.fineSpeed > 0)) throw new Error('speeds: above 0');
    return p;
}

const meshXs = (m) => [...Array(m.nx).keys()].map((i) => m.xmin + (m.xmax - m.xmin) * i / (m.nx - 1));
const meshYs = (m) => [...Array(m.ny).keys()].map((j) => m.ymin + (m.ymax - m.ymin) * j / (m.ny - 1));

/** The grid as a table, rows by y with the highest on top; unprobed points blank. */
function renderMesh() {
    if (!mesh) { meshTable.replaceChildren(); meshSummary.textContent = '-'; return setMeshButtons(); }
    const xs = meshXs(mesh), ys = meshYs(mesh);
    const cell = (tag, text) => Object.assign(document.createElement(tag), {
        textContent: text, style: 'border: 1px solid; padding: 1px 6px; text-align: right',
    });
    const head = document.createElement('tr');
    head.append(cell('th', 'y \\ x'), ...xs.map((x) => cell('th', x.toFixed(1))));
    const rowsOut = ys.map((y, j) => {
        const tr = document.createElement('tr');
        tr.append(cell('th', y.toFixed(1)), ...mesh.z[j].map((z) => cell('td', Number.isNaN(z) ? '' : z.toFixed(3))));
        return tr;
    }).reverse();
    meshTable.replaceChildren(head, ...rowsOut);
    const zs = mesh.z.flat().filter((z) => !Number.isNaN(z));
    meshSummary.textContent = zs.length === 0 ? '-'
        : `${zs.length}/${mesh.nx * mesh.ny} points · min ${Math.min(...zs).toFixed(3)} · max ${Math.max(...zs).toFixed(3)}`
          + ` · range ${(Math.max(...zs) - Math.min(...zs)).toFixed(3)} mm`;
    setMeshButtons();
}

meshStartBtn.addEventListener('click', async () => {
    let p;
    try {
        p = meshParams();
    } catch (e) {
        meshStateOut.textContent = e.message;
        return;
    }
    meshRunning = true;
    meshStopAsked = false;
    mesh = { ...p, z: Array.from({ length: p.ny }, () => Array(p.nx).fill(NaN)) };
    renderMesh();
    const xs = meshXs(p), ys = meshYs(p);
    // Serpentine: each row reverses, so XY travels least.
    const order = ys.flatMap((y, j) => (j % 2 ? [...xs.keys()].reverse() : [...xs.keys()]).map((i) => [i, j]));
    let last = null;
    meshOut(`mesh ${p.nx}×${p.ny}, x ${p.xmin}–${p.xmax}, y ${p.ymin}–${p.ymax}`);
    try {
        const st = await meshStatus();
        // X (1), Y (2) and every Z the config names must hold an origin; A is not needed.
        if (Number.isNaN(st.z) || (st.homed & 0x6) !== 0x6) throw new MeshStop('not homed: run home xy first');
        await meshOk(`bltouch ${p.node} stow`);
        await meshOk('goto m z 0 0.6');
        await meshIdle();
        for (const [k, [i, j]] of order.entries()) {
            if (meshStopAsked) throw new MeshStop('stopped');
            meshStateOut.textContent = `point ${k + 1}/${order.length}: x ${xs[i].toFixed(1)} y ${ys[j].toFixed(1)}`;
            await meshOk(`goto m xy ${xs[i].toFixed(3)} ${ys[j].toFixed(3)} 0.6`);
            await meshIdle();
            if (last !== null) {
                await meshOk(`goto m z ${Math.min(0, last + p.retract).toFixed(3)} 0.6`);
                await meshIdle();
            }
            await meshArm(p.node);
            const zc = await meshDescend(p.node, p.coarse, p.coarseSpeed, last === null ? -p.floor : 2 * p.retract, p.floor);
            await meshOk('jog z 1 0.6');
            await meshIdle(30000);
            await meshArm(p.node);
            const zf = await meshDescend(p.node, p.fine, p.fineSpeed, 2, p.floor);
            await meshOk(`bltouch ${p.node} stow`);
            await meshOk(`goto m z ${Math.min(0, zf + p.retract).toFixed(3)} 0.6`);
            await meshIdle();
            mesh.z[j][i] = zf;
            last = zf;
            meshOut(`point ${k + 1}: x ${xs[i].toFixed(1)} y ${ys[j].toFixed(1)} coarse ${zc.toFixed(3)} fine ${zf.toFixed(3)}`);
            renderMesh();
        }
        await meshOk('goto m z 0 0.6');
        await meshIdle();
        meshStateOut.textContent = 'done';
    } catch (e) {
        const why = e instanceof MeshStop || e instanceof CommandError ? e.message : `error: ${e.message}`;
        meshStateOut.textContent = `stopped: ${why}`;
        meshOut(`stopped: ${why}`);
        // Stow only: never a recovery move.
        await meshSend(`bltouch ${p.node} stow`).catch(() => {});
    } finally {
        meshRunning = false;
        renderMesh();
    }
});

meshStopBtn.addEventListener('click', () => {
    meshStopAsked = true;
    meshStateOut.textContent = 'stopping after this step…';
});

function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    Object.assign(document.createElement('a'), { href: url, download: name }).click();
    URL.revokeObjectURL(url);
}

const stamp = () => new Date().toISOString().slice(0, 10);

meshCsvBtn.addEventListener('click', () => {
    const xs = meshXs(mesh), ys = meshYs(mesh);
    const lines = ['x,y,z_trigger'];
    ys.forEach((y, j) => xs.forEach((x, i) => {
        if (!Number.isNaN(mesh.z[j][i])) lines.push(`${x.toFixed(3)},${y.toFixed(3)},${mesh.z[j][i].toFixed(3)}`);
    }));
    download(`bed-mesh-${stamp()}.csv`, `${lines.join('\n')}\n`, 'text/csv');
});

// The controller's mesh format (config/mesh-*.jsonc, encodeMesh): tip machine
// coordinates, heights + up relative to the first point, so the offset there
// is 0. The probe offset shifts the grid from where the probe was to the tip.
meshJsonBtn.addEventListener('click', () => {
    if (mesh.z.flat().some(Number.isNaN)) {
        meshStateOut.textContent = 'mesh JSON needs every point; download the CSV for a partial run';
        return;
    }
    const ref = mesh.z[0][0];
    const out = {
        x0: +(mesh.xmin + mesh.offx).toFixed(3),
        y0: +(mesh.ymin + mesh.offy).toFixed(3),
        dx: +((mesh.xmax - mesh.xmin) / (mesh.nx - 1)).toFixed(3),
        dy: +((mesh.ymax - mesh.ymin) / (mesh.ny - 1)).toFixed(3),
        z: mesh.z.map((row) => row.map((z) => +(z - ref).toFixed(3))),
    };
    const head = `// Bed mesh probed ${new Date().toISOString()}: ${mesh.nx}×${mesh.ny} BLTouch triggers,\n`
        + `// heights relative to (x0, y0) at machine Z ${ref.toFixed(3)}. Rows by y, columns by x.\n`;
    download(`mesh-${stamp()}.jsonc`, `${head}${JSON.stringify(out, null, 2)}\n`, 'application/json');
});

setMeshButtons();
