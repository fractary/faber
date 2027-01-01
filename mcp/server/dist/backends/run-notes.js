/**
 * Step notes of a run that the runner records
 *
 * A note is what a session says about such a run. It can hold anything, a secret
 * too, and a commit step may stage everything, so it goes to the run's local detail,
 * which git ignores:
 *
 *   {run dir}/detail/.gitignore                    (the rule that hides the folder)
 *   {run dir}/detail/notes/{NNN}-{type}.json
 *   {run dir}/detail/notes/.next-id
 *
 * The rules are those of the runner's own detail (sdk/js/src/state/run-detail.ts): a
 * file is written only when git says that its path is ignored, no link is followed,
 * nothing waits on a named pipe, and the ignore rule is put back when it is gone.
 */
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
const DETAIL_DIR = "detail";
const NOTES_DIR = "notes";
const IGNORE_FILE = ".gitignore";
/** The rule that hides the whole folder, this file included */
const IGNORE_RULE = "*\n";
const COUNTER_FILE = ".next-id";
/** Longest that git may take to answer */
const GIT_TIMEOUT_MS = 10_000;
/** A try fails only when another process took the number, so each one means that a note was written */
const MAX_TRIES = 1000;
const MAX_RETRY_DELAY_MS = 20;
/** Variables that name a repository or its parts, which git sets for a hook and the programs it starts */
const GIT_LOCATION_VARIABLES = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
/** Whether git ignores every one of these files of a folder. No answer (no repository, no git) counts as no */
function areIgnored(dir, names) {
    const env = { ...process.env };
    for (const variable of GIT_LOCATION_VARIABLES)
        delete env[variable];
    const { status, stdout } = spawnSync("git", ["check-ignore", "--", ...names], {
        cwd: dir,
        env,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
    });
    if (status !== 0)
        return false;
    const ignored = new Set(stdout.split("\n"));
    return names.every((name) => ignored.has(name));
}
/** What is at a path, without following a link there */
function statusOf(file) {
    try {
        return fs.lstatSync(file);
    }
    catch (err) {
        if (err.code === "ENOENT")
            return undefined;
        throw err;
    }
}
/**
 * Open a plain file by its real path, without waiting and without following a link.
 * @throws Error if it is anything else, or if a folder above it became a link meanwhile
 */
function openPlain(file, flags) {
    const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o666);
    try {
        const opened = fs.fstatSync(fd);
        const named = fs.lstatSync(file);
        if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev || fs.realpathSync(file) !== file) {
            throw new Error("a file of the run is not a plain file of its folder");
        }
        return fd;
    }
    catch (err) {
        fs.closeSync(fd);
        throw err;
    }
}
/** Longest text of the detail folder's own files, the ignore rule and the counter */
const MAX_OWN_TEXT = 64;
/**
 * The text of a plain file, named by its real path. Undefined when there is none that can
 * be read, or when it is longer than `maxSize` bytes
 */
export function readPlain(file, maxSize = Infinity) {
    let fd;
    try {
        fd = openPlain(file, O_RDONLY);
        return fs.fstatSync(fd).size <= maxSize ? fs.readFileSync(fd, "utf-8") : undefined;
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
/** Write a file that is not there yet */
function writeNew(file, content) {
    const fd = openPlain(file, O_WRONLY | O_CREAT | O_EXCL);
    try {
        fs.writeFileSync(fd, content, "utf-8");
    }
    finally {
        fs.closeSync(fd);
    }
}
/** Put a file in place of what has its name, in one step: another process sees the old one or the new one */
function replaceFile(file, temp, content) {
    try {
        writeNew(temp, content);
        fs.renameSync(temp, file);
    }
    catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
    }
}
/**
 * Make a folder that is not there.
 * @returns Whether it was made
 * @throws Error if something else has its name, such as a link, which could lead to a
 *   folder that the ignore rule does not cover
 */
function makePlainFolder(dir) {
    let made = false;
    try {
        fs.mkdirSync(dir);
        made = true;
    }
    catch (err) {
        if (err.code !== "EEXIST")
            throw err;
    }
    if (!statusOf(dir)?.isDirectory()) {
        throw new Error(`the run's ${path.basename(dir)}/ is a link or a file, not a folder`);
    }
    return made;
}
/** See that the detail folder ignores itself, and put the rule back when it does not */
function keepIgnored(detailDir) {
    const file = path.join(detailDir, IGNORE_FILE);
    if (/^\*(\r?\n)*$/.test(readPlain(file, MAX_OWN_TEXT) ?? ""))
        return;
    // A rename replaces anything but a folder
    if (statusOf(file)?.isDirectory())
        fs.rmSync(file, { recursive: true, force: true });
    replaceFile(file, `${file}.${crypto.randomBytes(8).toString("hex")}`, IGNORE_RULE);
}
/** Numbers that are taken: those of notes, and of notes that are being written. One above 10^12 is not counted on from */
function takenNumbers(notesDir, except) {
    return fs
        .readdirSync(notesDir)
        .filter((name) => name !== except)
        .map((name) => Number(/^(?:(\d{1,12})-|\.(\d{1,12})\.note$)/.exec(name)?.slice(1).find(Boolean) ?? 0));
}
/** The number that the counter says is next */
function readCounter(notesDir) {
    const content = readPlain(path.join(notesDir, COUNTER_FILE), MAX_OWN_TEXT)?.trim() ?? "";
    return /^\d{1,12}$/.test(content) ? Math.max(Number(content), 1) : 1;
}
/**
 * Write a note under the next number, unless another process takes that number.
 * @returns The note's number and name, or undefined when the number was taken
 */
function tryNote(notesDir, type, contentOf) {
    const id = takenNumbers(notesDir).reduce((next, taken) => Math.max(next, taken + 1), readCounter(notesDir));
    const number = String(id).padStart(3, "0");
    const name = `${number}-${type}.json`;
    // Only one process can make this file, whatever the type of its note. It becomes the note
    const claim = `.${number}.note`;
    const counterTemp = `${COUNTER_FILE}.${crypto.randomBytes(8).toString("hex")}`;
    if (!areIgnored(notesDir, [name, claim, COUNTER_FILE, counterTemp])) {
        throw new Error("git did not confirm that the run's detail/notes/ folder is ignored, and a note there could be committed");
    }
    const claimPath = path.join(notesDir, claim);
    try {
        writeNew(claimPath, contentOf(id));
    }
    catch (err) {
        if (err.code === "EEXIST")
            return undefined;
        throw err;
    }
    try {
        // Another process can have written this number after the folder was read and before the claim
        if (takenNumbers(notesDir, claim).includes(id)) {
            fs.rmSync(claimPath, { force: true });
            return undefined;
        }
        fs.renameSync(claimPath, path.join(notesDir, name));
    }
    catch (err) {
        fs.rmSync(claimPath, { force: true });
        throw err;
    }
    try {
        if (readCounter(notesDir) <= id)
            replaceFile(path.join(notesDir, COUNTER_FILE), path.join(notesDir, counterTemp), String(id + 1));
    }
    catch {
        // The note is written, and the next number also comes from the notes in the folder
    }
    return { id, name };
}
/** Take away the folders that were made for a note, unless something else is in them by now */
function removeMade(detailDir, madeDetail, madeNotes) {
    try {
        if (madeNotes)
            fs.rmdirSync(path.join(detailDir, NOTES_DIR));
        if (!madeDetail || fs.readdirSync(detailDir).some((name) => name !== IGNORE_FILE))
            return;
        fs.rmSync(path.join(detailDir, IGNORE_FILE), { force: true });
        fs.rmdirSync(detailDir);
    }
    catch {
        // What stays holds nothing of the note
    }
}
/**
 * Write a note of a run.
 * @param contentOf - The note's text, given its number
 * @returns The note's number, and its path in the run's folder
 * @throws Error if it was not written. Nothing that was made for it is left then
 */
export async function writeNote(runDir, type, contentOf) {
    // Git is asked about the real path, wherever the project keeps its runs
    const detailDir = path.join(fs.realpathSync(runDir), DETAIL_DIR);
    const notesDir = path.join(detailDir, NOTES_DIR);
    let madeDetail = false;
    let madeNotes = false;
    try {
        for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
            // A session can change the folders between two tries
            madeDetail = makePlainFolder(detailDir) || madeDetail;
            madeNotes = makePlainFolder(notesDir) || madeNotes;
            keepIgnored(detailDir);
            const note = tryNote(notesDir, type, contentOf);
            if (note)
                return { id: note.id, file: path.join(DETAIL_DIR, NOTES_DIR, note.name) };
            await new Promise((resolve) => setTimeout(resolve, Math.random() * MAX_RETRY_DELAY_MS));
        }
        throw new Error(`other processes took each of ${MAX_TRIES} numbers`);
    }
    catch (err) {
        removeMade(detailDir, madeDetail, madeNotes);
        throw err;
    }
}
//# sourceMappingURL=run-notes.js.map