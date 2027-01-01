/**
 * Step notes of a run whose event log the runner writes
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
/**
 * Write a note of a run.
 * @param contentOf - The note's text, given its number
 * @returns The note's number, and its path in the run's folder
 * @throws Error if it was not written. Nothing that was made for it is left then
 */
export declare function writeNote(runDir: string, type: string, contentOf: (id: number) => string): Promise<{
    id: number;
    file: string;
}>;
//# sourceMappingURL=run-notes.d.ts.map