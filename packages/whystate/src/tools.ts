import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  ARRAY_DIFF_GUIDE,
  ARRAY_DIFF_POINTER,
  CAUSE_GUIDE,
  CAUSE_GUIDE_POINTER,
  CONFIDENCE_LEVELS,
  STATE_PATH_GUIDE,
  STATE_PATH_POINTER,
  TAGGED_VALUES_GUIDE,
  TAGGED_VALUES_POINTER,
} from '@whystate/protocol';
import { errorMessage, type Answer } from './daemon-api.ts';
import { importFile } from './import-file.ts';
import { ENTRY_KINDS, type SessionExport } from './sessions.ts';

/**
 * Runs a query on the daemon and returns its result and notice, throwing the
 * daemon's error if it refuses. Each front end decides whether it may start
 * the daemon first.
 */
export type AnswerFn = (tool: string, args: Record<string, unknown>) => Promise<Answer>;

/**
 * One tool: its name, description and inputs are its contract, what agents
 * read, whichever front end they reach it through (`whystate mcp` or
 * `whystate query`).
 */
export interface Tool {
  name: string;
  description: string;
  /** Absent for a tool that takes no input. */
  inputSchema?: z.ZodRawShape;
  /**
   * Whether the tool changes the running app (ADR 4). Front ends serve such a
   * tool only when the person turned write tools on; none exists yet.
   */
  writesApp: boolean;
  /** MCP's hints about the tool; `whystate query` ignores them. */
  annotations: ToolAnnotations;
  /** Runs the tool on input already checked against `inputSchema`. */
  run(args: Record<string, unknown>, answer: AnswerFn): Promise<Answer>;
}

/** The few words of a description that differ between the front ends. */
export interface FrontEnd {
  /** Where a result says which session answered, after the JSON. */
  notice: string;
  /** The process that reads and writes export files, as a description names it mid-sentence. */
  self: string;
}

export const MCP_FRONT_END: FrontEnd = { notice: 'a second text block after the JSON', self: 'this MCP server' };
export const CLI_FRONT_END: FrontEnd = { notice: 'a line on stderr after the JSON', self: '`whystate query`' };

/** Declares a tool whose `run` sees its input typed by its schema. */
function defineTool<S extends z.ZodRawShape>(tool: {
  name: string;
  description: string;
  inputSchema: S;
  writesApp?: boolean;
  annotations?: ToolAnnotations;
  run: (args: z.infer<z.ZodObject<S>>, answer: AnswerFn) => Promise<Answer>;
}): Tool {
  return {
    writesApp: false,
    annotations: { readOnlyHint: true },
    ...tool,
    run: (args, answer) => tool.run(args as z.infer<z.ZodObject<S>>, answer),
  };
}

/** A tool that forwards its input to the daemon's tool of the same name. */
function forwarded(name: string, description: string, inputSchema?: z.ZodRawShape): Tool {
  return {
    name,
    description,
    inputSchema,
    writesApp: false,
    annotations: { readOnlyHint: true },
    run: (args, answer) => answer(name, args),
  };
}

/** How a cause's compact chain reads, as `list_changes`, `summarize_changes`, `path_history` and `find_first` give it. */
const CHAIN_FORMAT =
  "method calls as `store.method` (`cart.checkout`, the store's name, not its instance id), event types and `causedBy` labels, outermost first, joined by ` > `";

/** The description of a `path` input of a tool other than get_state; `rest` says what the path does in this tool. */
const pathInput = (rest: string) => `${STATE_PATH_POINTER} ${rest}`;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Every tool, worded for `frontEnd`. No tool changes the app (ADR 4). Export
 * files are read and written by the front end's process, in its working
 * directory, never by the daemon (ADR 6).
 */
export function tools(frontEnd: FrontEnd): Tool[] {
  const session = z
    .string()
    .optional()
    .describe(
      `A session id from list_sessions. Omit it for the default session, as list_sessions' description defines it; when that default is a live session and several live sessions exist, ${frontEnd.notice} names the one that answered.`,
    );

  /** A store instance named by id or by name, resolved as get_state resolves it; `when` says at which point a name is resolved. */
  const storeRef = (when: string) =>
    z
      .string()
      .describe(
        `A store instance id such as \`cart#2\`, or a store name such as \`cart\`. A name picks its one live instance${when}; if there are several, or none and several destroyed ones, the error lists the ids to choose from.`,
      );

  /** Paging, as list_changes pages: `what` names the things paged. */
  const since = (what: string) =>
    z
      .union([z.number().int().nonnegative(), z.string()])
      .optional()
      .describe(`Only ${what} after this entry id (0 for the start of the log), or at or after this ISO time.`);
  const limit = (what: string) =>
    z.number().int().positive().max(1000).optional().describe(`At most this many ${what}, up to 1000. Defaults to 50.`);

  /** The filters list_changes and summarize_changes share. */
  const entryFilters = {
    store: z.string().optional().describe('Only entries of this store: an instance id such as `cart#2`, or a name such as `cart` for all its instances.'),
    method: z
      .string()
      .optional()
      .describe(
        'Only changes caused by a call of this store method anywhere in their chain: directly, or through the methods it called and the events it dispatched. ' +
          'A bare method name, such as `checkout`, matches that method on any store; one qualified with a store name as chains print it, such as `cart.checkout`, only that store\'s. ' +
          'Also matches a `causedBy` label with exactly this text, such as `telemetry sampler`, even one that looks qualified. Matching is case-sensitive. ' +
          'An `ambiguous` change matches if the method or label is in any of its candidates\' chains.',
      ),
    path: z
      .string()
      .optional()
      .describe('Only changes that touched this path (`items[0].price`), including ones that replaced a parent of it (such as the whole `items` array) or changed something inside it, or that moved an element to or from it by adding or removing an element before it in its array (a `remove` of `items[0]` touches `items[3]`). Leaves out entries other than changes.'),
    since: since('entries'),
    confidence: z
      .array(z.enum(CONFIDENCE_LEVELS))
      .min(1)
      .optional()
      .describe(
        'Only changes whose cause has one of these confidence levels, such as `["unknown"]` or `["likely", "ambiguous"]`. Leaves out entries other than changes, including events, even those with a guessed origin.',
      ),
    kind: z
      .array(z.enum(ENTRY_KINDS))
      .min(1)
      .optional()
      .describe('Only entries of one of these kinds, such as `["change"]` or `["created", "destroyed"]`.'),
    excludeStore: z
      .array(z.string())
      .optional()
      .describe(
        'Leaves out the entries of these stores, each an instance id such as `cart#2` or a name such as `clock` for all its instances, such as the stores a timer changes many times a second. Entries without a store (`reload`, `navigation`, `event`) are kept. A name or id that matches no store leaves out nothing.',
      ),
  };

  /** An entry id at which diff compares a store instance; `rest` says what more holds for it. */
  const diffPoint = (rest: string) =>
    z
      .number()
      .int()
      .positive()
      .describe(
        `An entry id from list_changes: the state right after that entry, as get_state gives it with \`at\`. It can be any entry in the session, not only one of this store. ${rest}`,
      );

  /** Where a path an agent passed points: a relative one resolves against this process's working directory. */
  const filePath = (description: string) =>
    z
      .string()
      .min(1)
      .describe(
        `${description} A relative path resolves against the working directory of ${frontEnd.self}, which is normally the project you are working in.`,
      );

  return [
    forwarded(
      'list_sessions',
      'Lists the sessions the whystate daemon knows about. Live sessions come first, one per app instance (browser tab), newest activity first, each `connected` or not. ' +
        'A live session\'s `url` is the page its tab is on, kept current as the app navigates. `lastActiveAt` is the app\'s last message, which a timer in the app keeps recent; ' +
        '`lastFocusedAt` is when the person last brought that tab forward (its window got focus, or it became visible), null if never. ' +
        'Imported sessions, loaded from an export with import_session, come after them, most recently imported first: each has `imported: true` and `exportedAt`, the time it was exported, keeps the `url`, `firstSeenAt` and `lastActiveAt` of the session that was exported, has no `lastFocusedAt`, and is never connected. ' +
        'Other tools default to the live session marked mostRecentlyActive: the most recently focused live session, the tab the person is using, or, when no live session has had focus, the one with the newest activity; ' +
        'when there is no live session, to the most recently imported one. An imported session is never mostRecentlyActive. ' +
        `When a tool defaults to a live session while several exist, its result has ${frontEnd.notice}, saying which session answered and its url.`,
    ),

    forwarded(
      'list_stores',
      'Lists the store instances of a session, with ids like `cart#2`, the component that provides each one (null for stores provided outside a component) and whether each is alive or destroyed. ' +
        'Pass an id or a name as `store` to other tools. Destroyed instances stay listed while their destruction is still in the log. ' +
        'Ids are unique within a session, across reloads of the tab: an instance from before a reload is listed as destroyed, and the reloaded app\'s instances take the next numbers (`cart#2`).',
      { session },
    ),

    forwarded(
      'get_state',
      'Returns the state of a store instance, or the value at a path within it (`items[0].price` or `items.0.price`): the current state, or with `at` the state as of an entry in the log. ' +
        TAGGED_VALUES_GUIDE,
      {
        store: storeRef(' (at `at`, if given)'),
        path: z.string().optional().describe(`${STATE_PATH_GUIDE} Omit it for the whole state.`),
        at: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'An entry id from list_changes. Returns the state right after that entry. It can be any entry in the session, not only one of this store. ' +
              'It is an error if the store instance did not exist yet at that entry, or if the entry, or the store\'s state then, has been dropped from the log, which drops the oldest entries of the store or event type with the most. ' +
              'Omit it for the current state.',
          ),
        session,
      },
    ),

    forwarded(
      'list_changes',
      'Lists the event log of a session, oldest first. Each entry has an id, a `kind` and a time; ids skip the entries the log has dropped. ' +
        'Kind `change` is one state change (each patchState is one), with the paths it changed (an array appended to, prepended to or shifted lists a path per element added or removed, as get_change describes), its cause and the `route` (URL) the app was on, null before the first navigation or without the router; kinds `created` and `destroyed` record a store instance starting and ending, and `created` names the providing component if any. ' +
        'Kind `reload` records the tab reloading, with the `url` the reloaded page runs on (null if unknown); the `destroyed` entries of the instances that died with the old page follow it. ' +
        'In apps that use the router, kind `navigation` records the app moving to a `route` (URL after redirects). ' +
        'In apps that use the NgRx events plugin, kind `event` records an event dispatched to the app\'s global dispatcher, with its type in `event` (such as `[Cart] itemAdded`); ' +
        'it comes before the changes its `withReducer` and `withEventHandlers` handlers made synchronously, which have it in their chain. ' +
        'An event dispatched outside any method, event or `causedBy` label while async methods of any store were running has their chains as its guessed origin in `cause`, `likely` or `ambiguous` as for a change; one dispatched inside has none, its chain being known. ' +
        'Kinds `reload`, `navigation` and `event` have no store, so a store, path, method or confidence filter leaves them out and `excludeStore` keeps them; the method filter finds an event\'s handlers\' changes instead, through the origin in their chains. ' +
        'A change\'s `cause` has its `confidence`; an `exact` or `likely` cause names its chain in `chain`, ' +
        CHAIN_FORMAT +
        '; an `ambiguous` one lists each candidate\'s chain in `candidates`.' +
        ' ' +
        CAUSE_GUIDE_POINTER +
        ' ' +
        'Without `since` it returns the newest `limit` matches; with `since`, the first `limit` matches after it. Use get_change for the details of one, including the arguments of each call.',
      {
        ...entryFilters,
        limit: limit('entries'),
        session,
      },
    ),

    forwarded(
      'summarize_changes',
      'Counts the entries list_changes would list for the same filters, all of them rather than a page, in one call: use it to see where a session\'s changes come from and how sure their causes are before paging through them, such as how many changes are `unknown` and in which stores. ' +
        'Returns `total`, the number of matching entries; `first` and `last`, the `id` and `time` (ISO) of the oldest and newest of them, null when none matches; ' +
        '`kinds`, the number of entries of each kind, such as `{ "change": 40, "created": 3 }`; `confidence`, the number of changes whose cause has each confidence level; ' +
        '`stores`, one item per store name with matching changes, most changes first, then by name: its `store` name, its number of `changes` (of all its instances) and their `confidence` counts; ' +
        'and `chains`, the 20 most frequent causes of changes, most frequent first and in order of first appearance among equals, each with its `count` and its `confidence`: an `exact` or `likely` cause\'s `chain`, ' +
        CHAIN_FORMAT +
        ', counted apart for each confidence, or an `ambiguous` cause\'s `candidates`, counted together when they are the same in the same order; `unknown` changes have no chain and are only counted. ' +
        'A kind or confidence level with no entries is left out of the counts. ' +
        CAUSE_GUIDE_POINTER +
        ' Pass a chain\'s method to list_changes as `method`, or its confidence as `confidence`, to list those changes.',
      {
        ...entryFilters,
        session,
      },
    ),

    forwarded(
      'path_history',
      'Shows how the value at a path in one store instance evolved, oldest first, in one call. ' +
        'The first item, `kind: "start"`, is the value when the instance was created (`from: "created"`, with the id of its `created` entry), ' +
        'or, if its creation has been dropped from the log, which drops the oldest entries of the store or event type with the most, the value right after the oldest entry in the log from which its state is known (`from: "oldest"`, with that entry\'s id, whatever its kind). ' +
        'After it comes one item, `kind: "change"`, per change of that instance that touched the path: one that set it, replaced a parent of it (such as the whole `items` array), changed something inside it, or moved another array element to it by adding or removing one before it, the same changes list_changes gives for `path`. ' +
        'Each item has the entry `id`, its `time` (ISO) and the `value` at the path right after that entry, tagged like state; where the path does not exist then (a missing key, or below a `null`), the item has `absent: true` and no `value`. ' +
        'A change item also has its `cause`: its `confidence`, and the `chain` of an `exact` or `likely` cause, ' +
        CHAIN_FORMAT +
        ', or each candidate\'s chain in `candidates` for an `ambiguous` one.' +
        ' ' +
        CAUSE_GUIDE_POINTER +
        ' A change that touched the path is listed even if it left the value as it was, such as one that replaced a parent with an equal value. ' +
        'The store is one of the instances list_stores lists. A destroyed instance\'s history ends with its last change; list_stores says when it was destroyed. ' +
        'It is an error if the path has no value at any item, such as a misspelt path. ' +
        'Without `since` it returns the newest `limit` items; with `since`, the first `limit` items after it, so the start item is left out when it is older than `since` or than the newest `limit` changes, and a `since` after the last item gives an empty list. ' +
        'Pass an item\'s id to get_change for the change in full, or as `at` to get_state for the whole state then. ' +
        TAGGED_VALUES_POINTER,
      {
        store: storeRef(''),
        path: z.string().describe(pathInput('An empty path follows the whole state.')),
        since: since('items'),
        limit: limit('items'),
        session,
      },
    ),

    forwarded(
      'find_first',
      'Finds when the value at a path in one store instance first met a condition, such as when `total` became NaN or `user` became null, in one call. ' +
        'It walks the same items path_history gives, with no paging: the value at the start of the search, then the value right after each change of that instance that touched the path. ' +
        'The search starts at `since`, or else where path_history starts: when the instance was created, or at the oldest entry its state is known at if its creation has been dropped. ' +
        'It returns one of three answers. ' +
        '`found: "already true"` when the value already meets the condition at the start, so no change in the search made it so: the start\'s `id`, `from` (`"created"`, `"oldest"` or `"since"`), `time` and `value`. ' +
        'Use list_changes or path_history to see what made it so before then, or pass a later `since`. ' +
        '`found: "change"` for the first change after which the value meets it: its entry `id`, `time`, the `value` after it, and its `cause`: its `confidence`, and the `chain` of an `exact` or `likely` cause, ' +
        CHAIN_FORMAT +
        ', or each candidate\'s chain in `candidates` for an `ambiguous` one.' +
        ' ' +
        CAUSE_GUIDE_POINTER +
        ' `found: "none"` when nothing meets it, which is an answer, not an error: the `start` entry id and `changesTested`, the number of changes after it that touched the path. ' +
        'Where the path has no value (a missing key, or below a `null`), no condition is met. ' +
        'Times are ISO. The store is one of the instances list_stores lists; a destroyed instance is searched up to its last change. ' +
        'It is an error if the path has no value at any point of the instance\'s history, such as a misspelt path. ' +
        'Pass an id to get_change for the change in full, or as `at` to get_state for the whole state then. ' +
        TAGGED_VALUES_POINTER,
      {
        store: storeRef(''),
        path: z.string().describe(pathInput('An empty path tests the whole state.')),
        condition: z
          .discriminatedUnion('type', [
            z.object({
              type: z.literal('equals'),
              value: z
                .json()
                .describe(
                  'The value to compare with, such as `7` or `"Rome"`, tagged as get_state returns values (see get_state\'s description), so a value get_state gave can be passed back. Compared by deep equality on the tagged form: the order of an object\'s keys does not count, the order of an array\'s items, a Map\'s entries or a Set\'s values does.',
                ),
            }),
            z.object({ type: z.literal('is null') }),
            z.object({ type: z.literal('is NaN').describe('The value is the number NaN, which state holds tagged (see get_state\'s description).') }),
            z.object({
              type: z.literal('matches'),
              pattern: z
                .string()
                .describe(
                  'A JavaScript regular expression, without slashes, such as `^Ro`. It matches anywhere in the string unless anchored; it is never met by a value that is not a string, such as a number, `null` or a tagged value. An invalid pattern is refused, and so is a search that runs it for over a second, as a pattern with nested repetition such as `(a+)+` can.',
                ),
              flags: z.string().optional().describe('Regular expression flags, such as `i` to ignore case.'),
            }),
          ])
          .describe(
            'What the value must meet, one of a fixed set: `{ "type": "equals", "value" }`, `{ "type": "is null" }`, `{ "type": "is NaN" }` or `{ "type": "matches", "pattern", "flags"? }`. Any other condition is refused: no code you send runs in the daemon.',
          ),
        since: z
          .union([z.number().int().nonnegative(), z.string()])
          .optional()
          .describe(
            'Start the search at this entry id: its value there is the start, and the changes after it are tested; 0 is the start of the log. Or at this ISO time: the start is the newest entry before it, and changes at or after it are tested. A `since` before the default start is the same as none; an entry dropped from the log after it starts at the newest entry before it. An id newer than the newest entry, or a time that is not ISO, is refused.',
          ),
        session,
      },
    ),

    forwarded(
      'diff',
      'Shows everything that changed in one store instance between two points, in one call: each changed path with its value at `at1` and at `at2`. ' +
        'Returns the `store` instance id compared and its `diff`, in the same shape as get_change\'s diff: an item per changed path, with `op` (`add`, `replace` or `remove`), the `path`, ' +
        'its value `before` (at `at1`; none for `add`) and `after` (at `at2`; none for `remove`), tagged like state. ' +
        `${ARRAY_DIFF_POINTER} With \`path\` inside an array, the diff is of the value there. A path inside an object or a tagged value (such as a Date's \`value\`) is its own item. Paths are written as get_state takes them, with array indexes in brackets. ` +
        'It compares the two states, not the changes between them: a value changed and changed back is not listed, and an empty `diff` means the instance, or the part at `path`, is the same at both points. ' +
        '`before` is always the state at `at1`, so an `at1` newer than `at2` shows the changes undone. ' +
        'It covers one store instance only; there is no session-wide diff. Use list_changes with `store`, `path` and `since` to see the changes in between, and get_change for their causes. ' +
        TAGGED_VALUES_POINTER,
      {
        store: storeRef(
          ' at `at1`, and at `at2` or now; it is an error if it picks different instances at the two points, such as a destroyed one and the one that replaced it',
        ),
        at1: diffPoint(
          'It is an error if the store instance did not exist yet at that entry, or if the entry, or the store\'s state then, has been dropped from the log, as for get_state.',
        ),
        at2: diffPoint(
          'The same errors apply as for `at1`. Omit it to compare with the current state; a destroyed instance\'s current state is its state when it was destroyed.',
        ).optional(),
        path: z
          .string()
          .optional()
          .describe(
            pathInput(
              `Limits the diff to the value at this path and what is inside it. Where the path has no value at one point (a missing key, or below a \`null\`), the item is an \`add\` or a \`remove\` of the whole value at the path; it is an error if it has no value at either. Omit it for the whole state.`,
            ),
          ),
        session,
      },
    ),

    forwarded(
      'get_change',
      'Returns one log entry in full. For a change: its diff (each changed path with its `op`, `add`, `replace` or `remove`, and its value `before` and `after`), its cause, the route it happened on and the stack trace captured when it happened, starting at the first frame outside whystate, NgRx, Angular and the other dependencies the dev server prebundles (under `vite/deps/`), such as the store method that called `patchState`; frames point into the dev server\'s bundles, not mapped to source files (for a change made without a `patchState`, which is recorded later, the stack of the check whystate runs rather than of the code that changed it). ' +
        ARRAY_DIFF_GUIDE +
        ' For a `created` or `destroyed` entry: its store instance, time and providing component. For a `navigation`: its time and route. For a `reload`: its time and url. ' +
        'For an `event`: its time, its type in `event`, its `payload`, tagged like state, left out for an event without one, and its guessed origin in `cause`, `likely` or `ambiguous`, left out for an event dispatched inside a method, event or label, or while no async method was running. ' +
        CAUSE_GUIDE +
        " An `exact` or `likely` cause has its `chain` and lists its `calls`, outermost first: each method call's `store` instance, `method` name and `args`, each dispatched event's type in `event` and its `payload`, all tagged like state, and each `causedBy` label as `{ label }`. " +
        'An `ambiguous` cause lists its `candidates` in the order they started, each with its `chain` and `calls`. ' +
        TAGGED_VALUES_POINTER,
      {
        id: z.number().int().positive().describe('An entry id from list_changes.'),
        session,
      },
    ),

    defineTool({
      name: 'export_session',
      description:
        'Saves a session to a new JSON file, an export, so that it can be loaded again with import_session, here or on another machine, such as from a bug report. ' +
        'The file holds the export format version, the whystate version that wrote it, the time of the export, the session\'s metadata, and the entries still in its log with the state snapshots they carry: enough for get_state with `at` to answer after import as it did before. ' +
        'Exporting a live session copies its log as it stands at that moment; the app keeps recording, and later entries are not in the file. An imported session can be exported again. ' +
        `${capitalize(frontEnd.self)} writes the file; the daemon never touches disk. ` +
        'Returns the absolute `path` of the file, the number of `entries` it holds and the id of the `session` exported. ' +
        'The file\'s layout is internal and may change in any 0.x release: only a whystate that reads the same export format version can import it.',
      inputSchema: {
        path: filePath(
          'Where to write the export, such as `bug-42.whystate.json`. Its folder must exist. An existing file is never overwritten: the call fails instead.',
        ),
        session,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      async run({ path, session }, answer) {
        const file = resolve(path);
        const { result, notice } = await answer('export_session', { session });
        const document = result as SessionExport;
        try {
          await writeFile(file, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`${file} already exists, and export_session never overwrites a file. Pass another path.`, { cause: error });
          }
          throw new Error(`Can't write ${file}: ${errorMessage(error)}`, { cause: error });
        }
        return { result: { path: file, entries: document.entries.length, session: document.session.id }, notice };
      },
    }),

    defineTool({
      name: 'import_session',
      description:
        'Loads an export written by export_session into the daemon as a new imported session, and returns its `session` id, the number of `entries` it holds and when it was exported (`exportedAt`). ' +
        'Each import creates a new session with a new id, so importing the same file twice gives two sessions. ' +
        'An imported session is read-only: no app ever connects to it, and it stays until the daemon stops. It keeps the exported entry ids, so ids in a bug report still point at the right entries, ' +
        'and list_stores, get_state, list_changes, summarize_changes, get_change, path_history, find_first and diff answer on it as they did on the session that was exported; an entry that had already been dropped from the log is not in the export. Pass its id as `session`, or use the default when there is no live session. ' +
        `${capitalize(frontEnd.self)} reads the file; the daemon never touches disk. ` +
        'A file in another export format version is refused with an error naming both versions, and a file that is not a whystate export is refused before anything is loaded, as is an export holding a change whose patch does not apply to its store\'s state before it, even when the change carries a state snapshot.',
      inputSchema: {
        path: filePath('The export file to load.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      async run({ path }, answer) {
        return { result: await importFile(path, async (tool, args) => (await answer(tool, args)).result) };
      },
    }),
  ];
}
